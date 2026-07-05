import { describe, it, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { assertSceneValid, validateScene } from "../src/scenes/validator.js";
import type { SceneConfig, TranslatorManifest } from "../src/types.js";
import { ToneTranslator } from "../translators/tonejs/src/translator.js";

const ROOT = process.cwd();

async function loadJson(relPath: string): Promise<any> {
  return JSON.parse(await readFile(join(ROOT, relPath), "utf-8"));
}

describe("arc-demo.json — the reference example scene", () => {
  it("passes the full validator against the tonejs manifest (no blocking errors)", async () => {
    const raw = await loadJson("scenes/arc-demo.json");
    const manifest = (await loadJson("translators/tonejs/manifest.json")) as TranslatorManifest;
    // Throws SceneValidationError on any blocking finding; a clean scene returns.
    const { scene, warnings } = assertSceneValid(raw, manifest);
    expect(scene.arc).toBeDefined();
    // The demo may carry advisory warnings, but zero of them may be blocking —
    // assertSceneValid already guaranteed that by not throwing. Sanity-check the
    // arc-specific rules produced nothing at all here (the scene is meant to be clean).
    const arcFindings = validateScene(scene as SceneConfig, manifest).filter((e) =>
      e.path.startsWith("arc"),
    );
    expect(arcFindings).toEqual([]);
    expect(warnings.filter((w) => w.path.startsWith("arc"))).toEqual([]);
  });

  it("realizes the score-concept skeleton with tunable-placeholder hints", async () => {
    const scene = (await loadJson("scenes/arc-demo.json")) as SceneConfig;
    const ids = scene.arc!.phases.map((p) => p.id);
    expect(ids).toEqual(["await", "emerge", "build", "peak", "breakdown", "resolve"]);

    const await_ = scene.arc!.phases[0];
    expect(await_.duration).toBeUndefined(); // AWAIT has no timed exit
    expect(await_.exit_when).toMatchObject({ reading: "movement", above: 0.15, sustain: 1.0 });

    const peak = scene.arc!.phases.find((p) => p.id === "peak")!;
    expect(peak.duration).toBeDefined(); // PEAK is timed AND conditional
    expect(peak.exit_when).toMatchObject({ reading: "stillness", sustain: 5 });

    expect(scene.arc!.on_complete).toBe("hold");

    // Every timed phase flags its duration as a rehearsal-tunable placeholder.
    for (const phase of scene.arc!.phases) {
      if (phase.duration) expect(phase.hint).toMatch(/PLACEHOLDER/);
    }
  });
});

describe("tonejs translator — set_phase handling (reference impl)", () => {
  it("routes /ralf/act/trigger/set_phase to the phase hook, not the value-first path", () => {
    const t = new ToneTranslator();
    const phaseChanges: Array<[string, number]> = [];
    let triggerCalled = false;
    t.onPhaseChange = (id, idx) => phaseChanges.push([id, idx]);
    t.onTrigger = () => {
      triggerCalled = true;
    };

    t.handleAct("/ralf/act/trigger/set_phase", ["peak", 3]);

    expect(phaseChanges).toEqual([["peak", 3]]);
    expect(triggerCalled).toBe(false); // did not fall through to the generic trigger path
    expect(t.currentPhaseId).toBe("peak");
    expect(t.currentPhaseIndex).toBe(3);
  });

  it("still dispatches ordinary trigger/set acts normally", () => {
    const t = new ToneTranslator();
    const triggers: Array<[string, number, unknown[]]> = [];
    const sets: Array<[string, number, unknown[]]> = [];
    t.onTrigger = (a, v, args) => triggers.push([a, v, args]);
    t.onSet = (a, v, args) => sets.push([a, v, args]);

    t.handleAct("/ralf/act/trigger/unmute_track", [0.8, "perc"]);
    t.handleAct("/ralf/act/set/filter_cutoff", [0.42]);

    expect(triggers).toEqual([["unmute_track", 0.8, ["perc"]]]);
    expect(sets).toEqual([["filter_cutoff", 0.42, []]]);
  });
});
