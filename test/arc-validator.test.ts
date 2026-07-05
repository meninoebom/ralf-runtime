import { describe, it, expect } from "vitest";
import { validateScene, assertSceneValid, SceneValidationError } from "../src/scenes/validator.js";
import type { SceneConfig } from "../src/types.js";

// A minimal valid scene carrying a well-formed arc. Two readings so engagement /
// exit_when have real ids to reference, and two phases so ordering matters.
function arcScene(): SceneConfig {
  return {
    version: 1,
    name: "arc-test",
    dancers: [{ id: "maya" }],
    readings: [
      { id: "energy", mix: { velocity: 0.5, jerkiness: 0.5 }, intents: ["add_energy"] },
      { id: "stillness_r", mix: { stillness: 1 } },
    ],
    intents: {
      add_energy: [{ action: "trigger/boom", weight: 1 }],
    },
    translator: { type: "osc", port: 12000 },
    arc: {
      engagement: { reading: "energy", window: 10 },
      on_complete: "hold",
      phases: [
        { id: "emerge", duration: [20, 40] },
        { id: "peak", duration: [30, 60], exit_when: { reading: "stillness_r", above: 0.8, sustain: 5 } },
      ],
    },
  };
}

describe("Arc validator — happy path", () => {
  it("a well-formed arc scene validates with no errors", () => {
    expect(validateScene(arcScene())).toEqual([]);
  });

  it("a scene WITHOUT an arc validates exactly as before (regression)", () => {
    const scene = arcScene();
    delete scene.arc;
    expect(validateScene(scene)).toEqual([]);
  });

  it("a reading referencing every declared phase id validates", () => {
    const scene = arcScene();
    scene.readings[0].phases = ["emerge", "peak"];
    expect(validateScene(scene)).toEqual([]);
  });

  it("an AWAIT phase (exit_when, no duration) validates", () => {
    const scene = arcScene();
    scene.arc!.phases = [
      { id: "await", exit_when: { reading: "energy", above: 0.1, sustain: 2 } },
      { id: "emerge", duration: [20, 40] },
    ];
    expect(validateScene(scene)).toEqual([]);
  });
});

describe("Arc validator — rule 1: duplicate phase ids", () => {
  it("rejects duplicate phase ids, naming the id", () => {
    const scene = arcScene();
    scene.arc!.phases = [
      { id: "peak", duration: [10, 20] },
      { id: "peak", duration: [10, 20] },
    ];
    const errors = validateScene(scene);
    expect(errors.length).toBe(1);
    expect(errors[0].message).toContain("peak");
    expect(errors[0].message).toContain("Duplicate");
  });
});

describe("Arc validator — rule 2: reading.phases → unknown phase id", () => {
  it("rejects a reading phase reference not in the arc, naming reading and phase", () => {
    const scene = arcScene();
    scene.readings[0].phases = ["emerge", "bogus"];
    const errors = validateScene(scene);
    expect(errors.length).toBe(1);
    expect(errors[0].message).toContain("energy");
    expect(errors[0].message).toContain("bogus");
  });

  it("a reading with phases but no arc at all fails (no phase ids exist)", () => {
    const scene = arcScene();
    delete scene.arc;
    scene.readings[0].phases = ["emerge"];
    const errors = validateScene(scene);
    expect(errors.length).toBe(1);
    expect(errors[0].message).toContain("emerge");
  });
});

describe("Arc validator — rule 3: unknown reading references", () => {
  it("rejects engagement referencing an unknown reading id", () => {
    const scene = arcScene();
    scene.arc!.engagement.reading = "ghost";
    const errors = validateScene(scene);
    expect(errors.length).toBe(1);
    expect(errors[0].message).toContain("ghost");
    expect(errors[0].path).toBe("arc.engagement.reading");
  });

  it("rejects exit_when referencing an unknown reading id, naming the phase", () => {
    const scene = arcScene();
    scene.arc!.phases[1].exit_when!.reading = "ghost";
    const errors = validateScene(scene);
    expect(errors.length).toBe(1);
    expect(errors[0].message).toContain("peak");
    expect(errors[0].message).toContain("ghost");
  });
});

describe("Arc validator — rule 4: duration ranges", () => {
  it("rejects duration min > max, naming the phase", () => {
    const scene = arcScene();
    scene.arc!.phases[0].duration = [40, 20];
    const errors = validateScene(scene);
    expect(errors.length).toBe(1);
    expect(errors[0].message).toContain("emerge");
    expect(errors[0].message).toContain("exceeds");
  });

  it("rejects a negative duration value, naming the phase", () => {
    const scene = arcScene();
    scene.arc!.phases[0].duration = [-5, 20];
    const errors = validateScene(scene);
    expect(errors.length).toBe(1);
    expect(errors[0].message).toContain("emerge");
    expect(errors[0].message).toContain("negative");
  });
});

describe("Arc validator — rule 5: empty phases", () => {
  it("rejects an arc with an empty phases array", () => {
    const scene = arcScene();
    scene.arc!.phases = [];
    const errors = validateScene(scene);
    // engagement.reading still resolves, so the only error is the empty phases.
    expect(errors.some((e) => e.path === "arc.phases")).toBe(true);
    expect(errors.find((e) => e.path === "arc.phases")!.message).toContain("empty");
  });
});

describe("Arc validator — rule 6: sustain / window bounds", () => {
  it("rejects exit_when.sustain <= 0, naming the phase", () => {
    const scene = arcScene();
    scene.arc!.phases[1].exit_when!.sustain = 0;
    const errors = validateScene(scene);
    expect(errors.length).toBe(1);
    expect(errors[0].message).toContain("peak");
    expect(errors[0].message).toContain("sustain");
  });

  it("rejects engagement.window <= 0", () => {
    const scene = arcScene();
    scene.arc!.engagement.window = 0;
    const errors = validateScene(scene);
    expect(errors.length).toBe(1);
    expect(errors[0].path).toBe("arc.engagement.window");
  });
});

describe("Arc validator — exit_when needs a threshold", () => {
  it("rejects exit_when with neither above nor below, naming the phase", () => {
    const scene = arcScene();
    scene.arc!.phases[1].exit_when = { reading: "stillness_r", sustain: 5 };
    const errors = validateScene(scene);
    expect(errors.length).toBe(1);
    expect(errors[0].message).toContain("peak");
    expect(errors[0].message).toContain("neither above nor below");
  });

  it("accepts exit_when with only below", () => {
    const scene = arcScene();
    scene.arc!.phases[1].exit_when = { reading: "stillness_r", below: 0.05, sustain: 5 };
    expect(validateScene(scene)).toEqual([]);
  });
});

// The structural (zod) layer must accept the arc block and preserve it through
// the load gate — otherwise the whole feature is silently stripped on load.
describe("Arc structural schema (Layer 1)", () => {
  it("assertSceneValid preserves the arc block round-trip", () => {
    const { scene } = assertSceneValid(arcScene());
    expect(scene.arc).toBeDefined();
    expect(scene.arc!.phases.length).toBe(2);
    expect(scene.arc!.phases[1].exit_when!.sustain).toBe(5);
  });

  it("rejects a typo'd key inside a phase (strict)", () => {
    const scene = JSON.parse(JSON.stringify(arcScene()));
    scene.arc.phases[0].duraton = [10, 20]; // typo
    expect(() => assertSceneValid(scene)).toThrow(SceneValidationError);
  });

  it("rejects a typo'd key inside exit_when (strict)", () => {
    const scene = JSON.parse(JSON.stringify(arcScene()));
    scene.arc.phases[1].exit_when.sustian = 5; // typo
    expect(() => assertSceneValid(scene)).toThrow(SceneValidationError);
  });

  it("throws SceneValidationError on a blocking arc finding via the load gate", () => {
    const scene = arcScene();
    scene.arc!.engagement.reading = "ghost";
    expect(() => assertSceneValid(scene)).toThrow(SceneValidationError);
  });
});
