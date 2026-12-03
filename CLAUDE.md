# Ralf Runtime Server

The "brain" of Ralf — a TypeScript server that runs the movement primitives at 30fps, processing dancer movement into sound responses. Nine primitive modules exist today; `accumulate.ts` and `gate.ts` are built and tested but not yet wired into the tick loop, and `delay`/`map`/`latch` are designed but unbuilt (post-Burn).

See `../docs/architecture-v2-proposal.md` for the full system architecture and vocabulary.

## Architecture

```
src/
├── types.ts              # All shared types (SceneConfig, ReadingValue, ActMessage, etc.)
├── index.ts              # Entry point — wires OSC, WebSocket, and Runtime together
├── logging.ts            # Tuning-legible log lines
├── engine/
│   ├── runtime.ts        # The tick loop: evaluates readings, resolves intents with edge detection
│   ├── arc.ts            # ArcEngine: phase progression (timed/conditional exits, engagement, hold/loop)
│   └── relational.ts     # Cross-dancer qualities: synchrony, contrast, aggregate_energy
├── primitives/
│   ├── adaptive-range.ts # Self-calibrating 0-1 normalizer (ported from States of Being)
│   ├── sense.ts          # Wraps AdaptiveRange per quality per dancer
│   ├── smooth.ts         # One-euro filter: low latency during fast movement, strong smoothing during stillness
│   ├── recognize.ts      # Gesture cooldown/deduplication (per-dancer instances)
│   ├── accumulate.ts     # Windowed rate, total count, or duration tracking (NOT yet wired into the tick loop)
│   ├── combine.ts        # Weighted quality mix + gate → ReadingValue (does its own inline gating)
│   ├── draw.ts           # Weighted random selection from intent pool (deterministic in learning mode)
│   ├── gate.ts           # Standalone AND/OR condition evaluator (NOT yet wired; combine.ts gates inline)
│   ├── act.ts            # Converts IntentOption → /ralf/act/trigger/* or /ralf/act/set/* OSC message
│   └── index.ts          # Barrel export (delay/map/latch are designed but unbuilt, post-Burn)
├── transport/
│   ├── osc-server.ts     # UDP OSC input/output with hand-rolled parser
│   └── ws-server.ts      # WebSocket for Performance Console (state broadcast + commands)
├── scenes/
│   ├── loader.ts         # Load/save/list JSON scene configs from scenes/ directory
│   ├── scene-schema.ts   # zod structural schema (unknown -> SceneConfig, strict keys)
│   └── validator.ts      # Semantic validation + assertSceneValid, the single load gate
├── recording/            # Session recorder and replay (JSON Lines)
console/
└── index.html            # Performance Console — live dashboard + scene editor (served on :3300)
translators/
└── tonejs/               # Reference translator: consumes /ralf/act/* over WS (:3200), plays via Tone.js
```

`src/recording/` records a live session (inputs, tick boundaries, random draws, acts, scene changes) to a JSON Lines file when `RALF_RECORD_FILE` is set, and `replaySession` feeds it back through a fresh `Runtime` to reproduce the same acts. Recordings are gitignored under `recordings/`.

Translators are separate processes speaking the act-message protocol; any runtime that implements the protocol can be a translator (sound-engine and max4live are richer examples). The tonejs reference implementation lives here (folded in from the retired ralf-translators repo, July 2026) so the protocol always ships with a working consumer.

## Key Design Decisions

### Edge-detected AND continuous intent firing
Intents support two modes:
- **Edge** (default): fires on rising edge only — when a reading transitions from inactive to active. Prevents flooding the audio engine with 30 messages/second. Also supports **on_exit** intents (falling edge).
- **Continuous**: fires every tick while active, passing the reading value. For sustained parameter shaping (filter sweeps, volume rides).

Edge state is tracked per `dancerId:readingId:intentName` triple.

### Reading value pass-through
The reading's continuous 0-1 value is passed as the first arg in every ActMessage.
This means `/ralf/act/set/filter_cutoff 0.73 ...` — the dancer's body shapes the parameter,
not just triggers a preset.

### Trigger vs Set act messages
Act messages are prefixed to tell translators how to apply them:
- `/ralf/act/trigger/*` — execute immediately (fire scene, unmute track)
- `/ralf/act/set/*` — interpolate/slew to value (filter cutoff, send level)

### Two intent mapping patterns
Readings map to intents in two ways (can be mixed in the same reading):
- **Direct**: `"add_energy"` — fires on rising edge whenever the reading is active
- **Threshold**: `{ "intent": "strip_energy", "below": 0.3 }` — fires when reading value is in range

### Per-dancer isolation
Each dancer gets their own `Sense` (AdaptiveRange), `Smooth` (one-euro filter), and `Recognize` (cooldown) instances. Two dancers performing the same gesture don't share state.

### Smoothing pipeline
The signal path is: raw quality -> Sense (AdaptiveRange) -> Smooth (one-euro filter) -> readings/gates/thresholds. Without smoothing, thresholds chatter and audio parameters zipper. This is non-negotiable with real sensor data.

The pipeline (smoothing, 90-frame warm-up, 0.05 min-range floor) applies to every scene by default, whether or not it has a `settings` block. Opting out is explicit: `settings.smoothing: false`, `settings.warmup_frames: 0`, `settings.min_range: 0` (tests and debugging only). It used to be presence-gated on `settings`, which silently ran settings-less scenes raw — see `test/default-signal-pipeline.test.ts` for the regression guards.

### Gate hysteresis (Schmitt trigger)
Gates use two thresholds: enter active at `threshold + band`, exit at `threshold - band`. Default band: 0.05. Without this, qualities hovering near a threshold produce rapid active/inactive toggling.

### Staleness decay
If no quality update arrives for a dancer for 90 frames (3 seconds), decay values toward 0 at 0.02/frame. Prevents disconnected dancers from leaving system stuck.

### Trajectory
Optional gate on readings that filters by direction of change. Computed as windowed linear regression slope over the reading's recent values. Config: `trajectory: { window: 10, above: 0.1 }` means "only activate when value is building (slope > 0.1)". `below: -0.1` detects releasing. Slope is exposed in state broadcasts (`reading.slope`) and shown in the console dashboard with ↑/↓/→ arrows.

### Relational qualities (crowd mode)
When >1 non-virtual dancer is active, the runtime auto-creates a `_crowd` virtual dancer with these relational qualities:
- **cohesion** (−1..1): mean-field velocity correlation, leave-one-out. Negative = deliberate anti-phase (counterpoint), not the absence of relationship. (The old `synchrony` alias has been removed; scenes use `cohesion`.)
- **dissent** (0..1): fraction of dancers whose correlation with the field is below −0.3. Anti-domination signal — how many bodies are pushing back.
- **unison** (0..1): how tightly all dancers cluster in 13-D quality space. 1 = identical, 0 = maximally dispersed.
- **fragmentation** (0..1): largest gap in sorted velocity projections. Detects the group splitting into sub-groups.
- **energy_spread** (0..1): stddev of velocity. Distinguishes "all medium" from "half still, half wild" at the same `field_intensity`.
- **field_intensity** (0..1): mean velocity (room loudness). Validator-restricted — may not gate a reward action alone (monotonic; a dominator can raise it).
- **convergence** (0..1, 0.5=steady): slope of `|cohesion|` over time. Above 0.5 = group coming into relation; below 0.5 = separating. Reuses `linearRegressionSlope` from `relational.ts`.
- **contrast** (0..1): mean pairwise L2 distance, O(n²). Kept for backwards compat; `1 − unison` is the O(n) equivalent.
- **aggregate_energy** (0..1): `min` velocity across dancers (shared floor — one dancer cannot raise it alone).

Scene readings can target `_crowd` like any dancer. The `_crowd` dancer is deleted when ≤1 real dancer remains. Relational computation happens after staleness decay but before readings evaluation.

### Scene load gate
Every path that loads a scene (startup and each WS scene-swap handler) goes through `assertSceneValid`, which throws `SceneValidationError` on any error-severity finding. A rejected scene leaves the running scene untouched and the WS handler reports `{type:"error"}`, never `sceneLoaded`. New validation checks plug into that gate; do not enforce a verdict at call sites. The zod schema stays faithful to `types.ts`: migrate stale scene data, delete dead fields, never widen the schema to accept them.

### Learning mode
Intent pools support `"deterministic": true` — highest weight always wins. For rehearsal. Switch to stochastic for performance.

### Arc (temporal composition)
An optional `arc` block turns a timeless scene into one with a journey: an ordered list of **phases** that gate which readings fire and broadcast phase changes to the translator. A scene has at most one arc. Scenes without an `arc` behave exactly as before. Concept lineage and the dance-tested behaviors this ports from Song Space: `../docs/research/song-space-learnings.md`. Reference example: `scenes/arc-demo.json`.

**`arc` (on SceneConfig, optional)**
- `phases`: `PhaseConfig[]` — ordered, at least one. Required.
- `engagement`: `{ reading: string; window?: number }` — the reading whose rolling average modulates phase durations. `window` is in **seconds** (default `10`). Required.
- `on_complete`: `"hold" | "loop"` — at the final phase, `"hold"` pins it and sets `complete=true`; `"loop"` restarts at phase 0 with a cleared engagement buffer. Default `"hold"`.

**`PhaseConfig`**
- `id`: string — unique within the arc. Required.
- `duration`: `[min, max]` seconds — effective duration = `min + (max − min) × engagement` (engagement 0 → min, 1 → max). Absent = no timed exit. Optional.
- `exit_when`: `{ reading, above?, below?, sustain }` — advances early when the reading stays in-band (all present `above`/`below` bounds hold) for `sustain` seconds. The sustain timer decays at 2× when the condition drops. At least one of `above`/`below` is required; `sustain` must be > 0. Optional.
- `hint`: string — console display / author note. Optional.
- An **AWAIT** phase is just `exit_when` with no `duration`: it holds indefinitely until its condition fires (e.g. the piece begins only when the dancer moves).

**`ReadingConfig.phases`** (extension)
- `phases`: `string[]` — arc phase ids this reading is live in. Absent = live in all phases (backward compatible). A reading fires intents only while its phase is live.

**Values-always-computed rule.** Every reading's VALUE is computed every tick regardless of phase — this keeps AdaptiveRange calibration and smoothing warm, so a reading never re-enters its warm-up on phase entry. Phase gating applies only at the intent-firing stage. When a phase change deactivates a reading, it is treated as a falling edge: its `on_exit` intents fire once and edge state resets. Engagement and `exit_when` readings work as arc inputs even when not live in the current phase.

**Phase broadcast.** On every phase change the runtime emits `/ralf/act/trigger/set_phase` with args `[phaseId, phaseIndex]`, and includes `ArcState` (`phaseId`, `phaseIndex`, `totalPhases`, `progress`, `engagement`, `held`, `complete`, `elapsed`, `effectiveDuration`) in the WS state broadcast (omitted for arc-less scenes). The tonejs reference translator logs `set_phase` and shows the current phase.

**Two-pass tick.** `computeReadingValue` (pass 1, all values) runs, then `updateArc`, then `applyReadingIntents` (pass 2). Pass 1 must read nothing pass 2 writes; that is what keeps arc-less output identical. Fold any new reason a reading can be "off" into `effectiveActive` so it reuses the edge machinery. `set_phase` args are `[phaseId, phaseIndex]`, not `[readingValue, ...]`: translators must intercept it before generic trigger dispatch.

**Console commands** (over the WS channel, server-authoritative): `arc/hold` toggles HOLD (pins the phase, suppressing both timed and conditional exits), `arc/skip` advances immediately (reason `manual`), `arc/reset` returns to phase 0 (and re-broadcasts `set_phase`). All are safe no-ops on an arc-less scene.

## Development Workflow

Use judgment to plan appropriately for the task:
- Simple changes: just implement directly.
- Larger changes: think through the approach before coding.
- Always create a feature branch, commit with descriptive messages, and create a PR.

## Code Quality

- Write tests first when possible. Prefer test-driven development.
- Run quality checks before committing: `bun run typecheck && bun test`
- Keep commits focused — one logical change per commit.
- Tests use `runtime.tick()` for deterministic frame evaluation — never `setTimeout`.
- Timer assertions must tolerate one frame (summing dt=0.1 ten times is below 1.0 in float): use `toBeCloseTo(x, 0)` or a frame range, never an exact boundary.

## Commands

```bash
bun run dev        # Start with hot-reload
bun run start      # Start without watch
bun run typecheck  # tsc --noEmit
bun test           # Run tests (vitest)
```

## Performance Console

Live dashboard + scene editor served on `:3300`. See `docs/performance-console.md` for layout details, WebSocket commands, and signal strip architecture.

## OSC Protocol

Input (what the runtime listens for):
- `/ralf/quality/<dancerId>/<quality>` `<float>` — raw quality value (auto-calibrated then smoothed)
- `/ralf/gesture/<dancerId>` `<string>` — gesture event (cooldown-gated by Recognize)

Output (what the runtime sends):
- `/ralf/act/trigger/<action>` `<readingValue> [args...]` — discrete act (execute immediately)
- `/ralf/act/set/<action>` `<readingValue> [args...]` — continuous act (translator interpolates)

State input (from translators):
- `/ralf/state/tempo` `<float>` — current BPM
- `/ralf/state/playing` `<int>` — transport state (0/1)
- `/ralf/state/scene` `<int>` — current scene index

Health:
- `/ralf/ping` `<string>` — responds with `/ralf/pong`

Valid quality names: `velocity`, `acceleration`, `jerkiness`, `energy`, `spatial_extent`, `contraction`, `symmetry`, `coherence`, `verticality`, `heading`, `stillness`, `periodicity`, `groundedness`.
Unknown quality names are silently ignored.

## Build Status

<!-- NEEDS REVIEW: this section is a status page (phase history lives in docs/build-status.md, which stops at Phase 10 and cites 90 tests; the suite is now 231). Delete both if "next: first rehearsal" is no longer the plan. -->
Phase history: `docs/build-status.md`. **Next:** first real rehearsal with dancer.

## After Completing Work

Before wrapping up a non-trivial PR, self-assess:
- What was the hardest decision or trickiest problem?
- Did anything surprise you or require a workaround?
- Would a future session benefit from knowing this?
If yes, update this file with the pattern or gotcha.
