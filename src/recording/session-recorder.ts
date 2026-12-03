import { createWriteStream, mkdirSync, openSync, type WriteStream } from "node:fs";
import { dirname } from "node:path";
import { log } from "../logging.js";
import type { SceneConfig, TranslatorState } from "../types.js";

export type RecordedEvent =
  | { kind: "quality"; dancer: string; quality: string; value: number }
  | { kind: "gesture"; dancer: string; gesture: string }
  | { kind: "translator_state"; update: Partial<TranslatorState> }
  | { kind: "arc"; command: "hold" | "skip" | "reset" }
  | { kind: "scene"; scene: SceneConfig }
  | { kind: "scene_patch"; patch: Partial<SceneConfig> }
  | { kind: "tick"; n: number }
  | { kind: "draw"; r: number }
  | { kind: "act"; address: string; args: (string | number)[] };

export interface SessionHeader {
  kind: "header";
  version: 1;
  startedAt: string;
  startedAtMs: number;
  fps: number;
  scene: SceneConfig;
}

export class SessionRecorder {
  private stream: WriteStream | null = null;
  private startedAtMs = 0;
  private lastMs = 0;
  private failed = false;

  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now
  ) {}

  start(scene: SceneConfig, fps: number) {
    mkdirSync(dirname(this.path), { recursive: true });
    const fd = openSync(this.path, "wx");
    this.startedAtMs = this.now();
    this.lastMs = this.startedAtMs;
    this.stream = createWriteStream(this.path, { fd });
    this.stream.on("error", (err) => this.fail(err));
    const header: SessionHeader = {
      kind: "header",
      version: 1,
      startedAt: new Date(this.startedAtMs).toISOString(),
      startedAtMs: this.startedAtMs,
      fps,
      scene,
    };
    this.write(header);
  }

  record(event: RecordedEvent) {
    if (event.kind !== "draw" && event.kind !== "act") this.lastMs = this.now();
    this.write({ t: this.lastMs - this.startedAtMs, ...event });
  }

  currentMs(): number {
    return this.lastMs;
  }

  close(): Promise<void> {
    const stream = this.stream;
    this.stream = null;
    if (!stream || stream.destroyed) return Promise.resolve();
    return new Promise((resolve) => {
      stream.once("error", () => resolve());
      stream.end(() => resolve());
    });
  }

  private write(entry: object) {
    if (this.failed || !this.stream) return;
    try {
      this.stream.write(JSON.stringify(entry) + "\n");
    } catch (err) {
      this.fail(err);
    }
  }

  private fail(err: unknown) {
    if (this.failed) return;
    this.failed = true;
    log("error", `Session recording stopped: ${err instanceof Error ? err.message : String(err)}`);
    this.stream?.destroy();
  }
}
