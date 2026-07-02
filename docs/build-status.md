# Build Status

**Phase 2 — COMPLETE.** All 16 build targets done (71 tests passing).

**Phase 3 (Integration) — COMPLETE.** End-to-end pipeline working: MediaPipe → adapter → runtime → translator → sound.

**Phase 4 (Console) — COMPLETE.** Performance Console + Scene Editor at :3300. Live dashboard, real-time scene editing, save to disk.

**Phase 5 (Crowd Mode) — INTEGRATION TESTED.** Relational qualities (synchrony, contrast, aggregate_energy) computed across dancer pairs. Virtual `_crowd` dancer auto-created when >1 dancer active. IMU adapter accepts phones/wristbands over WebSocket on :3400. Tested end-to-end with 2 phones via ngrok.

**Phase 6 (Scene Editor) — COMPLETE.** Full composition tool: add/remove readings, qualities, intents, and actions. Manifest-driven action picker. Two-section layout (Readings + Intents) mirrors data model. Reading name editing, revert-from-disk, dashboard dedup. 78 tests passing.

**Phase 7 (Hardening) — COMPLETE.** Smart launcher kills stale processes on all 7 ports before start. Runtime: SIGTERM handler, uncaughtException/unhandledRejection safety nets, port binding error messages, tick loop error boundary (log + skip frame). WebSocket heartbeat pings clients every 10s, terminates after 15s. Console: exponential backoff reconnect, stale-state indicator, client-side heartbeat, stale dancer styling. State broadcasts include `stale` flag per dancer.

**Phase 8 (Trajectory) — COMPLETE.** Windowed linear regression slope as optional reading gate. Tests (8 trajectory + 5 validator = 90 total), slope exposed in state broadcasts, console UI for trajectory config (window/above/below), live slope display in dashboard and editor with up/down/sideways arrows.

**Phase 9 (Scene Library) — COMPLETE.** Scene picker dropdown in console, Save As, switch between scenes. Every save stamps `version: 1` and embeds translator manifest as `_manifest` for portability. New WS commands: listScenes, saveSceneAs, switchScene. Crowd mode tested end-to-end with 4 phones via ngrok.

**Phase 10 (Console UX) — COMPLETE.** Composer-first layout: editor is the main view (no toggle), monitoring moved to fixed bottom signal strip. Per-dancer dots (green/amber/grey), inline-expandable quality bars and acts log. Save/Revert/Save As in header. Signal strip uses dirty-flag pattern for performance (rebuild HTML only on structure changes, in-place updates every frame).

**Confidence gating** — already implemented in adapter layer (`adapters/shared/quality-math.ts:cleanSkeleton()`). Holds last confident position when landmark `visibility < 0.5`. Quality computation also filters joints by visibility. Runtime receives only clean quality floats — no runtime-level gating needed.

**Next priorities:**
- First real rehearsal with dancer — iterate on scene design with sustained movement data
