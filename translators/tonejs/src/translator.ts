/**
 * ToneTranslator — bridge between Ralf act messages and Tone.js.
 *
 * This module contains the translator logic as a class for reference
 * and potential reuse. The primary delivery is index.html which embeds
 * everything inline for zero-build browser usage.
 *
 * The class mirrors exactly what the index.html does:
 * - Connects to the runtime WebSocket
 * - Parses act messages (trigger/ vs set/)
 * - Maps actions to Tone.js operations
 * - Reports state back every ~1 second
 * - Responds to ping with pong
 */

export interface TranslatorState {
  tempo: number;
  playing: boolean;
  scene: number;
}

export interface ScenePreset {
  name: string;
  description: string;
  layers: Record<string, boolean>;
  params: Record<string, number>;
}

export class ToneTranslator {
  private ws: WebSocket | null = null;
  private stateInterval: ReturnType<typeof setInterval> | null = null;
  private currentScene = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  // Override these to wire into your Tone.js audio graph
  onSet: (action: string, value: number, args: (string | number)[]) => void = () => {};
  onTrigger: (action: string, readingValue: number, args: (string | number)[]) => void = () => {};
  onStateRequest: () => TranslatorState = () => ({
    tempo: 120,
    playing: false,
    scene: this.currentScene,
  });

  connect(wsUrl: string): void {
    if (this.ws && this.ws.readyState <= 1) this.ws.close();

    this.ws = new WebSocket(wsUrl);

    this.ws.onopen = () => {
      if (this.stateInterval) clearInterval(this.stateInterval);
      this.stateInterval = setInterval(() => this.sendState(), 1000);
    };

    this.ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data));
        if (msg.type === "act" && msg.address) {
          this.handleAct(msg.address, msg.args || []);
        } else if (msg.type === "ping") {
          this.handlePing();
        }
      } catch {
        // ignore malformed
      }
    };

    this.ws.onclose = () => {
      if (this.stateInterval) clearInterval(this.stateInterval);
      this.reconnectTimer = setTimeout(() => this.connect(wsUrl), 2000);
    };
  }

  handleAct(address: string, args: (string | number)[]): void {
    const parts = address.replace("/ralf/act/", "").split("/");
    if (parts.length < 2) return;

    const msgType = parts[0];
    const action = parts.slice(1).join("/");
    const readingValue = typeof args[0] === "number" ? args[0] : 0;
    const extraArgs = args.slice(1);

    if (msgType === "set") {
      this.onSet(action, readingValue, extraArgs);
    } else if (msgType === "trigger") {
      this.onTrigger(action, readingValue, extraArgs);
    }
  }

  sendState(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const state = this.onStateRequest();
    this.ws.send(JSON.stringify({ type: "state", ...state }));
  }

  handlePing(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ type: "pong", name: "tonejs" }));
  }

  disconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.stateInterval) clearInterval(this.stateInterval);
    if (this.ws) this.ws.close();
  }
}
