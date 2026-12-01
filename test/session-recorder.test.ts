import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runtime } from "../src/engine/runtime.js";
import { draw } from "../src/primitives/draw.js";
import { SessionRecorder } from "../src/recording/session-recorder.js";
import { attachRecorder, recordingRandom } from "../src/recording/attach.js";
import { replaySession } from "../src/recording/replay.js";
import type { ActMessage, QualityName, SceneConfig } from "../src/types.js";

function makeScene(): SceneConfig {
  return {
    name: "recorder-test",
    dancers: [{ id: "d1", input: { type: "mediapipe", port: 6448 } }],
    readings: [
      {
        id: "burst",
        mix: { velocity: 1.0 },
        gate: { velocity: { above: 0.5 } },
        intents: ["hit"],
      },
      {
        id: "level",
        mix: { velocity: 1.0 },
        intents: [{ intent: "shape", mode: "continuous" }],
      },
    ],
    intents: {
      hit: [
        { action: "trigger/kick", weight: 3 },
        { action: "trigger/snare", weight: 2 },
        { action: "trigger/clap", weight: 1 },
      ],
      shape: [
        { action: "set/filter", weight: 2 },
        { action: "set/lfo", weight: 1 },
      ],
    },
    translator: { type: "osc", port: 12000 },
    settings: { warmup_frames: 5 },
  };
}

function irregularClock(start: number) {
  let t = start;
  let seed = 12345;
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    t += [0, 1, 34][seed % 3];
    return t;
  };
}

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ralf-rec-"));
  path = join(dir, "session.jsonl");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function readLines(): string[] {
  return readFileSync(path, "utf-8").split("\n").filter((l) => l !== "");
}

async function recordSession(ticks = 300) {
  const scene = makeScene();
  const recorder = new SessionRecorder(path, irregularClock(1_700_000_000_000));
  const runtime = new Runtime(scene, {
    random: recordingRandom(recorder),
    now: () => recorder.currentMs(),
  });
  const live: ActMessage[] = [];
  attachRecorder(runtime, recorder, (msg) => live.push(msg));
  recorder.start(scene, 30);

  for (let i = 0; i < ticks; i++) {
    const value = 50 + 50 * Math.sin(i / 7);
    recorder.record({ kind: "quality", dancer: "d1", quality: "velocity", value });
    runtime.updateQuality("d1", "velocity" as QualityName, value);
    if (i % 37 === 5) {
      recorder.record({ kind: "gesture", dancer: "d1", gesture: "clap" });
      runtime.receiveGesture("d1", "clap");
    }
    if (i === 100) {
      recorder.record({ kind: "translator_state", update: { tempo: 128 } });
      runtime.updateTranslatorState({ tempo: 128 });
    }
    if (i === 150) {
      const patch = { intents: { ...scene.intents, hit: [{ action: "trigger/rim", weight: 1 }] } };
      recorder.record({ kind: "scene_patch", patch });
      runtime.updateScene(patch);
    }
    runtime.tick();
  }
  await recorder.close();
  return live;
}

describe("session recorder", () => {
  it("replays a recorded session to the same act messages under an irregular clock", async () => {
    const live = await recordSession();
    const lines = readLines();

    const replayed = replaySession(lines);

    expect(live.length).toBeGreaterThan(1);
    expect(lines.filter((l) => JSON.parse(l).kind === "draw").length).toBeGreaterThan(0);
    expect(live.some((m) => m.address.endsWith("/rim"))).toBe(true);
    expect(replayed).toEqual(live);
  });

  it("writes the header first, with the scene, and never lets t decrease", async () => {
    await recordSession(60);
    const entries = readLines().map((l) => JSON.parse(l));

    expect(entries[0].kind).toBe("header");
    expect(entries[0].version).toBe(1);
    expect(entries[0].fps).toBe(30);
    expect(entries[0].scene).toEqual(makeScene());

    const times = entries.slice(1).map((e) => e.t as number);
    for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThanOrEqual(times[i - 1]);
  });

  it("throws on replay when a draw line is missing", async () => {
    await recordSession();
    const lines = readLines();
    const drawIndex = lines.findIndex((l) => JSON.parse(l).kind === "draw");
    lines.splice(drawIndex, 1);

    expect(() => replaySession(lines)).toThrow(/random number/);
  });

  it("creates the recording folder when it is missing", async () => {
    const nested = join(dir, "missing", "session.jsonl");
    const recorder = new SessionRecorder(nested);
    recorder.start(makeScene(), 30);
    recorder.record({ kind: "tick", n: 1 });
    await recorder.close();
    expect(readFileSync(nested, "utf-8").split("\n").filter(Boolean)).toHaveLength(2);
  });

  it("refuses to start over an existing recording", async () => {
    const first = new SessionRecorder(path);
    first.start(makeScene(), 30);
    await first.close();
    expect(() => new SessionRecorder(path).start(makeScene(), 30)).toThrow(/EEXIST/);
  });
});

describe("draw with an injected random source", () => {
  const options = [
    { action: "a", weight: 0 },
    { action: "b", weight: 3 },
    { action: "c", weight: 1 },
  ];

  it("picks the first positive-weight option when random is 0", () => {
    expect(draw(options, false, () => 0)?.action).toBe("b");
  });

  it("picks the last option when random is just under 1", () => {
    expect(draw(options, false, () => 0.999)?.action).toBe("c");
  });
});
