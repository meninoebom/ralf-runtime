import type { ActHandler, Runtime } from "../engine/runtime.js";
import type { SessionRecorder } from "./session-recorder.js";

export function recordingRandom(recorder: SessionRecorder): () => number {
  return () => {
    const r = Math.random();
    recorder.record({ kind: "draw", r });
    return r;
  };
}

export function attachRecorder(runtime: Runtime, recorder: SessionRecorder, onAct: ActHandler) {
  runtime.setTickHandler((n) => recorder.record({ kind: "tick", n }));
  runtime.setActHandler((msg) => {
    recorder.record({ kind: "act", address: msg.address, args: msg.args });
    onAct(msg);
  });
}
