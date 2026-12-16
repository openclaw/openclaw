---
summary: "Code Mode error codes, telemetry fields, and the debug environment variables"
title: "Code Mode troubleshooting"
read_when:
  - A Code Mode run failed and you need the error code meaning
  - You are reading Code Mode telemetry or trajectory output
  - You need the debug environment variables for a Code Mode session
---

## Error codes

```typescript
type CodeModeErrorCode =
  | "invalid_input"
  | "runtime_unavailable"
  | "aborted"
  | "timeout"
  | "output_limit_exceeded"
  | "snapshot_limit_exceeded"
  | "internal_error";
```

| Code                      | Meaning                                                                                                                                                                                                                                                                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_input`           | Bad `exec`/`wait` arguments (including retired `language` and `typecheck`), module access, JavaScript syntax errors, unknown/expired/wrong-scope `runId`, too many suspended runs, an uncaught nested call rejected as invalid input (the error names the bad arguments), or session-store key and capacity errors (`TypeError` or `RangeError`). |
| `runtime_unavailable`     | The executor is unavailable, or its worker failed to start, exited, or ran out of heap. Check `tools.codeMode.executor` and plugin policy; `quickjs` needs the bundled `code-mode-quickjs` runtime, which an explicit deny or disabled entry blocks. OpenClaw never switches executors.                                                           |
| `aborted`                 | The caller cancelled an active `exec` or `wait`. The `runId` cannot be resumed.                                                                                                                                                                                                                                                                   |
| `timeout`                 | An execution deadline was exceeded.                                                                                                                                                                                                                                                                                                               |
| `output_limit_exceeded`   | A result could not be serialized into the bounded projection. Ordinary oversized results are truncated and stay successful.                                                                                                                                                                                                                       |
| `snapshot_limit_exceeded` | A QuickJS checkpoint exceeded `maxSnapshotBytes`.                                                                                                                                                                                                                                                                                                 |
| `internal_error`          | Any other uncaught tool failure.                                                                                                                                                                                                                                                                                                                  |

Codes the guest assigns to `error.code` never change the terminal code.

Syntax errors are rejected before any nested tool runs, with a one-based line
and column. Correct the source and submit a new `exec`; OpenClaw does not
repair or replay it. Exceptions thrown by valid code, including `SyntaxError`,
are runtime failures. Errors reach the guest as plain data, not host `Error`
objects.

`failurePhase` shows where the terminal error came from:

- `"input"`: input validation, such as rejected JavaScript.
- `"bridge"`: an uncaught rejected tool call, including a rethrown original
  tool error after `wait`.
- `"guest"`: a new JavaScript error, including after a caught tool rejection.

Guest code cannot forge bridge failures. When `bridgeDispatchStarted` is
`true`, check the destination before repeating a send or other state change. A
failed `exec` does not prove that a message was not delivered.

If a new cell fails with `too many suspended code mode runs`, the earlier work
has not necessarily failed. Resume an existing `runId` with `wait`, or submit a
new `exec` with `awaitResults: true` that polls the original process
`sessionId`; such cells need no suspended-run slot. Do not relaunch the
workload.

## Telemetry

Each result's `telemetry` (not shown to the model) reports the hidden catalog
size with a breakdown by source (`openclaw`/`mcp`/`client`), cumulative
search/describe/call counts, and the control tool names (`exec` and `wait`).
`counterScope` changes when a catalog is replaced or restored, not when tools
are appended or narrowed. If catalog teardown closes a suspended run while
`wait` observes it, that wait returns `failed` with `code: "aborted"` and the
final telemetry.

Run metadata (`meta.agentMeta` in `openclaw agent --json`, also on the
`agent exec --json` envelope) adds:

| Field             | Meaning                                                                                                                                                                                                                                                                                                                    |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `codeModeEngaged` | `true` only when Code Mode owned the model tool surface. Use it instead of inferring from config or tool names. Bridged harnesses (Copilot) report their resolved gate, so `false` with `tools.codeMode.enabled=true` exposes a no-op. Native harnesses (Codex) always report `false`; Codex's `codeModeOnly` is separate. |
| `assistantTurns`  | Completed assistant/provider round trips in the run.                                                                                                                                                                                                                                                                       |
| `bridgeCalls`     | Cumulative inner bridge counts (`{ search, describe, call }`). Not provider requests. They overlap `meta.toolSummary.calls`; do not add them together.                                                                                                                                                                     |
| `costUsd`         | Estimated USD cost from accumulated usage and the model's cost config, including cache tiers; omitted when the model has no cost data.                                                                                                                                                                                     |

Telemetry never includes secrets, raw environment values, or unredacted tool
inputs beyond the normal trajectory policy.

## Debugging

Guest exceptions, rejected input, and guest deadlines are logged at warning
level under `agents/code-mode`. Worker start or crash failures, bridge
infrastructure failures, and output-contract violations are errors. Records
include a bounded error category and failure kind, plus session, agent-run, Code
Mode run, tool-call, bridge-request, and worker identifiers when available, but
no message or tool content. When a tool rejects input, the warning names its
callable and, for schema errors, the reason and nearest declared field (or
`<root>`). No debug flag is required. File logs keep the raw diagnostic; log
exports apply their normal redaction.

Missing or ambiguous edit anchors are input errors; inspect the file and
correct the edit. Code Mode never retries failed guest code or nested calls,
and earlier actions in the cell may have completed. The
[tool repeat guard](/tools/loop-detection#how-it-works) compares consecutive
tool names and arguments, not results.

Node heap exhaustion reports `runtime_unavailable` with the configured heap
allowance and guidance to paginate or keep less data. Worker termination does
not undo dispatched tools. Worker retirement reason `crash` covers native
errors including heap exhaustion; `gc-thrash` means the GC watchdog retired the
worker.

Failure frames labeled `openclaw-code-mode:user.js` use line numbers from the
submitted JavaScript, including after `wait`. Code Mode does not accept
TypeScript or produce compiler diagnostics.

Use targeted transport logging when Code Mode behaves differently from a normal
tool run:

```bash
OPENCLAW_DEBUG_CODE_MODE=1 \
OPENCLAW_DEBUG_MODEL_TRANSPORT=1 \
OPENCLAW_DEBUG_MODEL_PAYLOAD=tools \
OPENCLAW_DEBUG_SSE=events \
openclaw gateway
```

`OPENCLAW_DEBUG_MODEL_PAYLOAD=full-redacted` logs request shape and the full
tool-name list without prompt, message, or tool content.
`OPENCLAW_DEBUG_SSE=events` or `peek` gives stream timing without SSE event
bodies. Once Code Mode is active, OpenClaw rejects a final provider payload that
does not contain exactly one `exec`, one `wait`, and only approved direct-only
tools.
