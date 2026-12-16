---
summary: "Code Mode scope, nested tool execution, executor continuations, and security boundaries"
title: "Code Mode internals"
doc-schema-version: 1
read_when:
  - You need the runtime status, scope, or vocabulary
  - You are reviewing the executor boundary, typed tool discovery, or continuation lifecycle
  - You are validating the security boundary for a high-risk deployment
---

## Runtime status

| Aspect              | Value                                                                            |
| ------------------- | -------------------------------------------------------------------------------- |
| Executors           | Node (`node:vm`, default), QuickJS-WASI (bundled plugin)                         |
| Default state       | Auto for catalog-preferred models; explicit agent/model settings take precedence |
| Stability           | Graduated from Labs; Codex Code Mode is a separate harness surface               |
| Target surface      | generic OpenClaw agent runs                                                      |
| Security posture    | Node is trusted host execution; QuickJS provides hardened guest isolation        |
| User-facing promise | enabling code mode never silently falls back to broad direct tool exposure       |

## Scope

Code Mode owns the model-facing orchestration shape for a prepared run: the
visible control and direct tools, the hidden catalog, executor selection, host
callbacks for search/describe/call and session storage, suspended-program
state, limits, and telemetry for nested calls. It does not own model selection,
channel behavior, auth, tool policy, or tool implementations.

Out of scope: provider-native remote code execution, shell semantics, changes to
tool authorization, persistent user scripts, and package, file, network, or
module access in guest code. Provider-owned tools such as remote Python
sandboxes are separate; see [Code execution](/tools/code-execution).

## Terms

- **Code mode**: the runtime mode that hides catalog-compatible tools and
  exposes `exec`, `wait`, plus required direct-only tools.
- **Executor**: the component that evaluates JavaScript and owns its
  continuation. Node is built in; QuickJS is a bundled plugin.
- **Guest runtime**: the Node VM context or QuickJS-WASI VM running model code.
- **Host bridge**: the JSON-only callback surface from guest code into OpenClaw.
- **Catalog**: the run-scoped list of effective tools after policy, plugin,
  MCP, and client-tool resolution.
- **Nested tool call**: a tool call made from guest code through the bridge.
- **Snapshot**: serialized QuickJS-WASI VM state used to resume with `wait`.
- **Continuation**: the state of a suspended cell. Node keeps a live worker
  context; QuickJS keeps a snapshot.

## Nested tool execution

Every nested call re-enters OpenClaw with the active agent, session, sender and
channel context, sandbox and approval policy, `before_tool_call` hooks, abort
signal, streaming updates where available, and trajectory/audit events.

The reply watchdog honors each tool's own deadline, so a silent command can
reach its exec timeout and return the error to guest code. Commands without a
timeout keep the 900-second quiet window. When the watchdog stops a turn during
a bridge wait, the Code Mode entry in `pendingTools` lists up to three
outstanding operations in `awaiting`:

| Field            | Values                                                                         |
| ---------------- | ------------------------------------------------------------------------------ |
| `kind`           | `"bridge"` or, for nested local and sandbox exec, `"exec"`                     |
| `method`         | Bridge method (bridge entries)                                                 |
| `phase`          | `"preparing"` (before spawn, including approval) or `"running"` (exec entries) |
| `deadlineSource` | `"default"`, `"explicit"`, or `"none"` (exec entries)                          |
| `deadlineAtMs`   | Deadline, or `null` when unpublished                                           |
| `elapsedMs`      | Time spent waiting                                                             |

Each pending tool also reports `explicitDeadline`. The diagnostic records no
arguments, results, paths, or guest content.

Completed nested calls are saved as display-only activity under their parent
call and survive history reloads. Provider replay contains only real model
calls. If a `before_message_write` hook suppresses a nested activity row,
finalization and agent-end hooks omit it too, but the tool still ran. Starts and
partial updates are not persisted.

Thrown tool errors are catchable; returned values may also report failure. An
uncaught error makes `exec` or `wait` return a failed result, and the agent can
continue. A rejected program cancels its remaining bridge calls; successful
programs drain every dispatched call. Cancellation does not undo completed
actions; follow the
[tool-error guidance](/tools/code-mode/quickstart#recover-from-tool-errors).
Network-controlled output keeps its untrusted-content wrapping.

A suspended cell is parked: its pending calls keep running so `wait` can deliver
their results. A rejected program, canceled cell, expired continuation, or closed
catalog aborts pending calls. Tools must honor their abort signal to stop work.

Nested calls honor each tool's `executionMode`. A `"sequential"` tool waits for
earlier catalog calls and blocks later ones until its result is accepted;
parallel-capable calls can overlap. Scheduling is shared across cells of the
same run catalog.

`maxPendingToolCalls` caps in-flight bridge requests, not the size of a
`Promise.all` batch. Extra calls and timers wait in the guest, up to 128 queued
ordinary requests. [Swarm](/tools/swarm) launches, notes, and result waits do
not count toward this queue. A queued timer's delay starts when it gets a slot,
and `clearTimeout` removes it. Exceeding the queue fails the cell with
`invalid_input` and guidance to await smaller batches; no calls from that batch
start, but earlier calls may already have run.

## Run and snapshot lifecycle

Prepared catalogs and their rendered prompts are shared across runs when the
tool definitions match, so unchanged inputs keep identical prompt bytes. The
process keeps at most 32 prepared catalogs, each up to 1 Mi characters of schema
and key, and 4 Mi characters in total. Executable tools, hooks, abort signals,
counters, and result stores stay with the current run.

Each `exec` starts a fresh JavaScript context; `wait` continues the original
cell. Runs are tracked in memory by `runId` and end as `completed`, `waiting`,
or `failed`.

- A `waiting` result keeps the continuation, pending bridge requests, and
  scope (agent run id, session id/key) until `wait` resumes it or it expires.
  Canceling the active `exec`/`wait`, the parent run, or its catalog cancels the
  cell and its pending calls.
- Expired, wrong-session, wrong-run, unknown, and already-resuming `runId`
  values return `failed` with `code: "invalid_input"` and a message such as
  `code mode run is unavailable or expired.` or `code mode run belongs to a
  different session.`.
- A continuation is released when it settles or the Gateway shuts down.
  Continuations do not survive a restart; committed session-store values do.
- At most 64 runs can be suspended per process. New suspensions past that fail
  with `too many suspended code mode runs.`. Cells with outer
  `awaitResults: true` do not use a slot.

The executor is fixed for a cell's lifetime. QuickJS checks serialized VM size
against `maxSnapshotBytes` before parking. These limits and `memoryLimitBytes`
are not total Gateway RSS limits. See
[Code Mode executors](/tools/code-mode/executors#understand-waits-and-limits).

`results.save(value)` references live as long as the admitted catalog: at most
64 entries within `min(memoryLimitBytes, maxSnapshotBytes)` encoded bytes
(10 MiB by default), separate from the cell inbox. Capacity errors keep existing
entries. Interactive cells also save oversized final JSON automatically; if
that fails, the result stays a successful partial result with the reason.
Headless execution never saves automatically. Catalog teardown, replacement,
restriction, and run abort clear saved data; appended client tools do not.
References are data snapshots, never execution authority, and expire when the
reply ends.

### Session-store persistence

`store` and `load` use the same host bridge under both executors. Pending writes
survive `wait` under both executors. When a cell settles `completed`, its
non-empty write set is appended to the session transcript as one `custom` entry
of type `openclaw.code-mode-store`, recording sets, deletes, and per-key
network-content provenance. Other outcomes discard the writes. If the append
fails, the completed result carries a warning.

The transcript is the only storage. Loads read the branch ending at the
session's current leaf, so values follow branch ancestry, survive compaction,
and exclude other branches. Entries stay outside model context. Loading a
network-derived value keeps the untrusted-content wrapper in the receiving
cell. See the [guest store contract](/tools/code-mode/guest-api#session-store)
for limits.

## QuickJS-WASI runtime

The bundled `code-mode-quickjs` plugin owns the `quickjs-wasi` dependency and
worker. Selecting Node does not load the WASM runtime. QuickJS creates one
isolated VM per run or resume, sets memory and interrupt limits, snapshots
suspended state, and restores it for `wait`. It runs in a Node.js worker thread;
its interrupt handler enforces the wall-clock timeout even if guest code loops
forever.

## Node runtime

The Node executor evaluates each cell in a fresh `node:vm` context in a worker
thread, using the same JSON tool bridge as QuickJS. Suspension keeps the worker,
context, and pending promises; `wait` continues without replaying the source.
Warm-worker reuse, limits, and retirement are covered in
[Code Mode executors](/tools/code-mode/executors#understand-waits-and-limits).
Neither a worker thread nor `node:vm` is an operating-system security boundary.

## TypeScript

TypeScript-style signatures describe tool inputs and outputs through the quick
index, catalog handles, and `API.read` declarations. Unknown outputs stay
`unknown`, and declarations do not grant access to more tools.

Cells are plain JavaScript. Code Mode does not compile, strip annotations, or
typecheck. Tool calls still use runtime input and output validation, policy,
and approvals. A later call can fail after earlier calls had effects; follow the
[recovery guidance](/tools/code-mode/quickstart#recover-from-tool-errors).

## Security boundary

Node is the default executor for trusted execution. Its globals and module
guards do not make `node:vm` a security boundary. Model output can be influenced
by prompt injection; choose QuickJS when the guest must be isolated from the
host.

QuickJS runs in a WASM guest with no ambient filesystem, networking,
subprocess, environment, or module access, with engine memory and interrupt
limits, a wall-clock deadline, and bounded snapshots.

Both executors run outside the main event loop, use the same JSON tool bridge,
enforce output and pending-call caps, and release continuations on timeout,
abort, session end, or expiry. Core keeps tool policy, approvals, hooks, and
session ownership. Code Mode and Tool Search control tools are excluded from
the guest catalog. These checks do not contain a Node VM escape, and granting a
powerful tool grants its capabilities to a QuickJS guest too. See
[Code Mode executors](/tools/code-mode/executors).
