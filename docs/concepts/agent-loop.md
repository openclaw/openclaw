---
summary: "Agent loop lifecycle, streams, and wait semantics"
read_when:
  - You need an exact walkthrough of the agent loop or lifecycle events
  - You are changing session queueing, writer claims, or transcript write fencing
title: "Agent loop"
---

The agent loop is the serialized, per-session run that turns a message into
actions and a reply: intake, context assembly, model inference, tool
execution, streaming, persistence.

## Entry points

- Gateway RPC: `agent` and `agent.wait`.
- CLI: `openclaw agent`.

## Run sequence

1. The `agent` RPC validates params, resolves the session (`sessionKey`/`sessionId`), saves session metadata, and returns `{ runId, acceptedAt }` immediately.
2. The run resolves the model, auth profile, thinking/verbose/trace defaults, and skills snapshot.
3. The run waits for its turn in the session, then for global capacity, and calls the model.
4. Runtime events go to the `agent` stream: `stream: "tool"`, `stream: "assistant"`, and `stream: "lifecycle"` (`phase: "start" | "finishing" | "end" | "error"`).
5. `agent.wait` waits for the terminal outcome of a `runId` and returns `{ status: ok|error|timeout, startedAt, endedAt, error? }`. After a terminal wait result, a duplicate request can replay that outcome.

The wait result also carries the run's `terminalReply` and, when available,
`terminalReceipt`. A receipt with `sourceReplyDelivered: true` confirms that a
final reply reached the external source conversation.

For embedded OpenAI Responses turns, `response.completed` finishes one model
response. If the provider sends `end_turn: false`, the loop requests another
response, even after a text-only one. Cancellation, host stop decisions, and
intentional tool termination still apply.

Each completed or incomplete Responses response adds an
`openai_responses_terminal` entry to the saved assistant message's
`diagnostics`. It records `eventType` and the provider's `endTurn` signal as
`true`, `false`, `"absent"`, or `"invalid"`. It records only the provider
signal, not whether a host stop or cancellation prevented continuation.

When a provider rejects a malformed tool call, the built-in runner can continue
once from the current transcript. It does not do this when an earlier failure may
have caused side effects, or when tools or asynchronous work are unfinished.

The built-in runner can also turn supported standalone text into a tool call
under the usual tool policy and approvals, or ask the model once for a native
call. Deferred tools always need native dispatch (`dispatch_action` in Tool
Search's `tools` mode). A repeated unexecuted attempt can fail visibly.

## Queueing and concurrency

Turns in one session run one at a time. Messaging channels choose a queue mode (steer/followup/collect/interrupt). See [Command Queue](/concepts/queue).

Each run records a durable writer claim, `activeWriterRunId`, before streaming. Every transcript write supplies `expectedWriterRunId` and is rejected if the claim has changed, so a superseded run cannot commit stale data. The Gateway state-directory lock prevents another Gateway or `openclaw agent --local` process from using the same state directory at the same time.

## Session and workspace preparation

- The workspace is resolved and created. Sandboxed runs may use a sandbox workspace root.
- Skills are loaded (or reused from a snapshot) and added to the environment and prompt.
- Embedded global, plugin, and project settings are prepared once per session. Config or plugin changes, workspace or agent-directory changes, and session reset refresh them. Direct edits to `settings.json` take effect only in a new or reset session.
- Bootstrap/context files are added to the system prompt.
- If a config, plugin, or account change replaces the model runtime while a turn is preparing, the turn prepares again, at most twice. After that it fails with the publication error.

## Prompt assembly

The system prompt combines OpenClaw's base prompt, skills prompt, bootstrap context, and per-run overrides. Model-specific limits and compaction reserve tokens are enforced. See [System prompt](/concepts/system-prompt).

The Codex runtime accepts at most 1,048,576 characters of text per turn. When a request is larger, the model sees its start and end, with a marker in place of the middle:

- When the run may read files on the same host, the complete request is saved as an inbound attachment named `current-request.txt`, and the model is told to search or read it before answering. Smaller models can miss a fact that is only in the attachment.
- Otherwise, such as in a sandbox, a remote workspace or without the `read` tool, only the middle is cut.

The transcript keeps the complete request, and the Gateway logs `current input oversize: chars=… budget=… action=attached|cut`.

## Hooks

OpenClaw has two in-process hook systems:

- **Internal hooks**: `HOOK.md` scripts for command and lifecycle events such as `command:new`.
- **Plugin hooks**: typed `api.on(...)` handlers inside the agent/tool lifecycle and Gateway pipeline, such as `before_tool_call`.

[HTTP webhooks](/automation/cron-jobs#webhooks) are separate: they accept external requests that trigger work.

### Internal hooks (Gateway hooks)

- **`agent:bootstrap`**: runs while building bootstrap files. Use it to add or remove bootstrap context files.
- **Command hooks**: core emits only `command:new`, `command:reset`, and `command:stop`.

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
| `before_install`                                        | After operator install policy, on staged skill/plugin install material, when plugin hooks are loaded in the current process.                                                                                               |
| `tool_result_persist`                                   | Synchronously, before a tool result is written to an OpenClaw-owned transcript. Transforms the result.                                                                                                                     |
| `message_received` / `message_sending` / `message_sent` | Inbound and outbound messages.                                                                                                                                                                                             |
| `session_start` / `session_end`                         | Session lifecycle boundaries.                                                                                                                                                                                              |
| `gateway_start` / `gateway_stop`                        | Gateway lifecycle events.                                                                                                                                                                                                  |

Hook decision rules:

- `before_tool_call` and `before_install`: `{ block: true }` is terminal and stops lower-priority handlers. `{ block: false }` is a no-op and does not clear a prior block.
- `message_sending`: `{ cancel: true }` is terminal and stops lower-priority handlers. `{ cancel: false }` is a no-op and does not clear a prior cancel.
- Use `security.installPolicy`, not `before_install`, for operator-owned install decisions that must cover CLI install and update paths.

See [Plugin hooks](/plugins/hooks) for the hook API and registration. The Codex app-server harness mirrors documented OpenClaw plugin hooks; Codex native hooks are a separate mechanism.

## Streaming

- Assistant text streams as `assistant` events. Block streaming can emit partial replies on `text_end` or `message_end`.
- Reasoning can stream separately or as block replies.
- Serialized XML tool calls, including GLM `arg_key` payloads and `invoke`/`parameter` blocks, are hidden from streamed and final replies. Literal explanations and Markdown code examples stay visible.

See [Streaming](/concepts/streaming) for chunking and block reply behavior.

## Tool execution

Tool arguments are validated against the tool's schema before execution. Values
already accepted by an `anyOf` or `oneOf` branch keep their original type: a string
ID `"00123"` stays a string. Conversion is tried only when no branch accepts the
original value.

- Tool start/update/end events go to the `tool` stream.
- Tool results are sanitized for size and image payloads before logging/emitting.
- Messaging tool sends are tracked to suppress duplicate assistant confirmations.
- A confirmed final send, reply, thread reply, or poll to the current source conversation ends the run loop. So does an added reaction with explicit `final: true` on the current source message. Progress actions (`final: false`), reactions elsewhere, removals, and unconfirmed actions do not.
- A final reply completes only one input. A steered input needs its own answer, and the earlier input still gets its final reply.

## Reply shaping

Final payloads combine assistant text, optional reasoning, inline tool summaries (when verbose and allowed), and assistant error text.

**Silence.** A whole final that trims to uppercase `NO_REPLY` is silent. External direct, group, and channel turns can end this way even when a reply was required. Subagents, private completions, Control UI chat, and other internal result-required sessions need a completed final result. `NO_REPLY` discards anything written this turn that was not sent, but does not retract delivered text. See [Silent replies](/concepts/messages#silent-replies).

**Unmentioned group inputs.** Embedded harnesses with Decision assistance enabled and a configured [Decision Model](/concepts/decision-models#group-participation) assess these before generation. A negative assessment records the input without starting a run.

**Empty finals.** An empty, whitespace-only, or reasoning-only final is not silence:

- If a required-reply turn ends after finished tools without an answer, OpenClaw can make one tool-free finalization pass from the tool results. It does not repeat completed tools. If a tool failed and was never retried successfully, the pass must report the failure.
- If recovery also fails, the run is recorded as failed, and a user request receives a short system notice that no answer was returned. Background and internal turns record the failure without posting the notice.
- Reasoning cut off at the output token limit gets no same-model continuation. A configured fallback model can still be tried when replay is safe.
- Fatal automation failures, including denied execution, remain failures even when finalization produces an answer.

**Tool errors.** A fallback warning appears only when a run ends with a tool failure and the user would otherwise get no reply. This is not configurable. On completed interactive ACP turns, an explicit `NO_REPLY` stays silent after a failed tool.

**Untested changes.** When no one is waiting live (`openclaw agent --local` runs, subagents, scheduled and other background runs), the built-in harness checks whether `write`, `edit` or `apply_patch` changed files after the last shell command that ran to exit. If so, the model gets one hidden notice that lists those files and asks it to re-run its check or say the changes are untested. The notice appears at most once per run, and never when no command ran in the turn. Turns in a chat session never get it, including turns woken by a finished background command or a subagent result, because the person would see the first answer and then a second, corrected one.

**Node worker turns** use the same recovery and the same notices as the Gateway host. Background commands started by a worker turn keep running after it ends. A partial answer cut off at the output limit is kept, followed by a truncation notice. A scheduled worker turn that ends with `NO_REPLY` after an unanswered tool failure still shows the tool warning, unless it delivered a visible message or recorded a meaningful scheduled result.

## Compaction and retries

- Auto-compaction emits `compaction` stream events and can trigger a retry. Buffers and tool summaries reset on retry to avoid duplicate output. See [Compaction](/concepts/compaction).
- In Control UI chat, retry status appears beside the working indicator with its attempt count and retry time. If recovery fails, chat shows one failure notice for the run. Raw diagnostics for each attempt stay in the transcript.
- When an OpenAI Responses request hits its output limit during a tool call, the built-in harness finishes admitted tools and retries from their results. The unfinished call never executes. An empty `length` response continues the same way. Both use the bounded session retry budget. Refusals do not qualify.

## Event streams

- `lifecycle`: run start, finish, and error events.
- `assistant`: streamed text from the agent runtime.
- `tool`: streamed tool events from the agent runtime.

After a definitive lifecycle `end` or `error`, clients receive no later lifecycle
events for that execution. Retryable attempt errors leave the lifecycle open. A
chat abort ends immediately with `aborted: true` and the caller's stop reason (for
example `rpc`, `restart`, or `timeout`).

For completed `chat.send` turns, clients may request compaction, fork, or rewind
as soon as they receive chat `final`. A competing live turn still returns an
active-run error.

The Gateway also records lifecycle and tool start/terminal events in the bounded,
metadata-only [audit ledger](/cli/audit). It does not copy prompts, messages, tool
arguments, tool results, or raw errors.

## Chat channel handling

Assistant text buffers into chat `delta` messages. Terminal lifecycle events
produce chat `final`, `error`, or `aborted` messages:

- Cancellation and timeout events finalize immediately, even when the runtime reports them as `phase: "error"`.
- Retryable errors keep a 15-second grace window for a fallback or restart of the same run. `executionSettled: true` means all attempts are finished and ends that window.
- Cron attempts stay `finishing` across model fallbacks and interim-acknowledgment retries. Later cron persistence or delivery errors do not change the completed execution outcome.
- Chat errors wait until the failure is saved, so an immediate history reload includes it. If saving fails, the Gateway logs the write failure and still delivers the live chat error.

A live snapshot can shorten or clear the current preview without erasing earlier messages.

## Timeouts

When no result is available before an `agent.wait` deadline, the response contains
only `runId` and `status: "timeout"`. The run is not cancelled; wait on the same
`runId` again. A wait interrupted by Gateway shutdown includes
`timeoutPhase: "gateway_draining"`. Known queued chat turns report
`status: "pending"`, `timeoutPhase: "queue"`, and `providerStarted: false`.

| Timeout                                          | Default                                | Notes                                                                                                                                                                                                       |
| ------------------------------------------------ | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent.wait`                                     | 30s                                    | Wait-only; `timeoutMs` param overrides.                                                                                                                                                                     |
| Agent runtime (`agents.defaults.timeoutSeconds`) | 172800s (48h)                          | Elapsed budget for each model attempt. Each configured fallback gets a fresh budget, so the total run can be longer. Progress does not reset it. `0` removes the limit; provider idle timeouts still apply. |
| CLI backend no-output watchdog                   | computed per fresh/resumed CLI run     | Owned by the registered backend plugin. A CLI-internal background task does not outlive its model attempt's timeout.                                                                                        |
| Cron isolated agent turn                         | owned by cron                          | One timer for the whole execution. Fallback does not reset it.                                                                                                                                              |
| Model idle timeout                               | Cloud 120s; self-hosted 300s           | Aborts a model request when no response chunks or recognized SSE comment keepalives arrive. See below.                                                                                                      |
| Provider HTTP request timeout                    | `models.providers.<id>.timeoutSeconds` | Covers connect, headers, body, SDK request timeout, and the stream idle watchdog. Use for slow local/self-hosted providers (for example Ollama). Keep the agent runtime timeout at least as high.           |

Model idle timeout details:

- `models.providers.<id>.timeoutSeconds` sets the first-event and chunk-gap budgets, even for local endpoints with no default gap limit. Lower finite agent or run timeouts still cap each attempt.
- A separate model-progress deadline is twice the idle window. Responses uses 15 minutes, or the idle window when larger. Keepalives, empty deltas, repeated usage or output snapshots, and tool heartbeats do not count as progress. New text, reasoning, tool arguments, and increasing token counts do.
- With an explicit cron run timeout, cloud model stream stalls cap at 60s so fallbacks can run before the cron deadline; local and self-hosted stalls cap at that timeout.
- Cron runs on genuinely local endpoints (loopback/private baseUrl) have no default idle limit. Self-hosted providers on network baseUrls get 300s.

Other timeout behavior:

- User cancellation stops the entire run, including fallback.
- Approval waits pause the attempt budget. An `ask_user` question does not. Compaction can receive one bounded grace period.
- A timed-out turn is a failed turn, even when it produced progress messages or tool media. Completed tool results stay in the transcript.
- A timeout with `timeoutPhase: "tool_execution"` means the tool's outcome is unknown. Inspect current state before repeating the operation. Continuing is a new input, not a replay of the tool.

The model idle and provider HTTP rows describe the built-in OpenClaw model path.
Codex owns its native stream deadlines and network retries; see
[Codex timeouts](/plugins/codex-harness/timeouts#timeouts).

### Stuck session diagnostics

With diagnostics enabled, sessions that stay in `processing` for two minutes with no observed reply, tool, status, block, or ACP progress are classified:

| Event                  | Meaning                                                                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session.long_running` | Active embedded runs, model calls, and tool calls, including silent model calls below the abort threshold. Quiet Codex waits use reason `runtime_owned_wait`. |
| `session.stalled`      | Active work with no recent progress, or a silent model call at or after the abort threshold.                                                                  |
| `session.stuck`        | Recoverable stale session bookkeeping, including idle queued sessions with ownerless model/tool activity.                                                     |

A watchdog stops stalled runs even when diagnostics are disabled. Its threshold is at least 5 minutes and 3x the warning threshold. Waits for human input, capacity, tools, and retries do not count as stalls, and a quiet Codex attempt waiting on native work is not aborted. If cleanup fails, the session stays visibly blocked.

The watchdog allows one warning interval beyond the request guard's deadline for retry or fallback. Completed requests keep this margin for cleanup and retry admission, including output-limit continuations. Repeated cleanup cannot extend it.

When a retry wait completes, the watchdog allows one warning interval to dispatch the next request. That interval starts no later than the end of the original retry allowance. Canceled waits grant no extra time. Explicit execution deadlines still apply.

Code Mode `exec` and `wait` calls count as active tool work until they settle, including `awaitResults: true` calls. A nested collector that never settles can hold its parent until Stop or a configured execution deadline.

## Where things can end early

- Agent timeout (abort)
- AbortSignal (cancel)
- Gateway disconnect or RPC timeout
- `agent.wait` timeout (wait-only, does not stop the agent)

## Related

- [Session controller](/concepts/session-controller) - scheduling ownership and lifecycle invariants
- [Tools](/tools) - available agent tools
- [Hooks](/automation/hooks) - event-driven scripts triggered by agent lifecycle events
- [Compaction](/concepts/compaction) - how long conversations are summarized
- [Exec Approvals](/tools/exec-approvals) - approval gates for shell commands
- [Thinking](/tools/thinking) - thinking/reasoning level configuration
- [Agent runtimes](/concepts/agent-runtimes) - alternate harness runtimes that drive this loop
