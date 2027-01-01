---
summary: "What happens during an agent run: events, hooks, replies, waits, and timeouts"
read_when:
  - You need an exact walkthrough of the agent loop or lifecycle events
  - You want to know why a run ended early, timed out, or sent no reply
title: "Agent loop"
---

The agent loop turns a message into actions and a reply. It builds the context,
calls the model, runs tools, streams output, and saves the transcript.

## Entry points

- Gateway RPC: `agent` and `agent.wait`.
- CLI: `openclaw agent`.

## Run sequence

1. The `agent` RPC checks the params, finds the session (`sessionKey` or `sessionId`), and returns `{ runId, acceptedAt }` immediately.
2. The run picks the model, auth profile, thinking, verbose, and trace settings, and skills.
3. The run waits for its turn in the session and for free global capacity, then calls the model.
4. Progress goes to the `agent` stream: `stream: "tool"`, `stream: "assistant"`, and `stream: "lifecycle"` (`phase: "start" | "finishing" | "end" | "error"`).
5. `agent.wait` waits for a `runId` to finish and returns `{ status: ok|error|timeout, startedAt, endedAt, error? }`.

The wait result also carries the run's `terminalReply` and, when available,
`terminalReceipt`. A receipt with `sourceReplyDelivered: true` confirms that a
final reply reached the external source conversation.

For OpenAI Responses turns, the saved assistant message's `diagnostics` include
an `openai_responses_terminal` entry with `eventType` and `endTurn` (`true`,
`false`, `"absent"`, or `"invalid"`). When the provider sends `end_turn: false`,
the loop asks it for another response.

## Queueing and concurrency

Turns in one session run one at a time. Messaging channels choose a queue mode
(steer, followup, collect, or interrupt). See [Command Queue](/concepts/queue).

Only one Gateway or `openclaw agent --local` process can use a state directory
at a time.

## Session and workspace preparation

OpenClaw creates the workspace if needed, loads skills, and adds
[bootstrap files](/concepts/agent#bootstrap-files-injected) to the system prompt.
Sandboxed runs may use a sandbox workspace instead.

Direct edits to `settings.json` take effect only in a new or reset session.
Config and plugin changes apply to existing sessions too.

## Prompt assembly

The system prompt combines OpenClaw's base prompt, skills, bootstrap context,
and per-run overrides. See [System prompt](/concepts/system-prompt).

The Codex runtime accepts at most 1,048,576 characters of text per turn. In a
larger request, the middle is replaced with a marker. If the run can read files
on the same host, the full request is also saved as an attachment named
`current-request.txt`, and the model is told to read it. The transcript always
keeps the full request. The Gateway logs
`current input oversize: chars=… budget=… action=attached|cut`.

## Hooks

OpenClaw has two in-process hook systems:

- **Internal hooks**: `HOOK.md` scripts for command and lifecycle events such as `command:new`.
- **Plugin hooks**: typed `api.on(...)` handlers, such as `before_tool_call`.

[HTTP webhooks](/automation/cron-jobs#webhooks) are separate: they accept external requests that trigger work.

### Internal hooks (Gateway hooks)

- **`agent:bootstrap`** runs while bootstrap files are built. Use it to add or remove bootstrap files.
- **Command hooks** are `command:new`, `command:reset`, and `command:stop`.

See [Hooks](/automation/hooks) for setup and examples.

### Plugin hooks

| Hook                                                    | Runs                                                                                                                                                                                                                       |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `before_model_resolve`                                  | Before the session loads (no `messages`). Overrides provider/model.                                                                                                                                                        |
| `before_prompt_build`                                   | After session load (with `messages`). Adds `prependContext`, `systemPrompt`, `prependSystemContext`, or `appendSystemContext`, or limits tools on [runtimes that enforce `toolsAllow`](/plugins/hooks/prompt-and-session). |
| `before_agent_reply`                                    | After inline actions, before the LLM call. Can claim the turn and return a synthetic reply or silence it.                                                                                                                  |
| `agent_end`                                             | After completion, with the final message list and run metadata.                                                                                                                                                            |
| `before_compaction` / `after_compaction`                | Around compaction. Observe only.                                                                                                                                                                                           |
| `before_tool_call` / `after_tool_call`                  | Around tool calls. Intercept params/results.                                                                                                                                                                               |
| `before_install`                                        | On staged skill or plugin install material, after the operator install policy.                                                                                                                                             |
| `tool_result_persist`                                   | Before a tool result is written to an OpenClaw transcript. Transforms the result.                                                                                                                                          |
| `message_received` / `message_sending` / `message_sent` | Inbound and outbound messages.                                                                                                                                                                                             |
| `session_start` / `session_end`                         | Session lifecycle boundaries.                                                                                                                                                                                              |
| `gateway_start` / `gateway_stop`                        | Gateway lifecycle events.                                                                                                                                                                                                  |

- In `before_tool_call` and `before_install`, `{ block: true }` stops the action and any lower-priority handlers. `{ block: false }` does nothing.
- In `message_sending`, `{ cancel: true }` stops the message and any lower-priority handlers. `{ cancel: false }` does nothing.
- To control installs from the CLI and updates as well, use `security.installPolicy`, not `before_install`.

See [Plugin hooks](/plugins/hooks) for the hook API and registration.

## Streaming

Assistant text streams as `assistant` events. Block streaming can send partial
replies on `text_end` or `message_end`. Reasoning can stream separately or as
block replies. See [Streaming](/concepts/streaming).

### Reading agent-core SDK events

When you use `runAgentLoop` or subscribe to `Agent` from
`openclaw/plugin-sdk/agent-core`, use `message_start` and `message_update` for
previews. `message_end` remains incremental: an async tool-call fragment reaches
subscribers before the tool starts, and the loop awaits their callbacks.
`Agent.state.messages`, returned messages and `agent_end` keep that order.

For one complete assistant record per provider response, use
the `onResponseCompleted` callback in `Agent` options or `runAgentLoop` config. These separate completion callbacks retain the tool calls and
text without changing incremental delivery. They run after tool settlement, not
at the pre-execution stop point. Host notices such as `tool_repeat_limit` stay on
the lifecycle stream and do not create provider records. Keep tool-result records
too; the SDK puts completed calls before their results for replay. A completion
with `openclawToolTurnEnded: true` stays closed when you reopen it, even if the
provider omitted `endTurn`.

- With [tool-loop recovery](/tools/loop-detection#automatic-recovery), an
  unfinished completion has `endTurn: false`; it is not the final answer.
- `holdForToolSettlement: true` on an update or completion means not to publish
  that text. A later answer can replace it. Don't flush held text on `turn_end`:
  that event ends one model step, not necessarily the run.
- Wait for `agent_end` for the run's message list. Check the outcome before
  publishing: a pause, error, cancellation, or deliberate `NO_REPLY` is not a
  visible answer. A draft with `endTurn: false` stays unfinished even if
  `openclawToolTurnEnded: true` means a terminal tool prevents resuming it.
  Resume a paused recovery on the same agent. A copied transcript alone
  cannot restore the blocked calls or the remaining attempt budget.

For example, a lookup can save “Checking” and later return “Counter B is open.”
Show only the latter as the answer. For Gateway runs, use `agent.wait`'s
`terminalReply` for the reply and `terminalReceipt` for delivery confirmation.

## Tool execution

- Tool start, update, and end events go to the `tool` stream.
- Large tool results and image payloads are trimmed before they are logged or streamed.
- A confirmed final send, reply, thread reply, or poll to the current source conversation can end the run. So can an added reaction with explicit `final: true` on the source message. Progress actions (`final: false`) do not.
- [Steered messages](/concepts/queue-steering) waiting at the same step can share a reply. Others may queue separately. If an earlier request still needs an answer, the run can continue after a reply to a steer.

## Reply shaping

The final reply combines assistant text, optional reasoning, tool summaries
(when verbose is on and allowed), and error text.

**Silence.** A reply that is only `NO_REPLY` sends nothing. Text already
delivered in that turn stays. Subagents, Control UI chat, and other internal
sessions that need a result cannot end this way. See
[Silent replies](/concepts/messages#silent-replies).

**Group messages without a mention.** With Decision assistance and a
[Decision Model](/concepts/decision-models#group-participation) configured, the
agent can record a message without replying to it.

**Empty replies.** If the model finishes without an answer, OpenClaw asks once
more for an answer from the finished tool results. It does not repeat the tools.
If that fails too, the run is marked failed, and you get a short notice that no
answer was returned. Background runs record the failure without a notice.

**Tool errors.** You see a tool warning when a run ends with a failed tool and
would otherwise send no reply. This is not configurable.

**Untested changes.** In `openclaw agent --local`, subagent, scheduled, and other
background runs, the agent gets one reminder if it changed files after its last
command. The reminder asks it to run its check again or say that the changes are
untested.

## Compaction and retries

Auto-compaction emits `compaction` stream events and can restart the reply. See
[Compaction](/concepts/compaction).

Control UI chat shows retries next to the working indicator, with the attempt
count and retry time. If recovery fails, chat shows one failure notice.
Details of each attempt stay in the transcript.

## Event streams

- `lifecycle`: run start, finish, and error events.
- `assistant`: streamed text from the agent runtime.
- `tool`: streamed tool events from the agent runtime.

After a final lifecycle `end` or `error`, no more lifecycle events arrive for
that run. An error that will be retried does not end the lifecycle. A chat abort
ends immediately with `aborted: true` and the stop reason, such as `rpc`,
`restart`, or `timeout`.

The [audit ledger](/cli/audit) records lifecycle and tool start and end events.
It does not store prompts, messages, tool arguments, tool results, or raw errors.

## Chat channel handling

Assistant text arrives as chat `delta` messages. A run ends with a chat `final`,
`error`, or `aborted` message:

- Cancellation and timeouts end the chat immediately, even when the runtime reports `phase: "error"`.
- After an error that can be retried, chat waits 15 seconds for a fallback or restart. `executionSettled: true` means that all attempts are finished.
- After chat `final`, a client can request compaction, fork, or rewind. If another turn is running, the request returns an active-run error.

## Timeouts

If `agent.wait` reaches its deadline, it returns only `runId` and
`status: "timeout"`. The run continues, so you can wait on the same `runId`
again. Some results carry more detail:

- `timeoutPhase: "gateway_draining"`: the Gateway is shutting down.
- `status: "pending"`, `timeoutPhase: "queue"`, `providerStarted: false`: the chat turn is still queued.

| Timeout                                          | Default                                | Notes                                                                                                                                                      |
| ------------------------------------------------ | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent.wait`                                     | 30s                                    | Stops only the wait. The `timeoutMs` param overrides it.                                                                                                   |
| Agent runtime (`agents.defaults.timeoutSeconds`) | 172800s (48h)                          | Limit for each model attempt. Each fallback gets a new limit, so the whole run can take longer. `0` removes it; idle timeouts still apply.                 |
| CLI backend no-output watchdog                   | set by the backend plugin              | Stops a CLI run that produces no output.                                                                                                                   |
| Isolated cron turn                               | set by cron                            | One limit for the whole run, including fallbacks.                                                                                                          |
| Model idle timeout                               | Cloud 120s; self-hosted 300s           | Stops a model request when no response data arrives.                                                                                                       |
| Provider HTTP request timeout                    | `models.providers.<id>.timeoutSeconds` | Covers the whole request and the stream idle limit. Raise it for slow local providers such as Ollama, and keep the agent runtime timeout at least as high. |

Model idle timeout details:

- `models.providers.<id>.timeoutSeconds` sets the wait for the first data and for each gap. A lower agent or run timeout still applies.
- A stream that sends data but makes no real progress stops after twice the idle time. For Responses this is 15 minutes, or the idle time if longer.
- With an explicit cron timeout, cloud models stop after at most 60s of silence, so that fallbacks have time to run.
- Cron runs on loopback or private addresses have no default idle limit.

Other behavior:

- Cancelling a run also stops its fallbacks.
- Waiting for an approval does not count toward the agent runtime timeout. Waiting for an `ask_user` answer does.
- Completed tool results stay in the transcript after a timeout.
- `timeoutPhase: "tool_execution"` means that the tool may or may not have finished. Check the current state before you repeat the operation.

These idle and HTTP limits apply to the built-in runtime. For Codex, see
[Codex timeouts](/plugins/codex-harness/timeouts#timeouts).

### Stuck session diagnostics

With diagnostics on, a session that has been `processing` for two minutes without
progress is reported as one of these:

| Event                  | Meaning                                                                                             |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| `session.long_running` | A run, model call, or tool call is still active. Quiet Codex waits use reason `runtime_owned_wait`. |
| `session.stalled`      | Work is active but has made no recent progress.                                                     |
| `session.stuck`        | The session is marked busy but nothing is running. OpenClaw can recover it.                         |

Stalled runs are stopped even when diagnostics are off, after at least 5 minutes
and 3x the warning threshold. Waiting for a person, capacity, a tool, or a retry
does not count as a stall.

The watchdog allows one warning interval beyond the request guard's deadline for
retry or fallback. Completed requests keep this margin for cleanup and retry
admission, including output-limit continuations. Repeated cleanup cannot extend
it.

When a retry wait completes, the watchdog allows one warning interval to
dispatch the next request. That interval starts no later than the end of the
original retry allowance. Canceled waits grant no extra time. Explicit execution
deadlines still apply.

## Where things can end early

- Agent timeout
- Cancellation
- Gateway disconnect or RPC timeout

An `agent.wait` timeout does not stop the agent.

## Related

- [Tools](/tools) - available agent tools
- [Hooks](/automation/hooks) - event-driven scripts triggered by agent lifecycle events
- [Compaction](/concepts/compaction) - how long conversations are summarized
- [Exec Approvals](/tools/exec-approvals) - approval gates for shell commands
- [Thinking](/tools/thinking) - thinking/reasoning level configuration
- [Agent runtimes](/concepts/agent-runtimes) - alternate harness runtimes that drive this loop
- [Session controller](/concepts/session-controller) - how sessions schedule work
