import { describe, it, expect } from "vitest";
import { Runtime } from "../src/engine/runtime.js";
import type { SceneConfig, ActMessage, RuntimeState } from "../src/types.js";

// Raw pipeline (warm-up 0, min-range 0, smoothing off) for deterministic values.
function makeArcScene(overrides: Partial<SceneConfig> = {}): SceneConfig {
  return {
    name: "arc-runtime-test",
    dancers: [{ id: "d1" }],
    readings: [],
    intents: {},
    translator: { type: "osc", port: 12000 },
    settings: { warmup_frames: 0, min_range: 0, smoothing: false },
    ...overrides,
  };
}

/** Calibrate a quality's adaptive range to [0,100] then set it; the value persists. */
function calibrateAndSet(runtime: Runtime, quality: any, value: number) {
  runtime.updateQuality("d1", quality, 0);
  runtime.updateQuality("d1", quality, 100);
  runtime.updateQuality("d1", quality, value);
}

function setPhaseActs(acts: ActMessage[]): ActMessage[] {
  return acts.filter((a) => a.address === "/ralf/act/trigger/set_phase");
}

describe("Arc runtime — set_phase broadcast", () => {
  it("emits set_phase exactly once per phase change with [phaseId, phaseIndex]", () => {
    const scene = makeArcScene({
      readings: [{ id: "eng", mix: { velocity: 1.0 } }],
      arc: {
        engagement: { reading: "eng", window: 1 },
        on_complete: "hold",
        phases: [
          { id: "intro", duration: [0.1, 0.1] }, // fixed → engagement-independent
          { id: "peak", duration: [0.1, 0.1] },
        ],
      },
    });
    const runtime = new Runtime(scene);
    const acts: ActMessage[] = [];
    runtime.setActHandler((m) => acts.push(m));
    calibrateAndSet(runtime, "velocity", 50);

    // 1s of ticks (~30 frames) passes both 0.1s phases; the second completes under
    // "hold" (no event). So exactly one set_phase: intro → peak.
    for (let i = 0; i < 40; i++) runtime.tick();

    const sp = setPhaseActs(acts);
    expect(sp.length).toBe(1);
    expect(sp[0].args).toEqual(["peak", 1]);
  });

  it("an arc-less scene never emits set_phase (arc path stays dormant)", () => {
    const scene = makeArcScene({
      readings: [{ id: "e", mix: { velocity: 1.0 }, intents: ["boom"] }],
      intents: { boom: [{ action: "trigger/boom", weight: 1 }] },
    });
    const runtime = new Runtime(scene);
    const acts: ActMessage[] = [];
    runtime.setActHandler((m) => acts.push(m));
    calibrateAndSet(runtime, "velocity", 80);
    for (let i = 0; i < 50; i++) runtime.tick();

    expect(setPhaseActs(acts).length).toBe(0);
    // and normal intents still fire (once, on rising edge)
    expect(acts.filter((a) => a.address === "/ralf/act/trigger/boom").length).toBe(1);
  });
});

describe("Arc runtime — phase-scoped listening", () => {
  it("a phases:['peak'] reading fires intents only during peak, but its VALUE is computed throughout", () => {
    const scene = makeArcScene({
      readings: [
        { id: "eng", mix: { velocity: 1.0 } },
        {
          id: "peakonly",
          mix: { energy: 1.0 },
          gate: { energy: { above: 0.3 } },
          intents: ["boom"],
          phases: ["peak"],
        },
      ],
      intents: { boom: [{ action: "trigger/boom", weight: 1 }] },
      arc: {
        engagement: { reading: "eng", window: 1 },
        on_complete: "hold",
        phases: [
          { id: "intro", duration: [0.2, 0.2] },
          { id: "peak", duration: [5, 5] },
        ],
      },
    });
    const runtime = new Runtime(scene);
    const acts: ActMessage[] = [];
    const states: RuntimeState[] = [];
    runtime.setActHandler((m) => acts.push(m));
    runtime.setStateHandler((s) => states.push(structuredCloneState(s)));

    calibrateAndSet(runtime, "velocity", 50);
    calibrateAndSet(runtime, "energy", 80); // peakonly would be active (0.8 > 0.3)

    // Run through intro into peak.
    for (let i = 0; i < 40; i++) runtime.tick();

    // During intro (phase 0), peakonly is NOT phase-live → no boom yet at the moment
    // it first becomes live. Confirm boom only appears at/after the intro→peak change.
    const sp = setPhaseActs(acts);
    expect(sp.length).toBe(1); // intro → peak

    const boomActs = acts.filter((a) => a.address === "/ralf/act/trigger/boom");
    expect(boomActs.length).toBe(1); // fires once on entering peak (rising edge), not during intro

    // Its VALUE was computed non-zero during intro (phase 0) — calibration stayed warm.
    const introStates = states.filter((s) => s.arcState?.phaseId === "intro");
    expect(introStates.length).toBeGreaterThan(0);
    const introPeakonly = introStates.at(-1)!.readings.find((r) => r.id === "peakonly");
    expect(introPeakonly).toBeDefined();
    expect(introPeakonly!.value).toBeGreaterThan(0.5); // computed ~0.8 despite not being phase-live
  });
});

describe("Arc runtime — falling edge on phase deactivation", () => {
  it("a phase change away from an active gated reading fires on_exit exactly once", () => {
    const scene = makeArcScene({
      readings: [
        { id: "eng", mix: { velocity: 1.0 } },
        {
          id: "introonly",
          mix: { energy: 1.0 },
          gate: { energy: { above: 0.3 } },
          intents: ["rise"],
          on_exit: ["fade"],
          phases: ["intro"],
        },
      ],
      intents: {
        rise: [{ action: "trigger/rise", weight: 1 }],
        fade: [{ action: "trigger/fade", weight: 1 }],
      },
      arc: {
        engagement: { reading: "eng", window: 1 },
        on_complete: "hold",
        phases: [
          { id: "intro", duration: [0.2, 0.2] },
          { id: "peak", duration: [5, 5] },
        ],
      },
    });
    const runtime = new Runtime(scene);
    const acts: ActMessage[] = [];
    runtime.setActHandler((m) => acts.push(m));

    calibrateAndSet(runtime, "velocity", 50);
    calibrateAndSet(runtime, "energy", 80);

    for (let i = 0; i < 60; i++) runtime.tick();

    // rise fired once (rising edge, during intro); fade fired once (falling edge when
    // the intro→peak change deactivated the reading), and never again.
    expect(acts.filter((a) => a.address === "/ralf/act/trigger/rise").length).toBe(1);
    expect(acts.filter((a) => a.address === "/ralf/act/trigger/fade").length).toBe(1);
  });
});

describe("Arc runtime — robustness on stale / missing input", () => {
  it("stale dancer during a long timed phase: no NaN engagement, no spurious advance", () => {
    const scene = makeArcScene({
      readings: [{ id: "eng", mix: { velocity: 1.0 } }],
      arc: {
        engagement: { reading: "eng", window: 2 },
        on_complete: "hold",
        phases: [{ id: "long", duration: [100, 100] }, { id: "next" }],
      },
    });
    const runtime = new Runtime(scene);
    runtime.setActHandler(() => {});

    // Move for a while (engagement rises), then go stale (stop feeding) for 200 ticks.
    calibrateAndSet(runtime, "velocity", 90);
    for (let i = 0; i < 100; i++) runtime.tick();
    for (let i = 0; i < 200; i++) {
      runtime.tick();
      const arc = runtime.getState().arcState!;
      expect(Number.isNaN(arc.engagement)).toBe(false);
      expect(arc.engagement).toBeGreaterThanOrEqual(0);
      expect(arc.engagement).toBeLessThanOrEqual(1);
      expect(arc.phaseIndex).toBe(0); // 100s duration never reached; no garbage advance
    }
  });

  it("arcState is absent for an arc-less scene and present for an arc scene", () => {
    const plain = new Runtime(makeArcScene({ readings: [{ id: "e", mix: { velocity: 1 } }] }));
    plain.setActHandler(() => {});
    plain.tick();
    expect(plain.getState().arcState).toBeUndefined();

    const arced = new Runtime(
      makeArcScene({
        readings: [{ id: "e", mix: { velocity: 1 } }],
        arc: { engagement: { reading: "e" }, phases: [{ id: "only" }] },
      }),
    );
    arced.setActHandler(() => {});
    arced.tick();
    const s = arced.getState().arcState;
    expect(s).toBeDefined();
    expect(s!.phaseId).toBe("only");
    expect(s!.totalPhases).toBe(1);
  });
});

// Shallow copy of the pieces of RuntimeState the assertions read (readings array +
// arcState), since the runtime reuses its live maps across ticks.
function structuredCloneState(s: RuntimeState): RuntimeState {
  return {
    ...s,
    readings: s.readings.map((r) => ({ ...r })),
    arcState: s.arcState ? { ...s.arcState } : undefined,
  };
}
