import { Runtime } from "../engine/runtime.js";
import type { ActMessage, QualityName } from "../types.js";
import type { RecordedEvent, SessionHeader } from "./session-recorder.js";

type TimedEvent = RecordedEvent & { t: number };

export function replaySession(lines: string[]): ActMessage[] {
  const entries = lines.filter((l) => l.trim() !== "").map((l) => JSON.parse(l));
  const header = entries[0] as SessionHeader | undefined;
  if (!header || header.kind !== "header") throw new Error("Recording does not start with a header line");

  const events = entries.slice(1) as TimedEvent[];
  const draws = events.filter((e) => e.kind === "draw").map((e) => (e as { r: number }).r);
  let nextDraw = 0;
  let exhausted: Error | null = null;
  const random = () => {
    if (nextDraw >= draws.length) {
      exhausted = new Error(`Replay needed random number ${nextDraw + 1} but only ${draws.length} were recorded`);
      throw exhausted;
    }
    return draws[nextDraw++];
  };

  let nowMs = header.startedAtMs;
  const runtime = new Runtime(header.scene, { random, now: () => nowMs });
  const acts: ActMessage[] = [];
  runtime.setActHandler((msg) => acts.push(msg));

  for (const event of events) {
    nowMs = header.startedAtMs + event.t;
    switch (event.kind) {
      case "quality":
        runtime.updateQuality(event.dancer, event.quality as QualityName, event.value);
        break;
      case "gesture":
        runtime.receiveGesture(event.dancer, event.gesture);
        break;
      case "translator_state":
        runtime.updateTranslatorState(event.update);
        break;
      case "arc":
        if (event.command === "hold") runtime.arcHold();
        else if (event.command === "skip") runtime.arcSkip();
        else runtime.arcReset();
        break;
      case "scene":
        runtime.loadScene(event.scene);
        break;
      case "scene_patch":
        runtime.updateScene(event.patch);
        break;
      case "tick":
        runtime.tick();
        break;
    }
    if (exhausted) throw exhausted;
  }
  return acts;
}
