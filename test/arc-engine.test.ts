import { describe, it, expect } from "vitest";
import { ArcEngine } from "../src/engine/arc.js";
import type { ArcConfig, PhaseEvent } from "../src/types.js";

const DT = 0.1; // fake clock: 100ms frames

/** Feed one frame; readings is an object of reading id -> value. */
function tick(engine: ArcEngine, readings: Record<string, number>): PhaseEvent | null {
  return engine.update(DT, new Map(Object.entries(readings)));
}

/** Feed frames until a phase change fires or maxFrames is hit. */
function runUntilChange(
  engine: ArcEngine,
  readings: Record<string, number>,
  maxFrames = 2000,
): { event: PhaseEvent | null; frames: number } {
  for (let i = 1; i <= maxFrames; i++) {
    const event = tick(engine, readings);
    if (event) return { event, frames: i };
  }
  return { event: null, frames: maxFrames };
}

// A three-phase arc: AWAIT (condition only), a timed BUILD, and a timed PEAK that
// can exit early on sustained stillness.
function threePhaseConfig(overrides: Partial<ArcConfig> = {}): ArcConfig {
  return {
    engagement: { reading: "energy", window: 10 },
    on_complete: "hold",
    phases: [
      { id: "await", exit_when: { reading: "move", above: 0.15, sustain: 1.0 } },
      { id: "build", duration: [10, 20] },
      { id: "peak", duration: [30, 60], exit_when: { reading: "still", below: 0.05, sustain: 5 } },
    ],
    ...overrides,
  };
}

describe("ArcEngine — AWAIT (conditional-only phase)", () => {
  it("holds indefinitely with no movement and never spams events", () => {
    const engine = new ArcEngine(threePhaseConfig());
    let events = 0;
    for (let i = 0; i < 1000; i++) if (tick(engine, { energy: 0, move: 0, still: 1 })) events++;
    expect(events).toBe(0);
    expect(engine.getState().phaseIndex).toBe(0);
    expect(engine.getState().phaseId).toBe("await");
  });

  it("advances only after the condition sustains ~1s, with reason 'condition'", () => {
    const engine = new ArcEngine(threePhaseConfig());
    const met = { energy: 0, move: 0.2, still: 1 };
    // Not enough at 0.8s (8 frames).
    for (let i = 0; i < 8; i++) expect(tick(engine, met)).toBeNull();
    // Fires around the 10th frame (±1 for float/quantization).
    let ev: PhaseEvent | null = null;
    let n = 8;
    while (n < 20) {
      ev = tick(engine, met);
      n++;
      if (ev) break;
    }
    expect(ev).toEqual({ phaseId: "build", phaseIndex: 1, reason: "condition" });
    expect(n).toBeGreaterThanOrEqual(10);
    expect(n).toBeLessThanOrEqual(11);
  });

  it("decays the sustain timer at ~2x when the condition drops", () => {
    const engine = new ArcEngine(threePhaseConfig());
    const met = { energy: 0, move: 0.2, still: 1 };
    const unmet = { energy: 0, move: 0, still: 1 };
    // Build ~0.6s of sustain.
    for (let i = 0; i < 6; i++) expect(tick(engine, met)).toBeNull();
    // Drop for 0.2s → 2x decay removes ~0.4s, leaving ~0.2s.
    tick(engine, unmet);
    tick(engine, unmet);
    // From ~0.2s it now needs ~0.8s (≈8 met frames) to reach 1.0s. Without any decay
    // it would need only ~0.4s (≈4); a 1x decay ~0.6s (≈6). ≈8 proves the 2x rollback.
    let ev: PhaseEvent | null = null;
    let n = 0;
    while (n < 30) {
      ev = tick(engine, met);
      n++;
      if (ev) break;
    }
    expect(ev?.reason).toBe("condition");
    expect(n).toBeGreaterThanOrEqual(7);
    expect(n).toBeLessThanOrEqual(9);
  });
});

describe("ArcEngine — engagement modulates timed duration", () => {
  // A single timed phase; feeding a constant engagement value fixes the effective
  // duration (the time-weighted average of a constant is that constant).
  function timedConfig(): ArcConfig {
    return {
      engagement: { reading: "energy", window: 10 },
      on_complete: "hold",
      phases: [{ id: "p0", duration: [10, 20] }, { id: "p1" }],
    };
  }

  // Frame quantization + float accumulation of dt gives ±1 frame (±0.1s), so assert
  // at ±0.5s (precision 0); the three durations stay cleanly separated.
  it("engagement 0 → duration compresses to min (10s)", () => {
    const engine = new ArcEngine(timedConfig());
    const { event, frames } = runUntilChange(engine, { energy: 0 });
    expect(event?.reason).toBe("timer");
    expect(frames * DT).toBeCloseTo(10, 0);
  });

  it("engagement 0.5 → duration is the midpoint (15s)", () => {
    const engine = new ArcEngine(timedConfig());
    const { frames } = runUntilChange(engine, { energy: 0.5 });
    expect(frames * DT).toBeCloseTo(15, 0);
  });

  it("engagement 1.0 → duration stretches to max (20s)", () => {
    const engine = new ArcEngine(timedConfig());
    const { frames } = runUntilChange(engine, { energy: 1.0 });
    expect(frames * DT).toBeCloseTo(20, 0);
  });

  it("getState().engagement reflects the fed value", () => {
    const engine = new ArcEngine(timedConfig());
    tick(engine, { energy: 0.7 });
    expect(engine.getState().engagement).toBeCloseTo(0.7, 5);
  });
});

describe("ArcEngine — early conditional exit during a timed phase", () => {
  it("PEAK exits early on sustained stillness, before its duration, reason 'condition'", () => {
    const engine = new ArcEngine(threePhaseConfig());
    // Jump straight to PEAK (index 2) via two skips.
    engine.skip();
    engine.skip();
    expect(engine.getState().phaseId).toBe("peak");
    // Sustained stillness (still < 0.05) for 5s triggers early exit, well under the
    // 30s minimum duration. PEAK is the last phase, so under "hold" the early exit
    // completes the arc (no event) rather than emitting one — count frames to complete.
    let frames = 0;
    while (!engine.getState().complete && frames < 2000) {
      tick(engine, { energy: 1, move: 0, still: 0 });
      frames++;
    }
    expect(engine.getState().complete).toBe(true);
    expect(frames * DT).toBeCloseTo(5, 0); // exited at ~5s, not 30s
  });
});

describe("ArcEngine — HOLD suppresses both exit types", () => {
  it("HOLD freezes a timed exit until release", () => {
    const engine = new ArcEngine(threePhaseConfig());
    engine.skip(); // to BUILD (timed [10,20])
    engine.hold();
    for (let i = 0; i < 300; i++) expect(tick(engine, { energy: 1, move: 0, still: 1 })).toBeNull();
    expect(engine.getState().phaseId).toBe("build");
    expect(engine.getState().held).toBe(true);
    engine.hold(); // release
    const { event } = runUntilChange(engine, { energy: 0, move: 0, still: 1 });
    expect(event?.phaseId).toBe("peak");
  });

  it("HOLD freezes a conditional exit until release", () => {
    const engine = new ArcEngine(threePhaseConfig());
    engine.hold(); // hold on AWAIT
    for (let i = 0; i < 300; i++) expect(tick(engine, { energy: 0, move: 1, still: 1 })).toBeNull();
    expect(engine.getState().phaseIndex).toBe(0);
    engine.hold(); // release
    const { event } = runUntilChange(engine, { energy: 0, move: 0.2, still: 1 });
    expect(event?.reason).toBe("condition");
  });

  it("engagement keeps tracking while held", () => {
    const engine = new ArcEngine(threePhaseConfig());
    engine.hold();
    for (let i = 0; i < 20; i++) tick(engine, { energy: 0.8, move: 0, still: 1 });
    expect(engine.getState().engagement).toBeCloseTo(0.8, 5);
  });
});

describe("ArcEngine — skip", () => {
  it("advances immediately with reason 'manual'", () => {
    const engine = new ArcEngine(threePhaseConfig());
    const event = engine.skip();
    expect(event).toEqual({ phaseId: "build", phaseIndex: 1, reason: "manual" });
  });

  it("hold-then-skip lands held on the next phase and stays suppressed", () => {
    const engine = new ArcEngine(threePhaseConfig());
    engine.hold();
    const event = engine.skip();
    expect(event?.phaseId).toBe("build");
    expect(engine.getState().held).toBe(true);
    // still suppressed on the new phase
    for (let i = 0; i < 300; i++) expect(tick(engine, { energy: 1, move: 0, still: 1 })).toBeNull();
    expect(engine.getState().phaseId).toBe("build");
  });
});

describe("ArcEngine — on_complete semantics", () => {
  it("'hold' (default) sets complete=true after the final phase and stays pinned", () => {
    const engine = new ArcEngine({
      engagement: { reading: "energy" },
      on_complete: "hold",
      phases: [{ id: "a", duration: [1, 1] }, { id: "b", duration: [1, 1] }],
    });
    // Phase a expires (~1s) → event to b.
    const first = runUntilChange(engine, { energy: 0 });
    expect(first.event).toEqual({ phaseId: "b", phaseIndex: 1, reason: "timer" });
    // Phase b expires → completion (no event under hold).
    const second = runUntilChange(engine, { energy: 0 });
    expect(second.event).toBeNull();
    expect(engine.getState().complete).toBe(true);
    expect(engine.getState().phaseIndex).toBe(1);
    expect(engine.getState().progress).toBe(1);
    // Further updates are inert.
    expect(tick(engine, { energy: 0 })).toBeNull();
  });

  it("'loop' wraps to phase 0 with reason 'loop' and clears the engagement buffer", () => {
    const engine = new ArcEngine({
      engagement: { reading: "energy" },
      on_complete: "loop",
      phases: [{ id: "a", duration: [1, 1] }, { id: "b", duration: [1, 1] }],
    });
    runUntilChange(engine, { energy: 1 }); // a → b
    // Warm engagement high so we can see the buffer clear on the wrap.
    expect(engine.getState().engagement).toBeCloseTo(1, 5);
    const wrap = runUntilChange(engine, { energy: 1 }); // b → wrap to a
    expect(wrap.event).toEqual({ phaseId: "a", phaseIndex: 0, reason: "loop" });
    expect(engine.getState().complete).toBe(false);
    expect(engine.getState().engagement).toBe(0); // buffer cleared on loop
  });
});

describe("ArcEngine — reset & isPhaseLive", () => {
  it("reset returns to phase 0 with cleared timers and buffer", () => {
    const engine = new ArcEngine(threePhaseConfig());
    engine.skip();
    engine.skip();
    for (let i = 0; i < 20; i++) tick(engine, { energy: 0.9, move: 0, still: 1 });
    engine.reset();
    const s = engine.getState();
    expect(s.phaseIndex).toBe(0);
    expect(s.phaseId).toBe("await");
    expect(s.engagement).toBe(0);
    expect(s.held).toBe(false);
    expect(s.complete).toBe(false);
  });

  it("isPhaseLive: absent/empty list is always live", () => {
    const engine = new ArcEngine(threePhaseConfig());
    expect(engine.isPhaseLive()).toBe(true);
    expect(engine.isPhaseLive([])).toBe(true);
  });

  it("isPhaseLive: gates on the current phase id", () => {
    const engine = new ArcEngine(threePhaseConfig()); // on "await"
    expect(engine.isPhaseLive(["await"])).toBe(true);
    expect(engine.isPhaseLive(["build", "peak"])).toBe(false);
    engine.skip(); // to build
    expect(engine.isPhaseLive(["build", "peak"])).toBe(true);
    expect(engine.isPhaseLive(["await"])).toBe(false);
  });
});

describe("ArcEngine — robustness (no NaN on stale/garbage input)", () => {
  it("a missing engagement reading is treated as 0, no NaN", () => {
    const engine = new ArcEngine(threePhaseConfig());
    tick(engine, {}); // no readings at all
    expect(Number.isNaN(engine.getState().engagement)).toBe(false);
    expect(engine.getState().engagement).toBe(0);
  });

  it("a zero dt frame carries no time and does not advance", () => {
    const engine = new ArcEngine(threePhaseConfig());
    engine.skip(); // BUILD, timed
    for (let i = 0; i < 500; i++) engine.update(0, new Map([["energy", 1]]));
    expect(engine.getState().phaseId).toBe("build");
    expect(Number.isNaN(engine.getState().engagement)).toBe(false);
  });
});
