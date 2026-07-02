# Performance Console

The console is a single HTML file (`console/index.html`) served by the runtime on `:3300` (`RALF_CONSOLE_PORT`).

## Layout

Composer-first design. The scene editor (Readings + Intents) is the main view — always visible, no toggle. Monitoring lives in a fixed bottom signal strip with per-dancer dots (green=active, amber=stale, grey=no data) and an acts rate counter. Click any dancer dot to expand quality bars inline upward. Click acts to expand the scrolling log. Save/Revert/Save As buttons in the header bar. WS URL hidden behind gear icon.

## Signal Strip Performance

Strip HTML only rebuilds when dancers join/leave or expand state changes. Value updates (dot colors, bar widths, act rate) happen in-place via querySelector/textContent to preserve scroll position and interaction state in expanded panels.

## Resilience

Auto-reconnect with exponential backoff (1s->2s->4s->8s->15s max). Amber "stale" badge when no state update for 3s. Client-side heartbeat pings every 10s, force-closes after 15s no response.

## Scene Editor

Two sections mirroring the data model:
- **Readings section**: Left-to-right card layout per reading. Left column (Qualities): mix weight sliders, gate thresholds, live values. Right column (Intents): wired intent names as clickable links (scroll to intent section), one-shot/continuous mode toggle, per-wire thresholds. Add/remove readings, add/remove qualities.
- **Intents section**: Each intent card shows action pool with manifest-driven action picker, weight sliders (shown as percentages), args from manifest schema, deterministic toggle. Back-reference badges show which readings use each intent.

Changes send `updateScene` patch via WS — applied immediately without resetting calibration. Save persists to disk. Revert reloads from disk (not in-memory snapshot).

## Translator Manifest

`translators/<type>/manifest.json` declares supported actions with type, description, and args schema. Served via `getManifest` WS command. Populates action picker dropdowns in the editor.

## WebSocket Commands (console -> runtime)

- `getState` — request current state snapshot
- `getScene` — request full scene config (populates editor)
- `getManifest` — request translator action manifest
- `updateScene { patch }` — hot-reload scene properties
- `saveScene` — write current scene to disk (stamps version, embeds manifest)
- `saveSceneAs { name }` — clone current scene under a new name
- `switchScene { name }` — load a different scene from disk by name
- `listScenes` — list available scene files (returns `sceneList` with names)
- `reloadScene` — reload scene from disk and broadcast to all clients

## Key Gotcha

`scene.intents[name]` can be `IntentOption[]` or `IntentPoolConfig {pool, deterministic?}`. The console normalizes to `IntentPoolConfig` on load.
