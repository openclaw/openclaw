---
summary: "The model-visible exec and wait contracts, the hidden tool catalog, and name collisions"
title: "Code Mode tool surface"
doc-schema-version: 1
read_when:
  - You are reviewing the compact tool contract the model sees
  - You need the exec or wait input and result shapes
  - You need catalog ordering, Tool Search interaction, or collision rules
---

## Model-visible tools

When Code Mode is active, the model sees `exec`, `wait`, the enabled `message`
tool, and any required direct-only tool. `message` stays visible in every reply
delivery mode to keep the tool prefix stable. Every other enabled tool is hidden
and registered in the Code Mode catalog.

Execution-restricted background runs keep the admitted catalog descriptions for
prompt reuse, but their execution permissions apply to every call and restricted
Swarm globals are not installed.

Use `exec` for tool orchestration, data joining, loops, parallel nested calls,
and structured transforms. Use `wait` only when `exec` returns `waiting`.

## `exec`

`exec` starts a cell in a fresh JavaScript context and returns one result.
Variables, functions, and imports never carry over between cells. Use
`await store(key, value)` and `await load(key)` for small JSON values across
cells and turns; see the [session store](/tools/code-mode/guest-api#session-store).
Input code is model-generated and must be treated as hostile.

Input:

```typescript
type CodeModeExecInput = {
  title?: string;
  code: string;
  awaitResults?: boolean;
};
```

Rules:

- `title` is optional. When set, it must be nonblank and at most 120
  characters: a short purpose, usually 3–7 words, such as "Inspect the
  dependency graph", without success claims or secrets. The Control UI shows it
  on the execution row, or "run JavaScript" when omitted.
- `code` is required and must be non-empty.
- `command` is accepted as an alias for hook policies and trusted rewrites (the
  shell exec tool also uses `command`). Blank aliases count as absent. If a hook
  makes one populated alias blank or non-string, both are invalid and execution
  is blocked. When both are non-empty, they must match.
- Write plain JavaScript. TypeScript-only syntax is rejected. Tool signatures
  and `API.read` declarations are documentation for composing calls.
- `API.read(path)` returns `{ path, description, content, bytes }`, not a string;
  use `(await API.read(path)).content`.
- The retired `language` and `typecheck` fields are rejected with
  `invalid_input`. Tool arguments are validated per call; the program is not
  typechecked.
- A Gateway restart ends the Code Mode continuation. The resumed session
  inspects the transcript and current state before running a new cell; it does
  not replay an unfinished cell. See [Restart recovery](/gateway/restart-recovery).
- `exec` rejects `import`, `require`, dynamic import, and module-loader
  patterns, and never calls itself recursively.
- Hook events for the outer Code Mode `exec` carry
  `toolKind: "code_mode_exec"` and `toolInputKind: "javascript"`, so policies
  can tell them apart from the shell `exec` tool.

Result:

```typescript
type CodeModeResult = CodeModeCompletedResult | CodeModeWaitingResult | CodeModeFailedResult;

type CodeModeCompletedResult = {
  status: "completed";
  value: unknown;
  warnings?: string[];
  output?: CodeModeOutput[];
  telemetry: CodeModeTelemetry;
};

type CodeModeWaitingResult = {
  status: "waiting";
  runId: string;
  reason: "pending_tools" | "yield";
  pendingToolCalls?: CodeModePendingToolCall[];
  output?: CodeModeOutput[];
  telemetry: CodeModeTelemetry;
};

type CodeModeFailedResult = {
  status: "failed";
  error: string;
  code?: CodeModeErrorCode;
  output?: CodeModeOutput[];
  telemetry: CodeModeTelemetry;
};
```

`exec` returns `waiting` with a `runId` when the guest calls
`yield_control(...)` or a bridge call has not resolved within the deadline.
Bridge requests (`catalog.search`, `describe()`, tool handles, and namespace
calls including MCP) that resolve within the deadline drain inside the same call,
so a cell awaiting several tools usually completes in one model turn.

Native-channel exec approvals do not return `waiting`. While the operator
decides, OpenClaw pauses both the Code Mode budget and the agent-run budget,
then resumes the original `exec` with its unused budget. If the guest yields
while a sibling call awaits approval, the next `wait` also pauses for that
decision. Paused time never adds execution budget.

A bridged shell `exec` without `yieldMs` or `background: true` waits for the
remaining call budget (`tools.codeMode.timeoutMs`, default 10 s) minus a resume
margin before backgrounding, so short commands return inline. Later calls in a
long cell background sooner and return a process handle.

`exec` returns `completed` only when the guest has no pending work and the final
value is JSON-compatible.

If nested shell `exec` calls backgrounded during the cell without running as a
detached `background: true` service (judged by the launch the shell actually
made, after any `before_tool_call` rewrite) and their processes are still
running when the cell completes, the completed
result adds one `warnings` entry with the count of those shell sessions and the
first three `sessionId` values, so a completion with empty output is not mistaken
for a finished command. The warning always says not to rerun those commands.
When the native `process` tool is callable in the cell, it also says to collect
the sessions with `process` `poll`/`log`, and, when more than three are running,
that `process list` shows the rest.

If a completed cell called a tool but showed no result, check for effects before
retrying; the warning does not mean the tool failed. Return or emit the receipt
with `json()` to make the outcome visible.

Completed and failed `exec` and `wait` results reach the model as plain text. A
failure reads
`exec failed (<code>, <phase> phase, no tools ran|tools may have run): <error>`,
followed by any output produced before it. Syntax errors name the line and
column, show a caret excerpt, and say when the program ends mid-statement. Only
`waiting` results use compact JSON, so the model can read the `runId`. The full
structured result, including `failurePhase`, `bridgeDispatchStarted`, and
telemetry, stays in the tool result `details`. The TUI shows these results as
literal text, so Markdown syntax and URLs do not render.

### Required results

Set `awaitResults: true` when the program's results are required to finish the
current task. The tool call stays open while the VM is parked and resumes when
pending results settle, without model polling. If new steering arrives while
the cell waits only on shell commands or `process` polls, it can return
`status: "waiting"` with `reason: "steering"`; the command keeps running, and
`wait` with that `runId` collects the original result. Completed actions are not
replayed. Failure, Stop, owner replacement, and run and tool deadlines still
end the operation.

`awaitResults` pauses only off-VM tool waiting; guest execution shares the
original allowance. Output, memory, pending-call, and active-cell limits are
unchanged. `yield_control` cannot abandon a required program; finish it or
cancel the run.

Required cells wait for ordinary shell results. If a command that supports
background continuation still runs after two minutes, the shell call returns a
running process handle instead; follow its guidance and do not rerun the
command. `background: true` still detaches servers intentionally. A cell also
becomes required when it calls shell `exec({awaitResults: true, ...})`,
`agents_wait({awaitResults: true, ...})`, native `ask_user`, or
`secrets({action: "request", ...})`, so a pending question is never cancelled
at turn end. These do not enable `tools.exec.notifyOnExit`.

For required collector results, await `agents.run(...)` in a required cell or
call `agents_wait({ids, awaitResults: true})`. Announcing children still use
`sessions_yield`. An accepted background handle is not a terminal result.

### Source in session history

Code Mode executes and stores the original tool input without secret masking.
Source, credential literals, nested tool arguments, and returned text keep their
contents in model context and session history, subject to size and media limits.
`logging.redactPatterns` applies to logs and diagnostics, not stored source.

## `wait`

`wait` continues a suspended Code Mode cell.

```typescript
type CodeModeWaitInput = {
  runId: string;
};
```

Output is the same `CodeModeResult` union as `exec`.

`wait` exists so the model does not hold one long `exec` open while slow,
interactive, or streaming tools finish. Node continues its live context;
QuickJS restores its snapshot. Neither replays tools. QuickJS checkpoints enforce
`maxSnapshotBytes`, so a large heap may complete inline but fail when it must
park.

Continuations are in-memory runtime state scoped to the run and session that
created them, and they expire. Canceling the owning run or tool call, or closing
its catalog, cancels workers and pending work and releases parked
continuations, even if no `wait` follows. An external operation that ignores
cancellation may still finish, but cannot resume the closed cell. See
[Code Mode executors](/tools/code-mode/executors#understand-waits-and-limits).

At most 64 cells per process can be suspended or resuming. A cell with no host
work does not use a slot. `snapshotTtlSeconds` measures idle time while parked;
each new `waiting` result starts a fresh TTL.

`wait` returns `failed` when:

- `runId` is unknown or its continuation expired.
- the caller is not in the same run/session scope.
- a `wait` is already in flight for that `runId`.
- the executor cannot resume (for example, its worker exited or QuickJS restore fails).
- a QuickJS checkpoint would exceed `maxSnapshotBytes`. Ordinary oversized successful output is truncated and remains successful.

An unavailable or expired ID does not mean earlier actions had no effect.
Review earlier results before continuing, and do not replay the original
operation. If another `wait` is already resuming the run, use its result.

A background shell `sessionId` is not a Code Mode `runId`. When the process tool
is available, the diagnostic names its callable so you can poll that shell
session with `action: "poll"` in a new `exec`. Do not launch the command again.

## Tool catalog

The hidden catalog holds tools after policy filtering, in this order: OpenClaw
core tools, bundled plugin tools, external plugin tools, MCP tools, then
client-provided tools for the run.

Catalog ids are opaque host-only identities. They never appear in the prompt,
guest metadata, handle descriptions, or errors.

Each exact tool name has one winner, matching direct-mode precedence: later
client tools win an exact-name shadow, and plugin conflict rules are unchanged.

The catalog omits Code Mode and Tool Search control tools (`exec`, `wait`,
`tool_search`, `tool_describe`, `dispatch_action`) and direct-only tools, which
stay model-visible because their results cannot cross the JSON bridge.

MCP entries share policy, approvals, hooks, telemetry, and transcript handling
with normal tool execution. `catalog.search(...)` searches native and MCP tools
together; MCP matches name their `MCP.<server>.<tool>` path and declaration file
and call through the same namespace. `catalog.all()` lists only native and client
handles. Remote descriptions and schemas stay out of the quick index.

## Tool Search interaction

When Code Mode engages (forced `true` or `"auto"`), it replaces the OpenClaw
Tool Search model surface for that run:

- `tool_search`, `tool_describe`, and `dispatch_action` are not model-visible.
- The guest gets bare async globals and callable search/describe handles for
  native tools, plus on-demand MCP search handles.
- MCP calls use the generated `MCP` namespace directly or through a search
  handle; handle `describe()` returns the exact `$api()` header and schema.
- Nested calls use the same execution path as Tool Search.

See [Tool Search](/tools/tool-search).

## Tool names and collisions

If the shell `exec` tool is enabled, it is hidden from the model and cataloged
like any other tool.

Inside the guest runtime:

- A JavaScript-safe tool name stays exact: `web_search(...)` and
  `sessions_spawn(...)`.
- Invalid identifier characters become `_`; a still-invalid first character
  gets the `tool_` prefix. For example, `llm-task` becomes `llm_task` when that
  name is free.
- Reserved words, specialized globals, and normalized collisions get a stable
  short suffix.
- Exact safe names win their unsuffixed spelling. A tool never overwrites
  `catalog`, `MCP`, `API`, `nodes`, `skills`, `namespaces`, `results`, `store`,
  `load`, output/timer helpers, or optional Swarm globals.
- The shell `exec` tool is callable as the `exec(...)` guest global when policy
  allows it. The Code Mode `exec` is not available inside the guest.
