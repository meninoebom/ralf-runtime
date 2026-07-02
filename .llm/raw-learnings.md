# Raw Learnings (runtime)

Session-scoped notes. Promote validated, durable ones to CLAUDE.md or the knowledge base.

## 2026-06-22 — A validator whose verdict is computed but never enforced is worse than no validator

`scenes/validator.ts` already ran at startup (`index.ts`) and already carried a
`severity` field, but the result was logged and thrown away: `errors.length` never
blocked the run and `severity` was never read. So a scene with a fatal typo loaded,
the console looked healthy, and the performance was silently wrong. The fix was almost
entirely wiring, not new logic:

- Added one gate, `assertSceneValid(unknown) -> { scene, warnings }`, that throws
  `SceneValidationError` on any error-severity finding and returns warnings. This is the
  single place the verdict becomes load-blocking. All four load paths (startup + the
  three WS scene-swap handlers) route through it; a broken scene pushed at runtime is
  now rejected and the running scene is left untouched.
- The WS `loadScene` dispatch was silently swallowing handler throws *and* sending
  `{type:"sceneLoaded"}` unconditionally — a success lie. Wrapping it in try/catch and
  reporting `{type:"error"}` was required for the gate to be visible to the console.

Lesson (candidate for promotion): when you add validation, decide at the same moment
*who enforces the verdict and where*. A computed-but-ignored verdict reads as "safe"
to every future reader while doing nothing. Enforce at one narrow choke point, not at
the call sites.

Structural vs semantic split: a zod schema (`scene-schema.ts`) sits in front of the
semantic `validateScene` behind that one gate. The schema parses `unknown -> SceneConfig`
and catches the wrong-shape/wrong-type class (gate-as-array, string weights, missing
weight, typo'd keys via `.strict()`) that spot-checks can't, *and* lets us delete the
hand-rolled `typeof` checks rather than add to them. The round-trip test
(`SceneSchema.parse` on every real scene file) is the guard against schema/type drift.

Don't bend the schema around stale data. The first cut widened `translator` to optional
so `house-session.json` (which carried the deprecated, read-nowhere `sonic_world` field and
no `translator`) would round-trip. That's backwards: it teaches the schema the legacy shape.
The fix was to make the schema faithful (`translator` required, matching `types.ts`), migrate
the one stale field on the scene (`sonic_world` -> `translator`), and delete the dead
`sonic_world` field + `SonicWorldConfig` type entirely (read nowhere). A deprecated field that
nothing reads is a trap for the next author; remove it rather than encode it into new
validation. The schema-output-assignable-to-`SceneConfig` compile guard now also fails loudly
if the two ever drift.

## 2026-07-02 — Presence-of-key as feature flag silently degrades production scenes

`updateQuality` gated One Euro smoothing on `this.scene.settings` being truthy, and
`initDancers` zeroed warm-up/min-range when `settings` was absent. The gate was added
in the same commit as smoothing itself (83ee172) to keep pre-existing tests
deterministic — test convenience leaked into production semantics, and
`house-session.json` (no settings block) ran raw for four months while CLAUDE.md
called the pipeline "non-negotiable." Fix: defaults are unconditional
(`settings?.warmup_frames ?? 90` etc.); opting out is explicit and greppable
(`smoothing: false`), used only by test fixtures. Lesson (candidate for promotion):
never overload "config object exists" as an on/off switch for behavior the config
merely tunes; the natural act of omitting configuration must yield the documented
defaults, not a silently different pipeline.
