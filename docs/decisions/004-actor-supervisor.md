# ADR 004: Each server supervisor is an actor

**Status:** accepted and built. Layer 1 (pure functional core) is `src/proxy/mcp-server-actor-core.ts`. Layer 2 (class-based actor runtime) uses Effect and is `McpServerActor` in `src/proxy/mcp-server-actor.ts`. Both race tests pass against real processes.

## Context

The supervisor (`src/proxy/supervisor.ts`) owns the lifecycle of one logical server: lazy start, crash detection, backoff, idle stop, profile switch and close. Its state is a set of mutable variables (`current`, `starting`, `stoppingPromise`, `switching`, `idleTimer`, `state`, `closed`, the backoff fields) shared by several async functions.

Node runs on one thread, but every `await` is a point where another operation can run. Each function reads the shared variables, awaits, then writes them back as if nothing changed in between. The code coordinates case by case: a promise chain serializes switches, `starting` deduplicates concurrent starts, and `upstream !== current` checks discard stale crash events. Each new interaction needs its own guard, and the guards are easy to miss.

Two missed guards are reproduced in `test/supervisor-races.test.ts`:

1. **`close()` during a switch leaks the new upstream.** `switchProfile` awaits `startProfile(b)`. Meanwhile `close()` terminates the old upstream and sets `closed`. The switch then resumes and sets `current = b` without checking `closed`. The supervisor reports `ready` after `close()` resolves, and b's process tree is still alive 2s later.
2. **A closed supervisor accepts a switch.** `switchProfile` called right after `close()` resolves with `{from: "a", to: "b"}` instead of rejecting.

Both are real resource leaks for `serve`: a headless Chrome left behind after shutdown.

## Decision

Model each server supervisor as an **actor**, the part of goroutines-and-channels that carries over to TypeScript:

- **One owner per piece of state.** Only the actor's message loop reads or changes the supervisor's state. Nothing else holds a reference to it.
- **A mailbox, processed one message at a time.** The gateway, the control socket and the supervisor's own side effects all communicate by sending messages:
  - *Requests:* `call`, `switch`, `close`, each with a reply.
  - *Events:* `started`, `startFailed`, `exited`, `callDone`, `idleTick`, `terminated`.
- **The loop never awaits slow work.** Spawning, tool calls and termination run as effects that send an event back when they finish. Tool calls still run concurrently. A 5-minute tool call never blocks a `switch` or `close`.
- **State is a discriminated union**, not flags: `stopped | starting{gen, queued calls} | ready{gen, upstream, inFlight} | switching{…} | failed{reason, retryAt} | closed`. Impossible combinations, such as ready with no upstream or closed but still running, can't be represented.
- **Generations replace identity checks.** Each spawned upstream gets an increasing `gen`. Events carry their `gen`, and the actor ignores stale ones, or terminates them if they bring a live upstream (`started` in `closed` state means terminate it).
- **Strict: the core is a pure transition function** `(state, msg, now) → [state, effects]`, plus a small interpreter that runs effects (spawn, call, terminate, set timer, reply). Transitions are tested without processes or real time. Every reordering we care about is a sequence of messages.
- **`status()` reads a snapshot** of the last state. It doesn't go through the mailbox.

The public `McpServerActor` interface (`callTool`, `switchProfile`, `configure`, `updateConfig`, `markConfigBroken`, `status`, `close`, `getActiveProfile`) is owned by an explicit class per logical server, so the gateway instantiates and manages `McpServerActor` instances while the control socket and existing tests keep the same behavioral contract. The race tests flip from `it.fails` to `it`.

### Domain model and class representation

The runtime uses explicit domain vocabulary:

- **`McpServerConfig`**: configuration of one logical MCP server.
- **`McpServerActor`**: runtime actor class representing that logical server. It is **not** an individual OS process; it owns the lifecycle of upstream connections and may temporarily manage multiple upstreams during a profile switch.
- **`McpProfile`**: one connection or launch configuration (local stdio or remote Streamable HTTP).
- **`McpUpstream`**: one live upstream connection (local or remote).

Representing the actor as a class (`McpServerActor`) rather than a large factory closure makes instance ownership explicit: private fields encapsulate the actor's core state, Effect mailbox, loop fiber, root scope, live `McpUpstream` map, pending request replies, and idle timer. Every `McpServerActor` instance is isolated from every other instance.

### Two layers and the Effect runtime

1. **The pure functional core (the brain)**, `src/proxy/mcp-server-actor-core.ts`: `step(state, msg, config, {now}) → [state, effects]`. It owns every lifecycle rule: backoff, queuing, switch serialization, generations, config reload, and close. It has no I/O, no Effect imports, and no promises. Races are unit tests in `test/supervisor-core.test.ts`.
2. **The `McpServerActor` class (the imperative shell)**, `src/proxy/mcp-server-actor.ts`: encapsulates the actor's private runtime state and public request methods, feeding messages from the mailbox to `step` one at a time and interpreting the returned effects.
3. **The Effect concurrency runtime** (inside `McpServerActor`): provides structured concurrency (`Queue` for the mailbox, `Fiber` for the loop and forked effects, `Scope` and `Effect.acquireRelease` for per-upstream resource ownership). Closing an upstream's scope always terminates its process tree or HTTP session, and closing the actor's root scope closes every upstream scope and interrupts every fiber.

These layers provide two independent protections against leaks: the functional core never adopts an upstream after `close`, and the Effect runtime ties every spawned `McpUpstream` to a scope that is always released.

## Options

These options are for layer 2, the runtime.

The actor model is the decision. How to build it is open:

| | Hand-rolled reducer + mailbox | XState v5 | Effect |
| --- | --- | --- | --- |
| What it gives | Exactly the design above, about 150 lines of core code | Actors, statecharts, invoked/spawned child actors, visualizer, `@xstate/test` | Fibers (closest to goroutines), structured concurrency, interruption, `Scope`/`acquireRelease`, `Queue`, `Schedule` for backoff, `TestClock` |
| Fixes leak 1 | By design: `started` in `closed` state → terminate | When a state exits, its invoked actors are stopped. A `fromCallback` cleanup must still terminate the process | **Structurally:** an upstream acquired in a scope is released when the scope closes, even if close interrupts the start mid-way |
| What it doesn't solve | Discipline is on us. Interruption and cleanup are manual | Promises can't be cancelled: stopping a `fromPromise` actor doesn't kill a half-started process. Async resource cleanup remains our code | Doesn't decide the state machine for us. We still model states |
| Cost | Nothing new to learn | A moderate dependency and concepts. Fits the "state machine" half well | A large dependency and a new programming style (generators, the `Effect` type). It spreads beyond the supervisor if we let it |
| Testing | Pure function, fast | Model-based tests, simulated clock | `TestClock`, deterministic interruption |

**Leaning toward Effect for layer 2, kept inside the supervisor.** The pure core stays library-free either way, so trying Effect costs little: if the Effect runtime isn't clearly simpler, the same core runs on a hand-rolled interpreter.

No library makes these bugs go away by itself. XState removes most of the *state bookkeeping* (`starting`, `switching`, flags). Effect removes most of the *resource bookkeeping*, the part that actually leaked: who must terminate a process when an operation is interrupted. The hand-rolled version makes both explicit but provides neither.

## Consequences

- One serialized place to reason about every ordering. New interactions get a transition, not a new guard.
- Races become unit tests: a list of messages and the expected effects.
- Strict and pragmatic don't differ in external behaviour. Strict means more upfront structure (an effect type and an interpreter) in exchange for testability.
- Messages add a little indirection compared with direct `await` calls, so debugging means reading message logs. Opt-in `SIMPLE_MCP_DEBUG=1` logs each `msg → effects` transition to `stderr` (omitting setting values and error payloads so secrets never leak).
- `close()` can take up to `startTimeout` (default 30s) when an upstream is stuck starting: a start can't be interrupted half-way, so the runtime waits for it, then terminates it. That is the price of never leaking a half-started process.
- A new start waits for an older copy of the **same** profile to finish terminating, since Chrome profile directories, ports and lock files can't be shared. Different profiles still overlap during a switch.
- Session records track PIDs across **every** live upstream (`starting`, `serving`, `retiring`, and `terminating`), synced when process snapshots change or an upstream terminates. The supervisor samples during MCP initialization and drains any in-flight startup sample before publishing the ready snapshot. After a `SIGKILL` of `serve` mid-switch, the next prune reaps the recorded processes from both trees.

## Evidence

See [spike notes](../spike-0.3.md#observed-supervisor-races-and-the-actor-rewrite-adr-004). Summary: old build leaked an orphan 5/5 when quitting mid-switch with an upstream that ignores shutdown, new build 0/5. With real Chrome both builds were clean (Chrome starts lazily and exits on stdin EOF), so that path was safe by accident and is now safe by construction.
- `upstream.ts` (spawn, process tree, termination) is unchanged. It becomes the effect implementation.
