# Design Study: The RALF Config Surface (B4 primitives + B2 portable config)

Status: design only. No committed code is changed by this document.

Two coupled problems, one surface. B4 asks what new execution the runtime needs to admit
`delay` / `map` / `latch`. B2 asks how a single config language expresses conditions + actions +
those primitives, portably across the three runtimes. They are the same surface viewed from two
sides: B4 fixes the *vocabulary of behavior*, B2 fixes the *data shape that names it*. Designing
them together keeps us from inventing two incompatible surfaces.

The headline recommendation up front, because the rest is justification:

> **Do NOT build a DSL.** Build one small shared JSON **schema** (a closed vocabulary) plus a
> thin per-runtime **interpreter** (a deep module behind a tiny interface). Add exactly three new
> primitives to the runtime by inserting **one new stage** into the existing pipeline. Fix the
> track-by-index problem with a **named binding table**, not a language feature.

This is the "boring data + thin interpreter" answer the brief biases toward, and after reading all
three runtimes I believe it is not just acceptable but correct: the place RALF actually leaks is
not "we lack a language," it is "the same idea is written three different ways and tracks are
addressed by position." A language makes both worse. A schema fixes both.

---

## What I read, and where the three runtimes diverge today

The project's proof-claim is "performance config as portable data." Today that leaks in three
concrete ways. I read enough of each runtime to characterize its condition/action expression:

**1. `runtime/` (TS, the brain).** The richest model. A *reading* is a weighted `mix` of body
qualities with an optional `gate` (`{ quality: { above, below } }`) and hysteresis. Readings map to
*intents*; an intent is a weighted pool of `{ action, args, weight }`. Crucially it carries a
**continuous 0–1 signal** through every act (`/ralf/act/set/filter_cutoff 0.73`), and it has
**edge vs continuous** firing, **trajectory** (slope) gating, and **on_exit** (falling edge). This
is a true resolve-then-act dataflow, evaluated at 30fps. See `src/engine/runtime.ts`,
`src/primitives/combine.ts`, `src/primitives/act.ts`.

**2. `sound-engine/` (Tone.js, browser).** A *four-subsystem* DSL interpreted in `index.html`:
`streams` (rate-in-window counters, `above`/`below`), `stacks` (lifetime accumulators, `at` = `>=`,
optional `reset`), `intents` (weighted pools — same `{action,args,weight}` shape as the runtime),
`signals` (gated commands whose `condition` is `{ state_equals, min_elapsed_ms }`). It is
**event-driven** (`/gesture/N` increments named counters); it has **no continuous signal** and no
`source` field on a rule (the source is positional — which counter the threshold sits under). It
references tracks by **bare integer index** (`{ "track": 5 }`), and a second un-joined index space
for sample tracks (`{ "track": 14 }`), with the declared `tracks: [{name,index}]` table never used
to resolve anything.

**3. `max4live/` (Max JS, Ableton).** The same four subsystems, but conditions on intents/signals
are **live JavaScript closures** (`condition: function(){ return elapsed_ms() > 300000; }`) — not
data, not serializable, impossible to round-trip with JSON. Tracks are `"live_set tracks " + index`
string-concatenated Live API paths. The only thing that survived intact across all three is the
action triple `{ action, args, weight }`.

**The divergence, stated plainly:**

| Concern | runtime (TS) | sound-engine | max4live |
|---|---|---|---|
| Condition shape | `{quality, above, below}` + hysteresis/trajectory | `above`/`below` (streams), `at` (stacks), `{state_equals,min_elapsed_ms}` (signals) | same as sound-engine **but** intent/signal conditions are JS closures |
| `source` named on rule? | yes (quality name) | no (positional) | no (positional) |
| Continuous signal? | yes (0–1 pass-through) | no (events only) | no |
| Action shape | `{action, args, weight}` ✅ | `{action, args, weight}` ✅ | `{action, args, weight}` ✅ |
| Track reference | n/a (delegated to translator) | integer index, two index spaces | `"live_set tracks "+index` |
| delay/map/latch | named in CLAUDE.md, **unbuilt** | none (hardcoded `setTimeout` in effects) | none (hardcoded `Task` in effects) |

Two facts decide the whole design:

1. **The action vocabulary is already shared and already works.** `{action, args, weight}` is
   portable across all three. We do not need to touch it. The leak is entirely on the
   **condition / structure / track-reference** side.
2. **delay/map/latch already exist three times, hardcoded and inexpressible.** `emphasis_track`,
   `hush_master`, `timed_unmute` each hand-roll a "do X, schedule undo after `duration`" using
   `setTimeout`/`Task`. That is `delay` + `latch` baked into individual actions. The primitives
   want to *lift that pattern out of the action library and make it expressible in config* — which
   is exactly what B4 is for, and exactly why B2 must treat them as first-class.

---

# Section 1 — B4: post-intent primitives (the execution model)

## 1.1 The current pipeline, precisely

Per tick (30fps), `runtime.ts` does, for each dancer × reading:

```
qualities ──combine(mix+gate+hysteresis)──▶ ReadingValue{value, active, slope}
          ──trajectory gate──▶ active?
            ├─ active   → resolveIntents → (edge/continuous/threshold) → fireIntent → draw(pool) → act() → onAct(msg)
            └─ inactive → on_exit intents, clear edges
```

The defining property: **everything resolves and fires within the same synchronous tick.** There is
no notion of "fire this 400ms from now," no per-signal memory of a value captured at an event
instant, and no transfer function between the reading's 0–1 value and the number that reaches the
translator. `act()` passes `reading.value` straight through. That is precisely the wall the three
named-but-unbuilt primitives hit: each needs state that outlives the tick.

- **`delay`** needs a *timeline* — a scheduled future emission.
- **`map`** needs a *response curve* — a pure transform applied to the value before it leaves.
- **`latch`** needs *sample-and-hold* — capture the value at the firing edge, hold it until the next.

## 1.2 The minimal execution-model change

**Insert exactly one new stage between `act()` and `onAct()`: a per-signal "shaping" stage backed by
one scheduler.** Nothing upstream changes. The resolve-then-act pipeline stays intact; we add a thin
post-processor on the *outgoing ActMessage stream*.

Concretely, two additions to the runtime, both small and deep:

**(a) A frame clock + due-queue (the timeline).** The runtime already counts `this._tick` and runs
at a known fps. A delay is just "emit this ActMessage when `tick == fireTick + round(seconds*fps)`."
So the entire timeline is one sorted/bucketed array of `{ dueTick, msg }`. At the top of each
`tick()` we drain everything with `dueTick <= _tick` to `onAct`. No wall-clock, no `setTimeout`,
fully deterministic — which matters because the test suite drives `runtime.tick()` by hand and the
project's whole testing discipline depends on determinism (CLAUDE.md: "never `setTimeout`"). This is
the single most important design choice in B4: **the timeline is frame-quantized, not wall-clock.**

**(b) A per-signal shaping state, keyed like edge state.** Edge state is already keyed
`dancerId:readingId:intentName`. Latch reuses exactly that key space: a `Map<key, number>` holding
the last sampled value. Map needs no state (pure function).

So the new stage is a function with a tiny interface:

```
shape(option, rawValue, ctx) -> ScheduledEmit[]
  // ctx = { tick, fps, latchStore }
  // returns 0..n {dueTick, msg}; runtime enqueues them
```

`fireIntent` changes in one place: instead of `onAct(act(chosen, value))`, it calls
`shape(...)` and enqueues the result. The drain loop emits. That is the whole execution-model
delta — one stage, one queue, one small store.

## 1.3 The primitive vocabulary (small, closed, three entries)

The primitives are **per-action modifiers** living on the `IntentOption`, not new top-level
subsystems. This is deliberate: they shape *one outgoing action*, so they belong on the action, and
they compose in a fixed, obvious order. The closed set:

```jsonc
{
  "action": "set/filter_cutoff",
  "weight": 2,

  // map: response curve applied to the 0..1 reading value before it is sent.
  // Closed set of named curves + an explicit points form. No expressions.
  "map":   { "curve": "exp", "in": [0, 1], "out": [200, 8000] },
  //       or { "points": [[0,200],[0.5,2000],[1,8000]] }  (piecewise-linear)

  // latch: sample-and-hold. Capture the (mapped) value at the firing edge,
  // hold it for subsequent continuous ticks until the next edge.
  "latch": true,

  // delay: emit this action N seconds after it fires (frame-quantized).
  "delay": 0.4
}
```

**Fixed composition order (the only order that makes sense):**
`rawValue → map → latch → delay → emit`. Map shapes the curve; latch decides whether we use the
fresh mapped value or the held one; delay decides *when* the result leaves. There is no
configurable ordering and no nesting — that restraint is the point. Three optional fields on an
action, each independently omittable.

**Exact semantics:**

- **`map`** — pure transfer function `[0,1] → [out0,out1]`. `curve ∈ {linear, exp, log, smoothstep}`
  (a closed enum), or `points` for piecewise-linear with arbitrary breakpoints. Replaces the
  "the dancer's raw 0–1 is the parameter" assumption with "the dancer's 0–1 *maps through a curve* to
  the parameter." Stateless. This is the cheapest primitive and probably the highest-value one:
  filter cutoff in Hz is logarithmic, so linear pass-through sounds wrong today.
- **`latch`** — when `true`, on the rising edge capture the post-map value into `latchStore[key]`;
  while the reading stays active (continuous mode), emit the *held* value instead of the live one.
  On falling edge the entry is cleared (reuse `clearEdges`). This is exactly "freeze the parameter
  at the value it had when the gesture peaked," which performers ask for constantly. Default
  `false` preserves today's behavior.
- **`delay`** — seconds, converted to `round(seconds * fps)` ticks, enqueued on the timeline. Fires
  once per triggering edge. A delayed `set/` still passes through the deadband on emit. Default
  `0` = same-tick (today's behavior). Cap at a sane max (e.g. 10s) and document that delay is
  per-edge, not a buffer.

**Closed and finished.** No `easing` graphs, no `delay` chains, no envelope generators, no LFOs.
If a scene needs an envelope, that is a translator/audio-engine concern, not a config primitive.
The test "does a real scene need it?" gates any future addition.

## 1.4 What this buys, and what it deletes

It lets the hardcoded `emphasis_track`/`hush_master`/`timed_unmute` patterns be **expressed in
config** instead of frozen in the action library: "boost track, hold, release after 2s" becomes
`map` (the boost amount) + `latch` (hold) + a paired `delay`-ed release action. Over time the bespoke
"timed_*" actions can collapse into the generic vocabulary, shrinking all three action libraries.
That is the deep-module win: three primitives replace a growing family of one-off timed actions.

---

# Section 2 — B2: portable config (schema + interpreter, NOT a DSL)

## 2.1 The recommendation, and the explicit non-goal

**Recommendation: a single shared JSON schema + a thin per-runtime interpreter. Not a DSL.**

**What I am explicitly NOT building:**

- **Not** a bespoke expression parser, tokenizer, or grammar. No `"velocity > 0.7 && energy < 0.3"`
  string to lex. The moment RALF ships a parser, it owns a language: precedence bugs, error
  messages, three ports of the parser, version skew. That is the exact tech-debt sink the brief
  warns against.
- **Not** a general boolean algebra with arbitrary nesting. Real scenes (I read all of them) use a
  flat list of `above`/`below` thresholds. Two scenes, zero uses of nested OR. Build for what scenes
  do.
- **Not** a Turing-complete or even arithmetic config. `map` curves are a closed enum, not formulae.
- **Not** unifying the parts that are legitimately runtime-specific (more below). Forcing the Max
  device and the browser engine to share a track model would be its own complexity tax.

The cheapest version that covers every real scene is: **the runtime's existing scene JSON shape,
plus a `bindings` table for names, plus the three primitive fields from Section 1, frozen into a
versioned JSON Schema and validated identically in all three runtimes.** Everything below is
justification and the migration path; the cheapest version is already stated.

## 2.2 Why schema-not-language is the deep-module answer

A "deep module, narrow interface" is exactly what a schema + interpreter gives you. The **interface**
is one JSON document (narrow, declarative, serializable, diffable, the same in every runtime). The
**implementation** — how a browser Tone.js engine vs a Max device vs the TS brain actually *executes*
a `set/filter_cutoff` — stays hidden and per-runtime, which is correct because those engines really
are different. The schema is the contract; the interpreter is the swappable module behind it.

Prior art agrees that "data + tiny fixed evaluator" beats "new language" for portable reactive
config:

- **JSONLogic** — rules as JSON (`{">":[{"var":"velocity"},0.7]}`), one ~lightweight evaluator
  ported to many languages precisely so the *same rule data* runs everywhere. That is our portability
  goal, but its `{var}`/operator nesting is more than our flat threshold lists need. (jsonlogic.com)
- **AWS IoT Rules / EventBridge event patterns** — match incoming events with flat JSON predicates
  (`{"temperature":[{"numeric":[">",30]}]}`). Deliberately *not* a general language; closed operator
  set; this is almost exactly our `{source, above, below}`. (AWS docs)
- **Home Assistant automations** — YAML `trigger`/`condition`/`action` data, a fixed condition
  vocabulary (`numeric_state` with `above`/`below`), no parser. Proves a flat data schema scales to a
  large reactive ecosystem without becoming a programming language. (home-assistant.io)
- **Google CEL** (Common Expression Language) — the counter-example I am *rejecting*: a real embedded
  expression language. Powerful, but it is a grammar + parser to port three times. Cited to name what
  we are deliberately not adopting. (github.com/google/cel-spec)

The lesson across all four: the portable ones keep a **closed operator set and flat structure**;
the moment you want arbitrary expressions you pay for a parser. RALF's scenes don't need the parser.

## 2.3 The shared schema (one surface, conditions + actions + primitives)

A *rule* is a reading: a named, gated mix that fires intents. This is the runtime's shape, lightly
generalized so the event-driven engines fit. One rule:

```jsonc
{
  "id": "individual-energy",
  "source": { "mix": { "velocity": 0.6, "jerkiness": 0.4 } }, // continuous runtimes
  // OR  "source": { "event": "gesture.pull_back" },           // event-driven runtimes
  "when": [                                  // flat AND-list of threshold predicates
    { "signal": "velocity", "above": 0.3 },
    { "signal": "energy",   "below": 0.8 }
  ],
  "mode": "edge",                            // edge | continuous | exit
  "fire": "add_energy"                       // intent name
}
```

And an intent (unchanged action triple + the Section-1 primitive fields):

```jsonc
"add_energy": {
  "pool": [
    { "action": "trigger/unmute_track", "args": { "track": "perc" }, "weight": 3 },
    { "action": "set/filter_cutoff", "weight": 2,
      "map": { "curve": "exp", "out": [200, 8000] }, "latch": true, "delay": 0 }
  ]
}
```

Three observations:

1. **`when` is a flat array of `{signal, above, below, eq?}` predicates, AND-combined.** This is the
   union of all three runtimes' condition needs, minus the parts that don't compose. It subsumes the
   runtime's `gate`, the sound-engine's stream `above`/`below`, and the signal `state_equals` (becomes
   `{signal: "transport.playing", eq: true}`). **The win: `source` becomes explicit again** —
   killing the sound-engine/max4live positional-source ambiguity. `OR` is expressed by writing two
   rules, not by nesting; if a real scene ever needs inline OR we add a single `"any"` sibling to
   `when`, but not before.
2. **`map`/`latch`/`delay` are first-class fields on the action**, identical to Section 1. This is
   the coupling made concrete: the DSL surface and the execution model are the *same* JSON. There is
   no second, incompatible way to express a delay.
3. **`stacks`/`streams` stay as an optional `accumulators` block**, not promoted into the core. They
   are an event-rate convenience the browser/Max engines use; the runtime can ignore them. Keeping
   them optional avoids forcing the continuous runtime to grow machinery it doesn't need.

## 2.4 Fixing track-by-index: a named binding table

The single highest-value, lowest-cost fix. Add one top-level `bindings` map and require all `args`
to reference **names**, never integers:

```jsonc
"bindings": {
  "tracks": { "kick": 0, "perc": 5, "break_loop": 14 },
  "scenes": { "intro": 0, "peak": 4 }
},
// ...
{ "action": "trigger/unmute_track", "args": { "track": "perc" } }   // name, never 5
```

Each runtime resolves names to its own native handle in its interpreter, hidden behind the narrow
interface:

- **runtime/**: passes the name through to the translator (already name-agnostic).
- **sound-engine/**: `bindings.tracks["perc"]` → array index. The `tracks` table it *already
  declares but ignores* finally gets used.
- **max4live/**: resolve by querying the Live set for a track *named* "perc"
  (`track.get("name")`), or fall back to `bindings.tracks["perc"]` as an index. This is the fix that
  finally lets a performer reorder tracks in Ableton without silently retargeting every action.

`bindings` is the *only* runtime-specific-friendly part of the schema, and that is intentional: the
names are portable, the resolution is local. This is the cleanest expression of "shared data, local
interpretation."

## 2.5 Shared vs. runtime-specific — the split, decided

**Genuinely shared (the schema, validated identically everywhere):**
- The rule shape: `id`, `source`, `when` (flat predicate list), `mode`, `fire`.
- The intent/action triple `{action, args, weight}` (already shared).
- The three primitive fields `map`/`latch`/`delay` and their closed semantics.
- The **action vocabulary names** (already a shared doc) and the **binding names**.
- A `version` field + one JSON Schema file vendored into all three repos.

**Legitimately runtime-specific (hidden behind the interpreter):**
- **`source` kind.** Continuous runtimes use `mix` (body qualities); event-driven runtimes use
  `event` (gesture counters). A runtime ignores sources it can't produce. This is real domain
  difference, not divergence — the browser engine genuinely has no continuous 0–1 body signal.
- **Binding *resolution*** (name → index / Live API path / translator passthrough).
- **Action *implementation*** (how `filter_sweep` actually sounds). Already the case.
- **Optional `accumulators`** (streams/stacks) — convenience for event-driven engines.
- **Quality availability** — relational/crowd qualities only exist in the TS runtime; a scene using
  them simply doesn't fire those rules elsewhere.

The dividing principle: **share the vocabulary and the structure; localize the binding and the
sound.** Names cross runtimes; handles and audio do not.

## 2.6 Cheapest-first delivery

1. **Schema-freeze + `bindings`.** Write the JSON Schema, add `bindings`, convert the runtime
   validator to it. Migrate the sound-engine/max4live track args from integers to names. This alone
   resolves the "fragile index" leak and is shippable with zero new execution model. (Smallest
   valuable step.)
2. **`map`.** Pure, stateless, no scheduler. Highest sound-quality payoff (log filter curves).
3. **`latch` + the timeline/`delay`.** The one execution-model change from Section 1.
4. **(Only if a real scene demands it)** an `any`/OR sibling in `when`. Not before.

Each step is independently useful and independently revertable.

---

# Closing self-assessment

**Hardest decision.** Whether the primitives are *top-level subsystems* (like sound-engine's
streams/stacks) or *per-action modifiers*. I chose per-action modifiers. A subsystem model is more
"powerful" but it is the road to the DSL the brief forbids: it invites a graph of nodes wiring into
each other, which needs a language to express the wiring. Three optional fields on an action are a
closed, flat, obvious surface that still covers every real scene I read. Power was the wrong axis;
the right axis was "smallest thing that admits the three named behaviors."

**Alternatives rejected.** (1) A real embedded expression language (CEL/JSONLogic-style) — rejected:
a parser to port three times for flat threshold lists scenes already express as data. (2) Promoting
streams/stacks into the shared core — rejected: forces the continuous TS runtime to grow event-rate
machinery it doesn't use; kept optional instead. (3) Wall-clock `delay` via `setTimeout` — rejected:
breaks the deterministic `tick()` test discipline; frame-quantized timeline instead. (4) Auto-numbered
track indices with a compat shim — rejected: bindings-by-name is barely more work and actually fixes
the problem rather than papering it.

**Least confident about.** The event-vs-continuous `source` split (2.3/2.5). I am confident the
*action* side is portable; I am less sure a single rule shape gracefully serves both a 30fps
continuous body signal and a discrete gesture-count engine without one side feeling bolted on. It may
be that "share actions + bindings + vocabulary, but let each runtime keep its own rule/trigger shape"
is the more honest split, and the shared part is narrower than 2.3 implies. First real cross-runtime
scene migration will tell; the schema is versioned so we can narrow it without breaking configs.

**Where B2 and B4 most tightly constrain each other.** The primitive fields. `map`/`latch`/`delay`
must be *first-class in the JSON* (B2) **and** backed by the *one new pipeline stage + frame-quantized
timeline* (B4), and the two must describe the identical thing. If B4 had modeled delay as wall-clock
or as a separate node graph, B2 would have had to invent a second, incompatible way to express timing
— exactly the "two surfaces" failure the brief names. The discipline that keeps them coupled: **the
config field and the execution primitive are the same noun, defined once.** Three fields on an action,
three stages in the shaping function, same closed vocabulary. That identity is the whole reason the
two sections are one study.
