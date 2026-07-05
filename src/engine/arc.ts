import type { ArcConfig, PhaseConfig, ArcState, PhaseEvent } from "../types.js";

/**
 * Arc phase sequencer — the deep module of the temporal-composition feature.
 *
 * An arc is an ordered list of phases layered over a scene. Each phase advances
 * either on an engagement-modulated timer, on a sustained `exit_when` condition,
 * or by manual console override. All temporal logic lives here behind a small
 * interface; it is a pure state machine (no I/O, no clock — the caller passes dt),
 * so it is fully testable with a fake clock and synthetic reading values.
 *
 * Ported from Song Space's validated `arc.js`, generalized so NO phase behavior
 * is hardcoded: the reference's `trigger: 'movement'` AWAIT and `id === 'peak'`
 * early-breakdown are both expressed as ordinary config here (a phase with an
 * `exit_when` and no `duration` is an AWAIT; a phase with both a `duration` and an
 * `exit_when` gets early conditional exit).
 *
 * Two changes from the reference:
 *  - Input is a Map of reading values keyed by id (engagement and exit_when
 *    readings are named in config), not a single velocity scalar.
 *  - The engagement window is in seconds with a variable dt, so instead of the
 *    reference's fixed-frame Float32Array we keep a time-weighted sliding window
 *    (amortized O(1), correct for any frame rate).
 */

const DEFAULT_WINDOW_SECONDS = 10;
const SUSTAIN_DECAY_RATE = 2; // exit_when sustain timer decays at 2x when the condition drops (reference behavior)

const clamp01 = (x: number): number => Math.max(0, Math.min(1, x));

export class ArcEngine {
  private readonly config: ArcConfig;
  private readonly windowSeconds: number;

  private phaseIndex = 0;
  private phaseElapsed = 0; // seconds accumulated in the current timed phase
  private sustainTime = 0;  // seconds the current phase's exit_when has been satisfied
  private complete = false;
  private held = false;

  // Time-weighted sliding window for engagement. Each sample carries its own dt,
  // so the average covers ~windowSeconds of wall time regardless of frame rate.
  private engSamples: { v: number; dt: number }[] = [];
  private engHead = 0;      // index of the oldest live sample (deque via head pointer, no O(n) shift)
  private engWeighted = 0;  // Σ v·dt over the live window
  private engDur = 0;       // Σ dt over the live window

  constructor(config: ArcConfig) {
    this.config = config;
    this.windowSeconds = config.engagement.window ?? DEFAULT_WINDOW_SECONDS;
  }

  /**
   * Advance the arc one frame. Returns a PhaseEvent iff the phase changed this
   * frame (at most one change per call), else null.
   *
   * @param dt seconds since the last frame
   * @param readingValues current reading values by id (engagement/exit_when inputs)
   */
  update(dt: number, readingValues: Map<string, number>): PhaseEvent | null {
    if (this.complete) return null;

    // Engagement always tracks — it is an ambient input, live even while held and
    // even when the engagement reading is not active in the current phase.
    const engValue = clamp01(readingValues.get(this.config.engagement.reading) ?? 0);
    this.pushEngagement(engValue, dt);

    // HOLD pins the phase: freeze both the timer and the sustain accumulator so
    // neither exit can fire, and so the phase resumes where it left off on release.
    if (this.held) return null;

    const phase = this.config.phases[this.phaseIndex];
    if (!phase) return null;

    // Conditional exit (exit_when) is checked before the timer so a dramatic
    // moment (e.g. sustained stillness in PEAK) can arrive early.
    if (phase.exit_when) {
      const value = readingValues.get(phase.exit_when.reading) ?? 0;
      if (this.conditionMet(phase.exit_when, value)) {
        this.sustainTime += dt;
      } else {
        this.sustainTime = Math.max(0, this.sustainTime - dt * SUSTAIN_DECAY_RATE);
      }
      if (this.sustainTime >= phase.exit_when.sustain) {
        return this.advance("condition");
      }
    }

    // Timed exit: effective duration is engagement-modulated. A phase with no
    // duration (an AWAIT) has no timed exit and holds until its condition fires.
    this.phaseElapsed += dt;
    const duration = this.effectiveDuration(phase);
    if (duration !== null && this.phaseElapsed >= duration) {
      return this.advance("timer");
    }

    return null;
  }

  /** Snapshot for the WS broadcast / console. Server-authoritative. */
  getState(): ArcState {
    const phase = this.config.phases[this.phaseIndex];
    const duration = phase ? this.effectiveDuration(phase) : null;
    let progress: number;
    if (duration) progress = clamp01(this.phaseElapsed / duration);
    else if (this.complete) progress = 1; // pinned final phase reads as fully done
    else progress = 0; // AWAIT / no-duration phase has no meaningful progress
    return {
      phaseId: phase?.id ?? "",
      phaseIndex: this.phaseIndex,
      totalPhases: this.config.phases.length,
      progress,
      engagement: this.engagement(),
      held: this.held,
      complete: this.complete,
      elapsed: this.phaseElapsed,
      effectiveDuration: duration,
    };
  }

  /** Toggle HOLD. Returns the new hold state. */
  hold(): boolean {
    this.held = !this.held;
    return this.held;
  }

  /**
   * Manually advance to the next phase, reason "manual". Fires regardless of hold
   * (the console override), and preserves the hold flag — a performer holding a
   * phase who skips lands held on the next phase, staying in manual control.
   */
  skip(): PhaseEvent | null {
    if (this.complete) return null;
    return this.advance("manual");
  }

  /** Reset to phase 0 with engagement buffer and all timers cleared. */
  reset(): void {
    this.phaseIndex = 0;
    this.resetPhaseTimers();
    this.complete = false;
    this.held = false;
    this.clearEngagement();
  }

  /**
   * True if the given phase-id list is absent/empty (reading is live everywhere)
   * or includes the current phase id. This is how phase-scoped listening gates
   * whether a reading fires this tick.
   */
  isPhaseLive(phaseIds?: string[]): boolean {
    if (!phaseIds || phaseIds.length === 0) return true;
    const phase = this.config.phases[this.phaseIndex];
    return phase ? phaseIds.includes(phase.id) : false;
  }

  // ─── internals ────────────────────────────────────────────────────────────

  /** A band condition: every present bound must hold (in-band), matching gate semantics. */
  private conditionMet(cond: { above?: number; below?: number }, value: number): boolean {
    if (cond.above !== undefined && !(value > cond.above)) return false;
    if (cond.below !== undefined && !(value < cond.below)) return false;
    return true;
  }

  /** Effective duration in seconds, or null if the phase has no timed exit. */
  private effectiveDuration(phase: PhaseConfig): number | null {
    if (!phase.duration) return null;
    const [min, max] = phase.duration;
    // engagement 0 → min (short), 1 → max (stretched), 0.5 → midpoint.
    return min + (max - min) * this.engagement();
  }

  /** Move to the next phase, applying on_complete semantics at the end. */
  private advance(reason: PhaseEvent["reason"]): PhaseEvent | null {
    const next = this.phaseIndex + 1;

    if (next >= this.config.phases.length) {
      if (this.config.on_complete === "loop") {
        // Wrap to phase 0 with a fresh engagement buffer and cleared timers. The
        // wrap itself is the event, so the reason is always "loop".
        this.phaseIndex = 0;
        this.resetPhaseTimers();
        this.clearEngagement();
        return this.eventForCurrent("loop");
      }
      // on_complete "hold" (default): stay pinned on the final phase, mark complete.
      // No new phase, so no phase-change event; callers read complete from getState().
      this.complete = true;
      return null;
    }

    this.phaseIndex = next;
    this.resetPhaseTimers();
    return this.eventForCurrent(reason);
  }

  private resetPhaseTimers(): void {
    this.phaseElapsed = 0;
    this.sustainTime = 0;
  }

  private eventForCurrent(reason: PhaseEvent["reason"]): PhaseEvent {
    return {
      phaseId: this.config.phases[this.phaseIndex].id,
      phaseIndex: this.phaseIndex,
      reason,
    };
  }

  // ─── engagement sliding window ──────────────────────────────────────────────

  private pushEngagement(v: number, dt: number): void {
    if (dt <= 0) return; // a zero/negative dt carries no time; ignore it
    this.engSamples.push({ v, dt });
    this.engWeighted += v * dt;
    this.engDur += dt;

    // Evict the oldest samples while dropping one still leaves the window covered.
    while (this.engHead < this.engSamples.length) {
      const front = this.engSamples[this.engHead];
      if (this.engDur - front.dt >= this.windowSeconds) {
        this.engWeighted -= front.v * front.dt;
        this.engDur -= front.dt;
        this.engHead++;
      } else {
        break;
      }
    }

    // Compact the backing array once the dead prefix dominates, so it can't grow
    // unbounded over a long performance.
    if (this.engHead > 256 && this.engHead * 2 > this.engSamples.length) {
      this.engSamples = this.engSamples.slice(this.engHead);
      this.engHead = 0;
    }
  }

  /** Rolling engagement 0-1; 0 before any movement (no NaN when the buffer is empty). */
  private engagement(): number {
    if (this.engDur <= 0) return 0;
    return clamp01(this.engWeighted / this.engDur);
  }

  private clearEngagement(): void {
    this.engSamples = [];
    this.engHead = 0;
    this.engWeighted = 0;
    this.engDur = 0;
  }
}
