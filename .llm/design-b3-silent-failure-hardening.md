# B3 — Silent-Failure / Scene-Validation Hardening (Design Study)

Status: design study only. No committed code changed.
Scope: how RALF scenes (JSON config) are parsed, resolved, and executed, and where a malformed config produces wrong behavior with no error.

## TL;DR (answer first)

1. **The single highest-leverage fact:** RALF already has a scene validator (`src/scenes/validator.ts`) and it already calls it at startup (`src/index.ts:51`). But the result is **logged and then thrown away** — `errors.length` never blocks the run, and `severity` is never read. So today a scene with a fatal typo loads, the runtime starts, the console looks healthy, and the performance is silently wrong. The cheapest, biggest win is not "write a validator." It is **make the existing validator loud and load-blocking, and close three or four real gaps in it.**

2. **The recommended mechanism is one deep module with a small interface** — keep `validateScene(scene, manifest?) -> ValidationError[]` as the single semantic-checks function, add a thin structural/type gate in front of it (a real schema lib, `zod`, parsing `unknown -> SceneConfig`), and have the *loader* refuse to hand back a scene that has any `severity: "error"`. Callers see one function and one decision: the scene loads clean, or it fails loudly with a list of paths and messages.

3. **The desk-vs-live boundary is sharp and good news:** the large majority of the failure catalog is *structural and referential* (typos, missing prefixes, shape mismatches, dangling references, ID mismatches across files). All of those are verifiable at the desk, at load time, from the JSON alone (plus the translator manifest, which is already loaded). Only a small tail (does the sensor actually emit this quality, does the dancer ID match what the live adapter sends, does the threshold feel right) genuinely needs the live pipeline.

---

## Part 1 — Exhaustive enumeration of silent-failure modes

I went past the seed list in `docs/solutions/integration-lessons.md`. For each: **what the author writes**, **what the runtime silently does**, **why no error**, **how (if at all) it is noticed live**. Grouped by category. Tag `[SEED]` = already in the catalog; `[NEW]` = found by reading the code.

### A. Typos in names (string keys that are looked up, never declared)

The structural pattern behind this whole category: the runtime looks qualities/intents/actions up in maps and **falls back to a default or a no-op on a miss**, instead of treating "this key doesn't exist" as an error.

- **A1 `velocty` (quality typo in `mix`)** `[SEED]`. Author writes `"mix": { "velocty": 0.6 }`. `combine()` does `qualities[quality] ?? 0` (`combine.ts:57`), so the misspelled quality contributes 0 to the weighted sum. The reading value is silently wrong (often always-low). No error: object access on a missing key is `undefined`, coalesced to 0. Noticed live only as "this reading never seems to fire" — easily mistaken for a threshold or sensor problem.
  - *Validator status:* **caught today** for `mix` and `gate` (checked against `VALID_QUALITIES`). Good. This is the model the rest of the categories should follow.

- **A2 quality typo in `gate`** `[SEED-ish]`. Same as A1 but in `gate`. `combine.ts:20` does `qualities[quality] ?? 0`, so a misspelled gate quality is read as 0 every frame: a `{ above: 0.2 }` gate on a typo'd quality never opens; a `{ below: 0.5 }` gate is permanently open. Effect is a reading stuck off or stuck on. **Caught today.**

- **A3 typo in an intent name referenced by a reading** `[NEW]`. `"intents": ["add_energ"]`. At fire time `resolveIntents` -> `fireIntent` does `this.scene.intents[intentName]` and `if (!intentEntry) return` (`runtime.ts:396-397`): a dangling intent name is a silent no-op. **Caught today** by `validateScene` (`validator.ts:101`, checks reading `intents` and `on_exit` against the defined intent set) — *as long as the validator's result is actually enforced*, which it currently isn't (see Part 2).

- **A4 typo in an action name** `[NEW]`. `"action": "trigger/unmtue_track"`. `act()` blindly builds `/ralf/act/trigger/unmtue_track` (`act.ts:26`) and sends it. The runtime is happy; the translator downstream has no handler for that address and drops it. No error anywhere in the runtime. **Caught today only if a translator manifest is present** (`validator.ts:140`). With no manifest loaded (`index.ts:45` swallows a missing manifest and continues), every action name is accepted. This is a real gap: the most common live setup may have no manifest.

- **A5 typo in a settings key** `[NEW]`. `"hystersis_band": 0.1`. `SceneSettings` is read with `settings?.hysteresis_band ?? 0.05` (`runtime.ts:140`), so the misspelled key is ignored and the default silently used. No error: unknown object keys are legal JSON and legal (non-strict) TS. Noticed live as "my tuning change did nothing." **Not caught today.**

- **A6 typo in an `args` key the action expects** `[NEW]`. `"args": { "trak": "perc" }` when the action wants `track`. `act()` pushes *all* arg *values* positionally (`act.ts:21`), ignoring the key names entirely, so the value still goes out but the intent of "this is the track arg" is lost; if the action needed a specific key, it's now missing. **Partially caught today** *only with a manifest* and *only* for `required` args (`validator.ts:149`) — a misnamed optional arg is invisible.

### B. Missing / wrong prefixes

- **B1 missing `trigger/` or `set/` prefix on an action** `[SEED]`. `"action": "unmute_track"`. `act()` produces `/ralf/act/unmute_track`; the translator parses only `trigger/`/`set/` and drops the rest. Runtime sends it fine. **Caught today only with a manifest** (the bare name won't be in the manifest's action map, `validator.ts:140`). With no manifest: silent. The prefix rule is a *hard, translator-wide invariant* and deserves a check that does **not** depend on a manifest being present (see Part 2, semantic check S1).

- **B2 wrong prefix for the action's nature** `[NEW]`. `set/fire_next_scene` (a discrete trigger marked as a continuous `set`), or `trigger/filter_cutoff`. The runtime's only prefix-dependent behavior is the **deadband on `set/` actions** (`runtime.ts:417`): a discrete action mislabeled `set/` gets value-deduplicated and may be suppressed; a continuous action mislabeled `trigger/` floods. The manifest knows each action's `type` (`ManifestAction.type`), so this is checkable *with* a manifest but **not checked today** — the validator checks the name exists, not that the prefix matches the manifest type.

### C. Type / shape mismatches (the JSON is the wrong shape)

These are the nastiest because JSON.parse accepts them and TS's compile-time types don't run at load time.

- **C1 `gate` written as an array instead of a record** `[SEED]`. `"gate": [{ "quality": "velocity", "above": 0.2 }]`. `combine()` iterates `Object.entries(config.gate)` (`combine.ts:19`); for an array, entries are `["0", {quality, above}]`, so the gate key becomes `"0"`, `qualities["0"] ?? 0` is 0, and the condition `above: undefined` (the object has no `above` at top level... actually it does, but keyed wrong) — net effect: the gate evaluates against quality "0" which is always 0, so an `above` gate never opens. Silently wrong. No error: arrays *are* objects, `Object.entries` doesn't throw. **Not caught today** (the validator reads `Object.keys(reading.gate)` and would flag `"quality"`/`"above"` as unknown quality names only by accident — actually it would flag `"0"`/`"1"` as unknown qualities, so partial accidental coverage). A real schema check makes this explicit.

- **C2 `mix` weight as a string** `[NEW]`. `"mix": { "velocity": "0.6" }`. `combine.ts:57` does `value += (q ?? 0) * weight` with `weight = "0.6"`; `number * "0.6"` coerces to `number` in JS, so it *happens* to work here, but `totalWeight += "0.6"` makes `totalWeight` the string `"00.6"` on first iteration -> subsequent `+` concatenate -> `value /= totalWeight` divides by a NaN-ish coercion. Result: value can become `NaN`, which then fails every threshold comparison silently (`NaN < x` is always false). A reading goes permanently dead. **Not caught today.**

- **C3 `intents` (top-level) entry that is neither array nor `{pool}`** `[NEW]`. e.g. `"add_energy": { "actions": [...] }` (wrong key) or a bare object. `fireIntent` checks `Array.isArray` else assumes `.pool` (`runtime.ts:402-406`); `intentEntry.pool` is `undefined`, `pool.length` throws — caught by the `tick()` try/catch (`runtime.ts:265`) which logs once and **returns for that frame**, so the runtime limps, dropping that whole tick's evaluation silently except for one console line. **Not caught today** by the validator (`getPool` returns null and the loop `continue`s, `validator.ts:133` — so a malformed pool is *skipped*, not flagged). Notable: the validator silently ignores exactly the shape it should be loudest about.

- **C4 reading-intent threshold written as `{ "intent": "x", "range": [0.3, 0.7] }`** `[NEW]`. The runtime only understands `above`/`below` (`runtime.ts:371-374`). An unrecognized `range` key is ignored; with neither `above` nor `below`, `inRange` stays `true`, so the intent fires unconditionally. The author thinks they scoped it to a band; it fires everywhere. **Not caught today.**

- **C5 `weight` missing on an `IntentOption`** `[NEW]`. `{ "action": "trigger/boom" }` with no weight. `draw()` sums `Math.max(0, opt.weight)` = `Math.max(0, undefined)` = `NaN`; `totalWeight` becomes `NaN`; `NaN === 0` is false so it proceeds; `r = Math.random()*NaN = NaN`; `r -= weight` stays `NaN`; `NaN <= 0` is false, so the loop falls through to `return options[last]` (`draw.ts:40`). Effect: the *last* option always wins, weights ignored. Subtle and very hard to notice live. **Not caught today.**

- **C6 `settings` value of wrong type** `[NEW]`. `"staleness_frames": "90"`. Used in `this._tick - lastUpdate > stalenessFrames` (`runtime.ts:148`): number-vs-string comparison coerces, often works, but `"staleness_frames": "ninety"` -> NaN -> `> NaN` always false -> staleness decay never runs -> disconnected dancers stick forever. **Not caught today.**

- **C7 `dancers` entry missing `id`** `[NEW]`. `initDancers` sets `this.dancers.set(d.id, ...)` with `d.id = undefined` (`runtime.ts:517`); the dancer is keyed under `undefined`, will never match any incoming OSC `dancerId`, contributes nothing. **Not caught today** (validator checks duplicate IDs but not presence).

### D. ID mismatches across files / processes

These are the cross-file ones: the scene is internally fine, but a string in it must match a string set *elsewhere* (the adapter, the env, the translator).

- **D1 scene `dancer1` vs adapter `imu_1`** `[SEED]`. `updateQuality` early-returns if `this.dancers.get(dancerId)` misses (`runtime.ts:98`). Every quality frame is dropped. Console shows nothing arriving. **Not desk-checkable** — the truth lives in the running adapter / `RALF_DANCER_ID`. This is the canonical *live-only* failure. The desk can at most surface "scene expects dancer IDs: [dancer1]" so the operator can compare.

- **D2 reading targets `_crowd` but the scene has one dancer** `[NEW]`. A `scope: "crowd"` reading only evaluates when `activeDancers.length > 1` (`runtime.ts:170`); with one dancer the `_crowd` dancer is never created and the reading never runs. Author writing a crowd scene and testing solo sees nothing fire, with no error. **Desk-checkable as a warning** ("scene has crowd-scoped readings but the relational pass needs ≥2 dancers").

- **D3 reading uses a crowd-only quality without `scope: "crowd"`** `[NEW]`. `mix: { cohesion: 1 }` on a default `per_dancer` reading. Real dancers never have `cohesion` populated (only `_crowd` does, `runtime.ts:188`), so it reads 0 forever. The quality name is *valid* (passes A1), so the current validator is happy. **Not caught today**; a good semantic warning (per-dancer reading mixing a relational quality).

- **D4 translator `type` doesn't match a directory** `[NEW]`. `"translator": { "type": "tonjs" }`. `index.ts:41` builds `../translators/tonjs/manifest.json`, the read fails, the `catch` logs "No translator manifest found" and continues with `manifest = null` (`index.ts:45`). Consequence cascade: with no manifest, the entire action/arg/prefix validation class (A4, A6, B1, B2) silently turns off. **Logged but non-fatal today**, and the downstream effect (validation silently weakens) is invisible.

### E. Ordering / load-selection

- **E1 wrong scene loaded because `readdir` order isn't alphabetical** `[SEED]`. Fixed already in `loader.ts:28` (`.sort()`). But note `index.ts:35` loads `scenes[0]` — the *first* scene alphabetically — with no way in config to declare "this is the default scene." If a new scene sorts before the intended one, the wrong scene loads with no error. **Partially mitigated; residual risk** (alphabetical-first is a convention, not a declaration).

- **E2 `on_exit` fires intents that were never armed** `[NEW]`. `on_exit` only fires if the reading `readingWasActive` (`runtime.ts:343`). If a reading never activates (because of any A–D failure above), its `on_exit` never fires either — a *compound* silent failure where fixing the entry condition is needed before the exit logic is even reachable. Not separately checkable; called out so debugging doesn't chase the exit logic first.

### F. Range / coercion / numeric

- **F1 threshold outside [0,1]** `[NEW]`. Qualities are AdaptiveRange-normalized to ~[0,1]. A gate `{ above: 5 }` can never open; `{ below: -1 }` never opens. Internally consistent JSON, valid number, valid quality — the current validator passes it. The reading is silently dead. **Desk-checkable as a warning** (threshold far outside the normalized range), not an error (someone might intentionally use a >1 sentinel).

- **F2 all-zero weights in an intent pool** `[NEW]`. `draw()` returns null when `totalWeight === 0` (`draw.ts:19`), so the intent never produces an action. No error. **Desk-checkable** (pool with no positive weight).

- **F3 negative `mix` weight** `[NEW]`. `combine` happily sums a negative contribution and divides by a `totalWeight` that may be small or negative, producing values outside [0,1] or sign-flipped. Sometimes intended (subtractive mix), usually a typo. **Warning-worthy**, not an error.

### Count and category summary

**24 distinct failure modes** across **6 categories**: A typos (6), B prefixes (2), C type/shape (7), D ID/cross-file (4), E ordering/selection (2), F range/coercion (3). Of these, **5 are caught today** (A1, A2, A3, and — only with a manifest — A4/B1 partially), the rest are silent. The validator is good bones with real holes; more importantly its verdict is currently advisory, not enforced.

---

## Part 2 — Hardening design: one deep module, loud at load time

### The core move (cheapest version first)

The single cheapest change with the largest payoff is **three lines of policy, not a new system**:

1. In the loader, after `validateScene`, **throw if any error-severity finding exists.** Loud failure at load beats clever recovery (the binding constraint). The runtime already has the data; it just ignores the verdict.
2. Make the existing `index.ts:51` path use that loader, so the process **refuses to start** on a fatal scene and prints the path+message list. (Today it logs and starts anyway — `index.ts:52-56`.)
3. Make the WS `loadScene`/`switchScene`/`reloadScene` handlers run the same gate and **return the errors to the console** instead of swapping in a broken scene (today `ws.setLoadSceneHandler` calls `runtime.loadScene` unconditionally, `index.ts:110`).

That alone converts categories A1–A3 and (with manifest) A4/B1 from "silently logged" to "loud and blocking" with essentially no new code.

### The fuller version: a thin schema gate in front of the existing semantic validator

Keep the architecture as **two layers behind one interface**, mirroring how the codebase already separates "shape" from "meaning":

```
loadScene(name)  ──►  parse JSON
                 ──►  SceneSchema.parse(raw)      // LAYER 1: structure & types  (NEW, zod)
                 ──►  validateScene(scene, manifest) // LAYER 2: semantics (EXISTS, extend)
                 ──►  throw SceneLoadError if any error-severity finding
                 ──►  return SceneConfig           // proven well-formed
```

**The interface stays tiny.** Callers (`index.ts`, the WS handlers) see exactly one thing: `loadScene` either returns a valid `SceneConfig` or throws a `SceneLoadError` carrying `ValidationError[]`. No caller learns about zod or about the two-layer split. This is the deep-module / narrow-interface discipline the constraint asks for.

**Layer 1 — structural schema (zod).** This is the part worth a *real library*, not a bespoke validator (the binding constraint says prefer standard conventions over clever machinery). A `zod` schema for `SceneConfig` parses `unknown -> SceneConfig` and catches the entire type/shape category essentially for free: C1 (gate is record-of-objects, not array), C2/C6 (weights/settings are numbers), C3 (intent entry is `array | {pool}`), C5 (weight is a required number), C7 (dancer needs `id: string`). zod's `.strict()` on the settings and option objects also catches A5/A6 (unknown keys -> error) — that is the cheapest possible fix for the typo'd-key class. zod is ~12KB, zero-config, the standard choice in this ecosystem, and the schema reads as a transcription of `types.ts` — obvious and easy to replace. *Why a schema lib and not more hand-written `typeof` checks:* the hand-written checks already in `validator.ts` for `trajectory` (lines 82-93) are exactly the kind of per-field type plumbing that a schema removes; one declarative schema replaces and out-covers them.

**Layer 2 — semantic checks (extend the existing `validateScene`).** Keep it as the one function it is. It already does the cross-reference checks a schema *can't* (a quality name being in the valid set, an intent reference resolving, manifest action/arg matching). Add these semantic checks, each a few lines in the existing loop, all desk-verifiable:

- **S1 — prefix invariant, manifest-independent (fixes B1, the most damaging seed item):** every `action` must start with `trigger/` or `set/`. This is a translator-wide hard rule; it must not depend on a manifest being loaded. ~3 lines. **Error.**
- **S2 — prefix/type agreement (fixes B2), manifest-dependent:** when a manifest is present, the action's prefix must match its `ManifestAction.type`. **Warning** (downstream tolerant, but deadband/flood risk).
- **S3 — reading-intent threshold sanity (fixes C4):** a `ReadingIntentWithThreshold` must have at least one of `above`/`below`; unknown keys rejected by the schema's `.strict()`. **Warning** (mirrors the existing trajectory "no effect" warning at `validator.ts:91`).
- **S4 — crowd-scope coherence (fixes D2, D3):** a `per_dancer` reading whose `mix`/`gate` references a relational-only quality (cohesion, dissent, unison, fragmentation, energy_spread, field_intensity, convergence, lead_strength, contrast, aggregate_energy) is almost certainly a missing `scope: "crowd"`. **Warning.**
- **S5 — threshold range (fixes F1), pool weights (F2), negative mix weight (F3):** thresholds far outside [0,1], all-zero pools, negative weights. **Warnings.**

Splitting the verdict by `severity` (the field already exists on `ValidationError`, `validator.ts:6`, but is never set or read) is what lets the loader block on errors while still surfacing warnings. **Errors block the load; warnings print but allow it.** That is the whole policy.

### What I am explicitly NOT validating, and why

The constraint asks to state this plainly:

- **Not validating the *meaning* of weights/thresholds against artistic intent.** Whether `0.7` is the right `above` for "high energy" is a rehearsal question, not a load question (Part 3). Validating it would be guessing.
- **Not validating that the dancer ID matches the live adapter (D1).** The runtime cannot know what the adapter will send; that string lives in another process. The most the desk can do is *print* the expected IDs. Trying to "fix" a mismatch by fuzzy-matching IDs would be exactly the clever recovery the constraint forbids.
- **Not validating that a quality is actually emitted by the current sensor.** MediaPipe vs IMU vs SOMI emit different quality subsets; that is a live-pipeline fact, not in the scene file.
- **Not building a JSON-schema-from-types codegen pipeline.** Hand-writing one zod schema that reads like `types.ts` is simpler and more obviously correct than wiring a `ts-to-zod` build step. If the type ever drifts from the schema, a single round-trip test (`SceneSchema.parse(house-session.json)` and the default scene) catches it.
- **Not validating the translator manifest's own shape.** It's authored by us, not the scene author; out of B3's scope (scene config).

### Mechanical vs not

- **Purely mechanical (do first, near-zero risk):** the load-blocking policy (3 lines), S1 prefix check (~3 lines), reading the `severity` field in the loader, writing the round-trip test. These are the high-value, low-judgment fixes.
- **Mechanical transcription, slightly larger:** the zod Layer-1 schema — it is a direct transcription of `types.ts`, no design decisions, but it touches every field. Replaces the ad-hoc trajectory type checks.
- **Needs a little judgment (warnings, lower priority):** S2–S5. Each requires deciding error vs warning and naming a relational-quality set. None is risky; all are localized to `validateScene`.

---

## Part 3 — Desk vs live boundary

**Verifiable at the desk (load time, JSON + manifest only) — the large majority:**
All of category A (typos), B (prefixes), C (type/shape), E (selection), F (range), plus the *internal* ID checks (duplicate dancers, dangling intent/action references, crowd-scope coherence). If it can be decided from the scene file and the translator manifest — both of which the runtime already has in hand at startup — it should fail loudly at load. This is where the hardening lives.

**Needs the live pipeline (cannot be known from files):**
- **D1 dancer-ID match** — the truth is in the running adapter / `RALF_DANCER_ID`. Desk can only print "scene expects: [dancer1]" for the operator to eyeball.
- **Sensor actually emits this quality** — depends on which capture rig is plugged in.
- **Threshold/weight *feel*** — whether the scene fires at the right moments is a rehearsal-with-a-dancer question (this is literally the project's stated next milestone: tuning constants with a dancer). No validator should pretend to answer it.

**A cheap live aid, not part of the validator:** the runtime already has `updateQuality` dropping unknown dancer IDs (`runtime.ts:98`). A single `log("warn", ...)` the *first* time an unknown dancer ID is seen (rate-limited to once per ID) would turn D1 from "console shows nothing" into "console says: dropping quality for unknown dancer 'imu_1' (scene knows: dancer1)." That is the one place a live breadcrumb pays for itself, and it's a one-liner, not a system.

---

## Self-assessment

- **Hardest decision:** whether to recommend a schema library at all, given the explicit aversion to complexity. I landed on yes for Layer 1 specifically because the type/shape category (C) is un-catchable by spot checks without re-implementing a schema by hand — and a hand-rolled one is precisely the "clever machinery" the constraint warns against. zod earns its place by *removing* the ad-hoc type checks already in the file, not adding a layer on top of them. If the team wants zero new deps, the fallback is: skip Layer 1, keep the load-blocking policy + S1, and accept that category C stays partly silent. I'd still ship the policy change either way.

- **Alternatives rejected:** (1) *Scatter checks at each primitive* (validate in `combine`, `draw`, `act`) — rejected: it spreads the concern across the hot path, runs every frame, and there's no single place to read the scene's health. One load-time pass is the separation-of-concerns win. (2) *Auto-correct / coerce* (e.g. normalize a gate-as-array into a record) — rejected outright: the constraint says loud failure beats clever recovery, and silent coercion is the *cause* of half this catalog. (3) *ts-to-zod codegen* — rejected as build-pipeline complexity for a single schema; a hand-written schema plus a round-trip test is simpler and more replaceable.

- **Least confident about:** the exact JS coercion outcomes I traced for C2 (string weight) and C5 (missing weight) — the *direction* (silently wrong, no throw) is certain, but the precise NaN-propagation path I reasoned through statically and did not run. It doesn't change the recommendation (the schema catches both before they reach `combine`/`draw`), but if someone wants the writeups exact, those two deserve a quick REPL check. Also less sure whether D2/D3 (crowd-scope coherence) should be warnings or errors — I chose warning to avoid blocking a legitimately-mid-authoring scene, but a team that always runs ≥2 dancers might prefer error.
