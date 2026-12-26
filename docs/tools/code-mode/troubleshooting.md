---
summary: "Code Mode error codes, telemetry fields, and the debug environment variables"
title: "Code Mode troubleshooting"
read_when:
  - A Code Mode run failed and you need the error code meaning
  - You are reading Code Mode telemetry or trajectory output
  - You need the debug environment variables for a Code Mode session
---

## Error codes

| Code                      | Meaning and fix                                                                                                                                                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_input`           | The input was not accepted: bad `exec` or `wait` arguments, a JavaScript syntax error, `import` or `require`, an unknown or expired `runId`, bad tool arguments, too many suspended runs, or a session-store key or size limit. The message says which. |
| `runtime_unavailable`     | The executor could not load, stopped, or ran out of memory. Check `tools.codeMode.executor` and plugin policy; `quickjs` needs the bundled `code-mode-quickjs` plugin. If it ran out of memory, paginate or keep less data.                             |
| `aborted`                 | The `exec` or `wait` was cancelled. You cannot continue the `runId`.                                                                                                                                                                                    |
| `timeout`                 | The time limit was reached.                                                                                                                                                                                                                             |
| `output_limit_exceeded`   | The result could not be shortened to fit. Return less data.                                                                                                                                                                                             |
| `snapshot_limit_exceeded` | A suspended QuickJS cell was larger than `maxSnapshotBytes`.                                                                                                                                                                                            |
| `internal_error`          | Any other uncaught tool failure.                                                                                                                                                                                                                        |

`failurePhase` shows where the error came from: `"input"` (rejected before it ran), `"bridge"` (an
uncaught tool error), or `"guest"` (an error in the program itself).

<Warning>
If `bridgeDispatchStarted` is `true`, tools may have run. Check the destination before you repeat a send or
another change. A failed `exec` does not prove that a message was not delivered.
</Warning>

OpenClaw never repeats a failed program. Correct the source and submit a new `exec`.

**`too many suspended code mode runs`:** continue an existing `runId` with `wait`, or submit an `exec` with
`awaitResults: true` that polls the `sessionId` of the running process. Do not start the work again.

## Telemetry

The `telemetry` of each result shows the catalog size by source, the number of search, describe, and call
operations, and the control tool names. The model does not see it.

Run metadata (`meta.agentMeta` in `openclaw agent --json`, also on the
`agent exec --json` envelope) adds:

| Field             | Meaning                                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `codeModeEngaged` | `true` only when OpenClaw Code Mode was active in the run. Always `false` for Codex.                                           |
| `assistantTurns`  | Number of model turns in the run.                                                                                              |
| `bridgeCalls`     | Number of `{ search, describe, call }` operations. `meta.toolSummary.calls` already includes some of them; do not add the two. |
| `costUsd`         | Estimated cost in USD. Omitted when the model has no price data.                                                               |

Telemetry does not include secrets.

## Debugging

Code Mode failures are logged under `agents/code-mode`, without message or tool content. You do not need a
debug flag. Program errors and inner-tool exceptions are warnings; worker and infrastructure failures are
errors. Line numbers in `openclaw-code-mode:user.js` refer to the submitted JavaScript.

If the same tool call keeps repeating, see
[tool loop detection](/tools/loop-detection#how-it-works).

To see what is sent to the model, start the Gateway with these variables:

```bash
OPENCLAW_DEBUG_CODE_MODE=1 \
OPENCLAW_DEBUG_MODEL_TRANSPORT=1 \
OPENCLAW_DEBUG_MODEL_PAYLOAD=tools \
OPENCLAW_DEBUG_SSE=events \
openclaw gateway
```

| Variable                         | Values                                                                                                         |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `OPENCLAW_DEBUG_CODE_MODE`       | `1`: log Code Mode decisions                                                                                   |
| `OPENCLAW_DEBUG_MODEL_TRANSPORT` | `1`: log model requests                                                                                        |
| `OPENCLAW_DEBUG_MODEL_PAYLOAD`   | `tools`: tool names. `full-redacted`: also the request shape. Neither logs prompts, messages, or tool content. |
| `OPENCLAW_DEBUG_SSE`             | `events` or `peek`: stream timing, without the content of events                                               |

## Related

- [Code Mode quickstart](/tools/code-mode/quickstart)
- [Code Mode tool surface](/tools/code-mode/tool-surface)
- [Code Mode executors](/tools/code-mode/executors)
