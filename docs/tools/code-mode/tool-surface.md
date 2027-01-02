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

When Code Mode is active, the model sees `exec`, `wait`, the enabled `message` tool, and tools whose
results cannot pass through JSON. All other enabled tools are in the catalog, and only programs can call
them.

## `exec`

`exec` runs one JavaScript program, called a cell. Variables do not carry over between cells. To keep
small values, use the [session store](/tools/code-mode/guest-api#session-store).

Input:

```typescript
type CodeModeExecInput = {
  title?: string;
  code: string;
  awaitResults?: boolean;
};
```

- `code` (required): plain JavaScript. TypeScript syntax, `import`, `require`, and dynamic import are
  rejected.
- `title`: a short purpose, at most 120 characters, shown in the Control UI.
- `awaitResults`: see [Required results](#required-results).
- `command`: alias for `code`, for hooks. If both are set, they must match.
- The retired `language` and `typecheck` fields are rejected with `invalid_input`.

Hook events for this tool have `toolKind: "code_mode_exec"` and `toolInputKind: "javascript"`, so policies
can tell it apart from the shell `exec` tool.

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

- `completed`: the program finished. If it called a tool but returned nothing, check what the tool did
  before you retry.
- `waiting`: the program called `yield_control(...)`, or a tool did not finish in time. Continue with
  `wait` and the `runId`.
- `failed`: the model sees
  `exec failed (<code>, <phase> phase, no tools ran|tools may have run): <error>`. Syntax errors name
  the line and column.

While an operator decides on an approval in a chat channel, the call stays open and the time budget
pauses.

A shell `exec` inside a cell waits for most of the remaining time (`tools.codeMode.timeoutMs`, 10 seconds
by default). After that, it returns a process handle and continues in the background.

A cell can return `completed` while shell commands are still running. One entry in `warnings` gives the
number of running sessions and the first three `sessionId` values. It excludes commands launched as
detached services with `background: true` after any `before_tool_call` changes.

Do not rerun those commands. If the native `process` tool is available, use `poll` or `log` with each
`sessionId` to check the results. If more than three sessions are running, use `process list` to see the rest.

A Gateway restart ends the cell. OpenClaw does not run it again; the agent checks the transcript and the
current state first. See [Restart recovery](/gateway/restart-recovery).

### Required results

Set `awaitResults: true` when the task cannot continue without the results. The call then stays open until
the tools finish, without `wait` calls from the model. Waiting for tools does not use the time budget, but
computation does.

- If you send a new message while the cell waits for a shell command, it can return `waiting` with
  `reason: "steering"`. The command keeps running, and `wait` collects its result.
- A shell command that still runs after two minutes returns a process handle. Do not start the command
  again.
- `yield_control` does not work in such a cell.
- A cell also becomes required when it calls shell `exec` or `agents_wait` with `awaitResults: true`,
  `ask_user`, or `secrets` with `action: "request"`. This keeps a question open instead of cancelling it
  at the end of the turn.
- For sub-agents, use `await agents.run(...)` or `agents_wait({ids, awaitResults: true})`. Sub-agents that
  announce their result still need `sessions_yield`.

### Source in session history

<Warning>
Source code, tool arguments, and returned text are stored in session history without masking secrets.
`logging.redactPatterns` applies only to logs.
</Warning>

## `wait`

`wait` continues a suspended Code Mode cell.

```typescript
type CodeModeWaitInput = {
  runId: string;
};
```

The result has the same shape as for `exec`. `wait` continues the program where it stopped and does not
repeat tool calls.

`wait` returns `failed` when:

- the `runId` is unknown or expired, or belongs to another run or session
- another `wait` for the same `runId` is in progress; use that result
- the executor cannot continue, for example because its worker stopped
- a QuickJS cell is larger than `maxSnapshotBytes`

A cell expires after `snapshotTtlSeconds` without a `wait`. Each `waiting` result restarts that time. At
most 64 cells can be suspended at once.

An expired `runId` does not mean that nothing happened. Check earlier results before you continue, and do
not repeat the operation.

A shell `sessionId` is not a `runId`. Poll it with the `process` tool and `action: "poll"` in a new `exec`.

## Tool catalog

The catalog contains all tools that tool policy allows: OpenClaw, plugin, MCP, and client tools.
`catalog.search(...)` searches all of them. `catalog.all()` lists all except MCP tools, which you call
through the `MCP` namespace.

If two tools have the same name, the same one wins as without Code Mode.

## Tool Search interaction

When Code Mode is on, `tool_search`, `tool_describe`, and `dispatch_action` are not available in that run.
Programs use `catalog.search(...)` and `describe()` instead. See [Tool Search](/tools/tool-search).

## Tool names and collisions

Inside a program:

- A tool keeps its name if that is a valid JavaScript name, such as `web_search(...)`.
- Invalid characters become `_`, so `llm-task` becomes `llm_task`. A name with an invalid first character
  gets the prefix `tool_`.
- Reserved words and duplicate names get a short suffix. Check the name in the prompt or with
  `catalog.search(...)`.
- Tools never replace the built-in names `catalog`, `MCP`, `API`, `nodes`, `skills`, `namespaces`,
  `results`, `store`, `load`, the output and timer functions, or the Swarm globals.
- `exec(...)` in a program is the shell tool. Code Mode's own `exec` cannot be called from a program.

## Related

- [Code Mode guest API](/tools/code-mode/guest-api)
- [Code Mode output](/tools/code-mode/output)
- [Code Mode troubleshooting](/tools/code-mode/troubleshooting)
