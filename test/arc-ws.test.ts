import { describe, it, expect, afterEach } from "vitest";
import { WebSocket } from "ws";
import { Runtime } from "../src/engine/runtime.js";
import { WsServer } from "../src/transport/ws-server.js";
import type { SceneConfig, ActMessage } from "../src/types.js";

// A three-phase arc with long fixed durations so nothing auto-advances during a
// test (we drive phase changes only via commands).
function arcScene(): SceneConfig {
  return {
    name: "arc-ws-test",
    dancers: [{ id: "d1" }],
    readings: [{ id: "eng", mix: { velocity: 1.0 } }],
    intents: {},
    translator: { type: "osc", port: 12000 },
    settings: { warmup_frames: 0, min_range: 0, smoothing: false },
    arc: {
      engagement: { reading: "eng", window: 5 },
      on_complete: "hold",
      phases: [
        { id: "intro", duration: [1000, 1000] },
        { id: "build", duration: [1000, 1000] },
        { id: "peak", duration: [1000, 1000] },
      ],
    },
  };
}

function arclessScene(): SceneConfig {
  return {
    name: "plain",
    dancers: [{ id: "d1" }],
    readings: [{ id: "eng", mix: { velocity: 1.0 } }],
    intents: {},
    translator: { type: "osc", port: 12000 },
    settings: { warmup_frames: 0, min_range: 0, smoothing: false },
  };
}

// ─── Runtime-level arc controls (no sockets) ─────────────────────────────────
describe("Runtime arc controls", () => {
  it("arcHold toggles held", () => {
    const rt = new Runtime(arcScene());
    rt.setActHandler(() => {});
    expect(rt.getState().arcState!.held).toBe(false);
    rt.arcHold();
    expect(rt.getState().arcState!.held).toBe(true);
    rt.arcHold();
    expect(rt.getState().arcState!.held).toBe(false);
  });

  it("arcSkip advances a phase and emits set_phase (reason manual)", () => {
    const rt = new Runtime(arcScene());
    const acts: ActMessage[] = [];
    rt.setActHandler((m) => acts.push(m));
    rt.arcSkip();
    expect(rt.getState().arcState!.phaseIndex).toBe(1);
    expect(rt.getState().arcState!.phaseId).toBe("build");
    const sp = acts.filter((a) => a.address === "/ralf/act/trigger/set_phase");
    expect(sp.length).toBe(1);
    expect(sp[0].args).toEqual(["build", 1]);
  });

  it("arcReset returns to phase 0 and emits set_phase so translators re-sync", () => {
    const rt = new Runtime(arcScene());
    const acts: ActMessage[] = [];
    rt.setActHandler((m) => acts.push(m));
    rt.arcSkip();
    rt.arcSkip();
    expect(rt.getState().arcState!.phaseIndex).toBe(2);
    acts.length = 0; // ignore the skip set_phase acts
    rt.arcReset();
    expect(rt.getState().arcState!.phaseIndex).toBe(0);
    expect(rt.getState().arcState!.held).toBe(false);
    // reset broadcasts phase 0 to translators (not just the runtime/console)
    const sp = acts.filter((a) => a.address === "/ralf/act/trigger/set_phase");
    expect(sp.length).toBe(1);
    expect(sp[0].args).toEqual(["intro", 0]);
  });

  it("hasArc reflects whether the scene has an arc", () => {
    expect(new Runtime(arcScene()).hasArc()).toBe(true);
    expect(new Runtime(arclessScene()).hasArc()).toBe(false);
  });

  it("arc controls are safe no-ops on an arc-less scene", () => {
    const rt = new Runtime(arclessScene());
    rt.setActHandler(() => {});
    expect(() => {
      rt.arcHold();
      rt.arcSkip();
      rt.arcReset();
    }).not.toThrow();
    expect(rt.getState().arcState).toBeUndefined();
  });
});

// ─── WebSocket transport surface (real sockets) ──────────────────────────────
let nextPort = 18820;
let openServer: WsServer | null = null;
let openClient: WebSocket | null = null;

afterEach(() => {
  openClient?.close();
  openClient = null;
  openServer?.stop();
  openServer = null;
});

/** Wire a WsServer to a Runtime the way index.ts does, and start it. */
function serveArc(runtime: Runtime): number {
  const port = nextPort++;
  const ws = new WsServer(port);
  ws.setGetStateHandler(() => runtime.getState());
  ws.setArcCommandHandler((command) => {
    if (!runtime.hasArc()) return;
    if (command === "hold") runtime.arcHold();
    else if (command === "skip") runtime.arcSkip();
    else if (command === "reset") runtime.arcReset();
  });
  runtime.setActHandler(() => {});
  ws.start();
  openServer = ws;
  return port;
}

function connect(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const c = new WebSocket(`ws://127.0.0.1:${port}`);
    c.once("open", () => resolve(c));
    c.once("error", reject);
  });
}

/** Resolve with the next "state" message, ignoring any others. */
function nextState(c: WebSocket): Promise<any> {
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => {
      c.off("message", onMsg);
      reject(new Error("timeout waiting for state broadcast"));
    }, 2000);
    const onMsg = (data: Buffer) => {
      const m = JSON.parse(data.toString());
      if (m.type === "state") {
        clearTimeout(to);
        c.off("message", onMsg);
        resolve(m);
      }
    };
    c.on("message", onMsg);
  });
}

const send = (c: WebSocket, obj: unknown) => c.send(JSON.stringify(obj));

describe("WsServer arc transport", () => {
  it("includes ArcState in the state broadcast for an arc scene", async () => {
    const rt = new Runtime(arcScene());
    const port = serveArc(rt);
    const c = (openClient = await connect(port));

    send(c, { type: "getState" });
    const state = await nextState(c);

    expect(state.arcState).toBeDefined();
    expect(state.arcState.phaseId).toBe("intro");
    expect(state.arcState.phaseIndex).toBe(0);
    expect(state.arcState.totalPhases).toBe(3);
    expect(state.arcState.held).toBe(false);
    expect(state.arcState.complete).toBe(false);
    expect(typeof state.arcState.progress).toBe("number");
    expect(typeof state.arcState.engagement).toBe("number");
  });

  it("arc/hold toggles held in the resulting broadcast", async () => {
    const rt = new Runtime(arcScene());
    const port = serveArc(rt);
    const c = (openClient = await connect(port));

    send(c, { type: "arc/hold" });
    expect((await nextState(c)).arcState.held).toBe(true);

    send(c, { type: "arc/hold" });
    expect((await nextState(c)).arcState.held).toBe(false);
  });

  it("arc/skip advances the phase; arc/reset returns to 0", async () => {
    const rt = new Runtime(arcScene());
    const port = serveArc(rt);
    const c = (openClient = await connect(port));

    send(c, { type: "arc/skip" });
    expect((await nextState(c)).arcState.phaseIndex).toBe(1);

    send(c, { type: "arc/reset" });
    const reset = await nextState(c);
    expect(reset.arcState.phaseIndex).toBe(0);
    expect(reset.arcState.phaseId).toBe("intro");
  });

  it("arc commands on an arc-less scene are safe no-ops (state has no arcState)", async () => {
    const rt = new Runtime(arclessScene());
    const port = serveArc(rt);
    const c = (openClient = await connect(port));

    send(c, { type: "arc/hold" });
    const state = await nextState(c);
    expect(state.type).toBe("state");
    expect(state.arcState).toBeUndefined();
  });
});
