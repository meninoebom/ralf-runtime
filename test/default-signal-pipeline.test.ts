import { describe, it, expect } from "vitest";
import { Runtime } from "../src/engine/runtime.js";
import type { SceneConfig } from "../src/types.js";

/**
 * Regression guards for the always-on signal pipeline.
 *
 * The Sense -> Smooth pipeline (warm-up, min-range floor, One Euro smoothing)
 * is non-negotiable with real sensor data. It used to be silently disabled for
 * any scene without a `settings` block (house-session.json ran raw). These
 * tests pin the fixed contract: defaults apply when settings are absent or
 * partial, and opting out requires explicit keys.
 */

function makeScene(overrides: Partial<SceneConfig> = {}): SceneConfig {
  return {
    name: "test",
    dancers: [{ id: "d1", input: { type: "mediapipe", port: 6448 } }],
    readings: [],
    intents: {},
    translator: { type: "osc", port: 12000 },
    ...overrides,
  };
}

function velocity(runtime: Runtime): number {
  const dancer = runtime.getState().dancers.get("d1");
  expect(dancer).toBeDefined();
  return dancer!.qualities.velocity;
}

describe("default signal pipeline (no settings block)", () => {
  it("applies the 90-frame warm-up: extreme early inputs still read 0.5", () => {
    const runtime = new Runtime(makeScene()); // no settings at all
    runtime.updateQuality("d1", "velocity", 0);
    runtime.updateQuality("d1", "velocity", 100);
    runtime.updateQuality("d1", "velocity", 100);
    expect(velocity(runtime)).toBe(0.5);
  });

  it("applies smoothing after warm-up: a step input does not jump instantly", () => {
    const runtime = new Runtime(makeScene()); // no settings at all
    for (let i = 0; i < 90; i++) {
      runtime.updateQuality("d1", "velocity", 0);
    }
    // Post-warm-up step to the max of the observed range. Raw normalization
    // would read ~1.0 immediately; the One Euro filter must lag it.
    runtime.updateQuality("d1", "velocity", 100);
    runtime.updateQuality("d1", "velocity", 100);
    expect(velocity(runtime)).toBeLessThan(0.9);
  });
});

describe("partial settings block", () => {
  it("still smooths by default when settings only customizes other keys", () => {
    const runtime = new Runtime(
      makeScene({ settings: { warmup_frames: 0, min_range: 0 } })
    );
    runtime.updateQuality("d1", "velocity", 0);
    runtime.updateQuality("d1", "velocity", 100);
    runtime.updateQuality("d1", "velocity", 100);
    expect(velocity(runtime)).toBeLessThan(0.9);
  });
});

describe("explicit opt-out", () => {
  it("smoothing: false with zero warm-up yields raw normalized values", () => {
    const runtime = new Runtime(
      makeScene({
        settings: { warmup_frames: 0, min_range: 0, smoothing: false },
      })
    );
    runtime.updateQuality("d1", "velocity", 0);
    runtime.updateQuality("d1", "velocity", 100);
    expect(velocity(runtime)).toBeGreaterThan(0.9);
  });
});
