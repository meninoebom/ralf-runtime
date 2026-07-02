import type {
  SceneConfig,
  DancerState,
  QualityName,
  ReadingConfig,
  ReadingValue,
  ActMessage,
  RuntimeState,
  TranslatorState,
  HysteresisState,
  IntentOption,
  IntentPoolConfig,
  ReadingIntentWithThreshold,
  SceneSettings,
} from "../types.js";
import { Sense } from "../primitives/sense.js";
import { Smooth } from "../primitives/smooth.js";
import { Recognize } from "../primitives/recognize.js";
import { combine } from "../primitives/combine.js";
import { draw } from "../primitives/draw.js";
import { act } from "../primitives/act.js";
import { computeRelational, linearRegressionSlope, type RelationalResult } from "./relational.js";

const ALL_QUALITIES: QualityName[] = [
  "velocity", "acceleration", "jerkiness", "energy", "spatial_extent",
  "contraction", "symmetry", "coherence", "verticality", "heading",
  "stillness", "periodicity", "groundedness",
  "cohesion", "dissent", "unison", "fragmentation",
  "energy_spread", "field_intensity", "convergence", "lead_strength", "contrast", "aggregate_energy",
];

const VALID_QUALITIES = new Set<string>(ALL_QUALITIES);

export type ActHandler = (msg: ActMessage) => void;
export type StateHandler = (state: RuntimeState) => void;

/**
 * Edge state key: "dancerId:readingId:intentName"
 * Tracks whether each reading-intent pair was active last frame.
 */
type EdgeState = Map<string, boolean>;

/** Per-dancer per-quality staleness tracking */
interface DancerMeta {
  lastUpdateFrame: Record<string, number>;   // quality -> last frame updated
  trajectoryBuffers: Map<string, number[]>;  // readingId -> recent values
}

/**
 * The Runtime is the brain — it ticks at 30fps, evaluating the
 * scene's dataflow graph each frame.
 */
export class Runtime {
  private scene: SceneConfig;
  private dancers = new Map<string, DancerState>();
  private senses = new Map<string, Sense>();
  private smoothers = new Map<string, Smooth>();
  private recognizers = new Map<string, Recognize>();
  private edgeState: EdgeState = new Map();
  private hysteresisState: Map<string, HysteresisState> = new Map(); // dancerId -> state
  private dancerMeta = new Map<string, DancerMeta>();
  private lastEmitted = new Map<string, number>(); // act address -> last value (for deadband)
  private velocityHistories = new Map<string, number[]>();
  private cohesionHistory: number[] = [];
  private readonly RELATIONAL_WINDOW = 20;
  // lead_id hysteresis: leadership only transfers when a new candidate leads for ≥10 frames
  private _leadId: string | null = null;
  private _leadChallenger: { id: string; frames: number } | null = null;
  private readonly LEAD_HYSTERESIS_MARGIN = 0.1;
  private readonly LEAD_HYSTERESIS_FRAMES = 10;
  private interval: ReturnType<typeof setInterval> | null = null;
  private _tick = 0;
  private _translatorState: TranslatorState = { tempo: 120, playing: false, scene: 0 };

  private onAct: ActHandler | null = null;
  private onState: StateHandler | null = null;

  constructor(scene: SceneConfig) {
    this.scene = scene;
    this.initDancers(scene);
  }

  setActHandler(handler: ActHandler) {
    this.onAct = handler;
  }

  setStateHandler(handler: StateHandler) {
    this.onState = handler;
  }

  /** Feed raw quality data from OSC input. */
  updateQuality(dancerId: string, quality: QualityName, raw: number) {
    if (!VALID_QUALITIES.has(quality)) return;
    const dancer = this.dancers.get(dancerId);
    const sense = this.senses.get(dancerId);
    const smoother = this.smoothers.get(dancerId);
    const meta = this.dancerMeta.get(dancerId);
    if (!dancer || !sense) return;

    // Sense -> Smooth pipeline. Smoothing is on by default (non-negotiable with
    // real sensor data); only an explicit `settings.smoothing: false` disables it.
    let value = sense.update(quality, raw);
    if (smoother && (this.scene.settings?.smoothing ?? true)) {
      value = smoother.filter(quality, value);
    }
    dancer.qualities[quality] = value;

    // Track staleness
    if (meta) {
      meta.lastUpdateFrame[quality] = this._tick;
    }
  }

  /** Feed a gesture event from OSC input. */
  receiveGesture(dancerId: string, gesture: string) {
    const now = Date.now();
    const recognizer = this.recognizers.get(dancerId);
    if (!recognizer) return;

    const accepted = recognizer.receive(gesture, now);
    if (!accepted) return;

    const dancer = this.dancers.get(dancerId);
    if (dancer) {
      dancer.lastGesture = gesture;
      dancer.lastGestureTime = now;
    }
  }

  /** Update translator state from /ralf/state/* messages */
  updateTranslatorState(update: Partial<TranslatorState>) {
    Object.assign(this._translatorState, update);
  }

  /** Advance one frame. Public so tests can drive the loop deterministically. */
  tick() {
    this._tick++;
    try {
    const settings = this.scene.settings;
    const stalenessFrames = settings?.staleness_frames ?? 90;
    const hysteresisBand = settings?.hysteresis_band ?? 0.05;

    // Staleness decay
    for (const [dancerId, dancer] of this.dancers) {
      const meta = this.dancerMeta.get(dancerId);
      if (!meta) continue;
      for (const quality of ALL_QUALITIES) {
        const lastUpdate = meta.lastUpdateFrame[quality] ?? 0;
        if (this._tick - lastUpdate > stalenessFrames && lastUpdate > 0) {
          dancer.qualities[quality] = Math.max(0, dancer.qualities[quality] - 0.02);
        }
      }
    }

    // Update velocity histories for relational computation
    for (const [dancerId, dancer] of this.dancers) {
      if (dancerId.startsWith("_")) continue;
      let history = this.velocityHistories.get(dancerId);
      if (!history) {
        history = [];
        this.velocityHistories.set(dancerId, history);
      }
      history.push(dancer.qualities.velocity);
      if (history.length > this.RELATIONAL_WINDOW) {
        history.splice(0, history.length - this.RELATIONAL_WINDOW);
      }
    }

    // Compute relational qualities and inject into _crowd virtual dancer
    const activeDancers = [...this.dancers.keys()].filter(id => !id.startsWith("_"));
    if (activeDancers.length > 1) {
      const relational = computeRelational(
        this.dancers,
        this.velocityHistories,
        this.cohesionHistory,
        this.RELATIONAL_WINDOW,
      );

      let crowd = this.dancers.get("_crowd");
      if (!crowd) {
        crowd = {
          id: "_crowd",
          qualities: Object.fromEntries(ALL_QUALITIES.map(q => [q, 0])) as Record<QualityName, number>,
          lastGesture: null,
          lastGestureTime: 0,
        };
        this.dancers.set("_crowd", crowd);
      }
      crowd.qualities.cohesion = relational.cohesion;
      crowd.qualities.dissent = relational.dissent;
      crowd.qualities.unison = relational.unison;
      crowd.qualities.fragmentation = relational.fragmentation;
      crowd.qualities.energy_spread = relational.energy_spread;
      crowd.qualities.field_intensity = relational.field_intensity;
      crowd.qualities.convergence = relational.convergence;
      crowd.qualities.lead_strength = relational.lead_strength;
      crowd.qualities.contrast = relational.contrast;
      crowd.qualities.aggregate_energy = relational.aggregate_energy;

      // lead_id hysteresis: only transfer leadership after ≥10 consecutive frames
      this._leadId = this.applyLeadHysteresis(relational);
      crowd.meta = {
        lead_id: this._leadId ?? "",
        max_dissent_id: relational.maxDissentId ?? "",
      };
    } else {
      this.dancers.delete("_crowd");
      this._leadId = null;
      this._leadChallenger = null;
    }

    const allReadings: ReadingValue[] = [];
    const crowd = this.dancers.get("_crowd");

    for (const dancer of this.dancers.values()) {
      const hState = this.hysteresisState.get(dancer.id) ?? new Map();
      this.hysteresisState.set(dancer.id, hState);

      for (const readingConfig of this.scene.readings) {
        const scope = readingConfig.scope;

        // scope routing:
        //   undefined / "per_dancer" → real dancers only (skip _crowd)
        //   "crowd"                  → _crowd only (handled in the crowd pass below)
        //   "broadcast"              → _crowd only (handled in the crowd pass below)
        if (dancer.id === "_crowd") continue;
        if (scope === "crowd" || scope === "broadcast") continue;

        this.evaluateReading(dancer, readingConfig, hState, hysteresisBand, allReadings);
      }
    }

    // crowd + broadcast pass: evaluate once against _crowd
    if (crowd) {
      const hState = this.hysteresisState.get("_crowd") ?? new Map();
      this.hysteresisState.set("_crowd", hState);

      for (const readingConfig of this.scene.readings) {
        const scope = readingConfig.scope;
        if (scope !== "crowd" && scope !== "broadcast") continue;

        // For broadcast, determine which real dancer gets the intent context
        const targetId = scope === "broadcast"
          ? (crowd.meta?.lead_id || this.firstRealDancerId())
          : "_crowd";

        this.evaluateReading(crowd, readingConfig, hState, hysteresisBand, allReadings, targetId);
      }
    }

    // Mark stale dancers
    for (const [dancerId, dancer] of this.dancers) {
      const meta = this.dancerMeta.get(dancerId);
      if (!meta) continue;
      const updatedQualities = Object.entries(meta.lastUpdateFrame).filter(([, frame]) => frame > 0);
      dancer.stale = updatedQualities.length > 0 &&
        updatedQualities.every(([, frame]) => this._tick - frame > stalenessFrames);
    }

    this.onState?.({
      dancers: this.dancers,
      readings: allReadings,
      tick: this._tick,
      translatorState: { ...this._translatorState },
    });
    } catch (err) {
      console.error("[runtime] tick error:", err);
      return;
    }
  }

  private firstRealDancerId(): string {
    for (const id of this.dancers.keys()) {
      if (!id.startsWith("_")) return id;
    }
    return "_crowd";
  }

  private applyLeadHysteresis(relational: RelationalResult): string | null {
    const candidate = relational.leadId;
    if (!candidate) { this._leadChallenger = null; return this._leadId; }
    if (candidate === this._leadId) { this._leadChallenger = null; return this._leadId; }

    // New candidate must beat current leader by MARGIN for FRAMES consecutive ticks
    if (this._leadChallenger?.id === candidate) {
      this._leadChallenger.frames++;
    } else {
      this._leadChallenger = { id: candidate, frames: 1 };
    }

    if (this._leadChallenger.frames >= this.LEAD_HYSTERESIS_FRAMES) {
      this._leadChallenger = null;
      return candidate;
    }
    return this._leadId;
  }

  private evaluateReading(
    dancer: DancerState,
    readingConfig: ReadingConfig,
    hState: HysteresisState,
    hysteresisBand: number,
    allReadings: ReadingValue[],
    overrideDancerId?: string,  // broadcast: fire intents as this dancer
  ) {
    const effectiveDancerId = overrideDancerId ?? dancer.id;
    const reading = combine(readingConfig, dancer.qualities, hState, hysteresisBand);

    // Trajectory gating
    if (readingConfig.trajectory) {
      const trajKey = readingConfig.id;
      const meta = this.dancerMeta.get(dancer.id);
      if (meta) {
        let buf = meta.trajectoryBuffers.get(trajKey);
        if (!buf) { buf = []; meta.trajectoryBuffers.set(trajKey, buf); }
        buf.push(reading.value);
        const window = readingConfig.trajectory.window;
        if (buf.length > window) buf.splice(0, buf.length - window);

        if (buf.length >= 2) {
          const slope = linearRegressionSlope(buf);
          reading.slope = slope;
          let trajActive = true;
          if (readingConfig.trajectory.above !== undefined && slope < readingConfig.trajectory.above)
            trajActive = false;
          if (readingConfig.trajectory.below !== undefined && slope > readingConfig.trajectory.below)
            trajActive = false;
          if (!trajActive) reading.active = false;
        } else {
          reading.active = false;
        }
      }
    }

    allReadings.push(reading);

    const readingActiveKey = `${effectiveDancerId}:${readingConfig.id}:__active__`;
    const readingWasActive = this.edgeState.get(readingActiveKey) ?? false;
    this.edgeState.set(readingActiveKey, reading.active);

    if (reading.active) {
      this.resolveIntents(effectiveDancerId, readingConfig, reading);
    } else {
      if (readingWasActive && readingConfig.on_exit) {
        for (const intentName of readingConfig.on_exit) {
          this.fireIntent(intentName, reading);
        }
      }
      this.clearEdges(effectiveDancerId, readingConfig);
    }
  }

  private resolveIntents(
    dancerId: string,
    config: ReadingConfig,
    reading: ReadingValue
  ) {
    if (!config.intents) return;

    for (const entry of config.intents) {
      let intentName: string;
      let inRange: boolean;
      let mode: "edge" | "continuous" = "edge";

      if (typeof entry === "string") {
        intentName = entry;
        inRange = true;
      } else {
        intentName = entry.intent;
        mode = entry.mode ?? "edge";
        inRange = true;
        if (entry.above !== undefined && reading.value < entry.above)
          inRange = false;
        if (entry.below !== undefined && reading.value > entry.below)
          inRange = false;
      }

      const edgeKey = `${dancerId}:${config.id}:${intentName}`;
      const wasActive = this.edgeState.get(edgeKey) ?? false;
      this.edgeState.set(edgeKey, inRange);

      if (!inRange) continue;

      // Continuous mode: fire every tick while active
      if (mode === "continuous") {
        this.fireIntent(intentName, reading);
        continue;
      }

      // Edge mode: fire only on rising edge
      if (wasActive) continue;
      this.fireIntent(intentName, reading);
    }
  }

  private fireIntent(intentName: string, reading: ReadingValue) {
    const intentEntry = this.scene.intents[intentName];
    if (!intentEntry) return;

    let pool: IntentOption[];
    let deterministic = false;

    if (Array.isArray(intentEntry)) {
      pool = intentEntry;
    } else {
      pool = intentEntry.pool;
      deterministic = intentEntry.deterministic ?? false;
    }

    if (pool.length === 0) return;

    const chosen = draw(pool, deterministic);
    if (!chosen) return;

    const msg = act(chosen, reading.value);

    // Deadband: only emit set/ actions if value changed enough
    if (chosen.action.startsWith("set/")) {
      const lastVal = this.lastEmitted.get(msg.address);
      if (lastVal !== undefined && Math.abs(reading.value - lastVal) < 0.01) {
        return; // suppress near-identical value
      }
      this.lastEmitted.set(msg.address, reading.value);
    }

    this.onAct?.(msg);
  }

  private clearEdges(dancerId: string, config: ReadingConfig) {
    if (config.intents) {
      for (const entry of config.intents) {
        const intentName = typeof entry === "string" ? entry : entry.intent;
        this.edgeState.set(`${dancerId}:${config.id}:${intentName}`, false);
      }
    }
  }

  start(fps = 30) {
    if (this.interval) return;
    const ms = Math.round(1000 / fps);
    this.interval = setInterval(() => this.tick(), ms);
  }

  stop() {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  getState(): RuntimeState {
    const settings = this.scene.settings;
    const stalenessFrames = settings?.staleness_frames ?? 90;

    // Compute stale flags for on-demand state requests
    for (const [dancerId, dancer] of this.dancers) {
      const meta = this.dancerMeta.get(dancerId);
      if (!meta) continue;
      const updatedQualities = Object.entries(meta.lastUpdateFrame).filter(([, frame]) => frame > 0);
      dancer.stale = updatedQualities.length > 0 &&
        updatedQualities.every(([, frame]) => this._tick - frame > stalenessFrames);
    }

    return {
      dancers: new Map(this.dancers),
      readings: this.scene.readings.flatMap((r) =>
        [...this.dancers.values()].map((d) => combine(r, d.qualities))
      ),
      tick: this._tick,
      translatorState: { ...this._translatorState },
    };
  }

  /** Full reset: clears all state */
  loadScene(scene: SceneConfig) {
    this.stop();
    this.scene = scene;
    this.dancers.clear();
    this.senses.clear();
    this.smoothers.clear();
    this.recognizers.clear();
    this.edgeState.clear();
    this.hysteresisState.clear();
    this.dancerMeta.clear();
    this.lastEmitted.clear();
    this.velocityHistories.clear();
    this.cohesionHistory = [];
    this._leadId = null;
    this._leadChallenger = null;
    this._tick = 0;
    this.initDancers(scene);
  }

  getScene(): SceneConfig {
    return this.scene;
  }

  /** Hot-reload: updates scene config WITHOUT clearing dancers, senses, smoothers, or edge state */
  updateScene(patch: Partial<SceneConfig>) {
    if (patch.readings !== undefined) this.scene.readings = patch.readings;
    if (patch.intents !== undefined) this.scene.intents = patch.intents;
    if (patch.settings !== undefined) this.scene.settings = { ...this.scene.settings, ...patch.settings };
    if (patch.name !== undefined) this.scene.name = patch.name;
    if (patch.translator !== undefined) this.scene.translator = patch.translator;
    // Note: dancers are NOT updated — adding/removing dancers requires loadScene()
  }

  private initDancers(scene: SceneConfig) {
    const settings = scene.settings;
    const decay = settings?.adaptive_range_decay ?? 0.001;
    // Warm-up and min-range apply by default; opting out is explicit
    // (settings.warmup_frames / settings.min_range), never by omitting settings.
    const warmup = settings?.warmup_frames ?? 90;
    const minRange = settings?.min_range ?? 0.05;
    const smoothMinCutoff = settings?.smoothing_min_cutoff ?? 1.0;
    const smoothBeta = settings?.smoothing_beta ?? 0.007;

    for (const d of scene.dancers) {
      this.dancers.set(d.id, {
        id: d.id,
        qualities: Object.fromEntries(
          ALL_QUALITIES.map((q) => [q, 0])
        ) as Record<QualityName, number>,
        lastGesture: null,
        lastGestureTime: 0,
      });
      this.senses.set(d.id, new Sense(decay, warmup, minRange));
      this.smoothers.set(d.id, new Smooth(smoothMinCutoff, smoothBeta));
      this.recognizers.set(d.id, new Recognize());
      this.dancerMeta.set(d.id, {
        lastUpdateFrame: {},
        trajectoryBuffers: new Map(),
      });
    }
  }
}
