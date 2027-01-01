---
doc-schema-version: 1
summary: "Native session bindings, the OpenClaw transcript mirror, tool and media result delivery, terminal tool outcomes, and settled-turn finalization"
read_when:
  - You are storing a native session, thread, or resume token
  - You are returning tool, media, or terminal-outcome results
  - You are implementing `finalizeSettledTurn`
title: "Agent harness sessions and results"
sidebarTitle: "Sessions and results"
---

How to bind a native session to an OpenClaw session, mirror its transcript, and return tool, media, and final results. Part of the [Agent harness plugins](/plugins/sdk-agent-harness) reference.

## Native sessions and transcript mirror

A harness can keep a native session id, thread id, or resume token. Store that binding in plugin state, associated with the OpenClaw session, and keep mirroring user-visible assistant and tool output into the OpenClaw transcript. The transcript serves channel-visible history, search and indexing, switching back to the built-in harness, and `/new`, `/reset`, and session deletion.

To check for active execution, call `resolveActiveEmbeddedRunSessionId(sessionKey, target?, { executionStartedOnly: true })` from `openclaw/plugin-sdk/agent-harness-runtime`. Without the option, it also counts queued work.

### Mirror user messages

Use `restorePreparedUserTurnOperationalMetaForRuntime({ runtimeMessage, preparedMessage })` from `openclaw/plugin-sdk/agent-harness-runtime`. It restores operational metadata on user messages and leaves native or hook-rewritten content and non-user messages unchanged.

- Pass a separate, trusted copy of the host-prepared input as `preparedMessage`. Clone `content` and mention metadata before hooks that can change them.
- Human mentions survive only when the whole `content` value exactly matches the copy.
- After the append, pass the committed message, anchor, and actual `{ appended }` result to `userTurnTranscriptRecorder.markRuntimePersisted(...)`. Report `false` for a duplicate history match.

### Reset and deletion hooks

| Hook                                   | Use                                                                                                                                                                                                                              |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reset(...)`                           | In-place session reset. Failures are logged once per harness ID per process.                                                                                                                                                     |
| `withSessionDeletion(params, run)`     | Removal of a session key, including expiry and maintenance. Take your lock on the native session, then call `run`. A new session ID at the same key is a transfer, not a deletion.                                               |
| `withSessionContextReset(params, run)` | Optional. Invalidates a binding after a same-key rewind or branch switch, keeping the key and history. `previousSessionId` is the earlier session, so you can retire a binding not yet transferred. Compaction does not call it. |

Opaque `run({ commit, rollback })` callbacks are deprecated; see [deletion companions](/plugins/sdk-migration/compatibility-policy#harness-deletion-companions).

- Recheck `params.assertCurrent()` after awaited work and immediately before you change native state.
- Cleanup must tolerate an absent session and be safe to retry after a process exit.
- Release subscriptions after `run`. Do not restore bindings after the session transaction committed.
- Post-delete hooks are notifications. Do not use them to remove durable bindings.

### ACPX state directory

ACPX moves sessions from its old `<workspace>/state` default to `<OPENCLAW_STATE_DIR>/acpx` when the new directory is empty and the old one contains only ACPX session records. Mixed directories stay in place. If the move fails, ACPX warns and keeps the old location. Set `plugins.entries.acpx.config.stateDir` to keep a different location; explicit values are never relocated.

### Native child observations

Implement optional `readNativeSubagents(params)` to show native children in the Control UI Subagents panel. A `sessions.describe` read opts in with `includeNativeSubagents: true`.

Return `coverage: "live"`, at most 128 children (`id`, `label`, and observed `status`), and `truncated`, or `undefined` when you cannot observe them. Recheck `params.assertCurrent()` after awaited work. Never start, adopt, or resume execution just to inspect it. Native IDs are for display; they are not session keys or cancellation handles.

### Fresh native thread seeds

`hostCapabilities.prepareBoundedSeed({ assertCurrent, signal, tokenBudget })` is optional and returns a readonly `AgentMessage[]`. Call it after native reuse fails and before you inject history. It can attempt one compaction for omitted history.

`hostCapabilities.findAcpRequest(requestId, signal)` is optional. It finds an earlier ACP request on the current branch, also when a compaction dropped it from the history you read: the saved reply, or the prompt if there is no reply. Without `requestId` it finds the newest entry an ACP turn saved, which can be a tool call or result. It returns `undefined` when nothing matches and rejects while the transcript index is not current. Read the full history then.

- Pass the history allowance as `tokenBudget`. Smaller valid values narrow the budget; larger, invalid, or non-finite values cannot widen it. Restored text and images count.
- Active requests are never trimmed. Preparation rejects if they alone exceed the allowance.
- Pass the binding's current-authority assertion and cancellation signal. Reuse the returned message instances with `prepareContextMedia`.

Bundled Codex and ACPX do not call it on a model switch or eligible fallback; they use the [history after a switch](/concepts/model-failover#history-after-a-switch).

<a id="shared-native-binding-lifecycle" />

### Deprecated binding helpers

`createNativeSessionBindingLifecycle` and its synchronous store view are deprecated, with removal pending. Use `createNativeSessionBindingLifecycleV2`. For the older generation helpers and `resolveNativeSessionBindingWithAuthority`, see the [generation authority migration](/plugins/sdk-migration/compatibility-policy#native-session-generation-authority).

## Tool and media results

Core builds the OpenClaw tool list and passes it into the attempt. When a harness executes a dynamic tool call, return the result through the harness result shape instead of sending channel media yourself.

### Same-turn retry context

Optional `params.continuation` carries recovery context when a transient failure retries the same task. `prompt` is the original request, and `messages` holds the completed attempts in order, including tool calls and results. Do not run those tools again, and do not save the continuation as another user turn. Harnesses that ignore the field recover from the transcript.

### Accepted input after native completion

Optional `AgentHarnessAttemptResult.unconsumedUserInput` is an ordered array of strings for accepted, non-secret human input that the completed native turn did not consume. Include the question and its result so the next attempt can continue the task. Omit it for input already delivered, declined or expired input, and failed or aborted attempts.

For a conversational run with transcript context, core carries this input into another attempt within the original admitted run, without saving a second user turn or granting new permissions. Existing cancellation and execution limits still apply. Preserve a manual step's `ready_to_verify` meaning: the next attempt must verify the step, not assume it succeeded.

Keep completed tool work in the transcript, but do not give an intermediate assistant reply terminal ownership while this continuation is pending. Do not repeat completed effects.

### Result helpers

From `openclaw/plugin-sdk/agent-harness-runtime` unless noted:

| Helper                                        | Use                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readEmbeddedMessageDeliveryFact`             | Read the original result's `details.messageDelivery`. Only settled delivery counts as sent. Dry runs and suppressed sends must not suppress a later reply. Keep partial delivery evidence when the tool also reports an error.                                                                                                                    |
| `isDeliveredMessagingToolResult`              | Messaging tool results without a delivery fact. For core conversation tools, `details.status` `sent` confirms delivery, as do `replied` and `timeout` for `conversations_turn`. `queued`, `suppressed`, and `unknown` do not, even with a message ID. Pass `requirePluginDeliveryId: true` when legacy plugin results need a concrete message ID. |
| `projectPluginMessageDeliveryFact`            | Read legacy result envelopes into the shared delivery shape.                                                                                                                                                                                                                                                                                      |
| `extractMessagingToolSourceReplyPayload`      | Keep attachment metadata and the transcript owner's confirmation.                                                                                                                                                                                                                                                                                 |
| `sanitizeToolResult`                          | Present results with the shared size and image rules. It does not mask secrets, and `logging.redactPatterns` does not apply to tool or transcript content.                                                                                                                                                                                        |
| `inferToolMetaFromArgs`                       | Compact, lossy display metadata, or `undefined`. Array values deeper than 64 levels are omitted. Keep the original arguments for validation and execution.                                                                                                                                                                                        |
| `isDeliveredMessagingToolSendToCurrentSource` | Compare source routes.                                                                                                                                                                                                                                                                                                                            |

If your runtime calls `sessions_spawn`, return each accepted result in `acceptedSessionSpawns`, so recovery does not start the child session again.

Pass tool arguments unchanged to execution and event consumers. `sanitizeToolArgs` has been removed.

Set `AgentHarnessAttemptResult.hostOwnedToolMediaUrls` only for native artifacts that the trusted harness runtime created and persisted itself. Every entry must also appear in `toolMediaUrls`. Never include model-selected dynamic-tool or OpenClaw-tool media. On `message_tool_only` routes, these artifacts survive source-reply suppression; send policy and ambient-room admission still apply.

## Harness delivery defaults

Set `deliveryDefaults.visibleReplies` to `"automatic"` or `"message_tool"` when a harness needs a default visible-reply policy. Explicit message config takes precedence.

The deprecated `sourceVisibleReplies` field still works for published harness plugins, including July 2026 versions of `@openclaw/codex`. `visibleReplies` wins when both are present. Migrate to it.

## Terminal tool outcomes

A harness that runs tools must call `AgentHarnessAttemptParams.observeToolTerminal` when each tool finishes, before the attempt result is finalized. The type marks it optional, but without these reports OpenClaw can miss a failed change.

- Pass the protocol call id when one exists, the standard tool name, and the arguments that reached the tool after preparation or hook rewrites.
- Pass the original host tool result or thrown error as `result`.
- Set `executionStarted: false` when validation, approval, or another guard stopped the call. If dispatch may have happened, report `true`.
- Report `outcome: "success"` or `outcome: "failure"` with the structured failure fields from the runtime. Do not infer failure from display text.
- Use `nativeMutation` only for native tools without an OpenClaw tool definition, with protocol-owned mutation and replay facts.

The callback returns the recorded resolution. Carry its `lastToolError` into `AgentHarnessAttemptResult` and use its execution, arguments, and side-effect facts instead of deriving your own. An unresolved mutating failure clears only after the matching action succeeds.

## Settled tool finalization

OpenClaw may need one final visible answer when every tool call completed but the native turn ended without assistant text. Opt in with `finalizeSettledTurn({ attempt, settledAttempt })`. Without it, OpenClaw reports the incomplete-turn error.

The callback must:

- use either the exact restricted native transcript or a complete application
  transcript frozen through the settled tool-result boundary;
- expose no tools, permission-grant or user-input capabilities, native execution
  hooks, agents, skills, memory, scheduling, extensions, or remote control;
- send only the host-provided finalization prompt; and
- refuse to run if its selected transcript/isolation strategy cannot enforce
  those restrictions.

Do not implement it by calling `runAttempt` with a best-effort `disableTools` hint.

Return `AgentHarnessSettledTurnFinalizationResult`: the completed assistant message, finalization-call usage, transcript-ownership metadata, and diagnostic trace. Unknown fields and assistant tool calls are rejected. If you reuse your full attempt engine, call `projectSettledTurnFinalizationAttemptResult(...)` before returning; you must still remove the native capabilities yourself.

OpenClaw calls it once. A failure ends the run with the incomplete-turn warning, without model fallback or compaction. Prompt, LLM, and `agent_end` plugin hooks do not run for this call.

After a `length` stop, the prompt asks the model to say what it did not finish, and OpenClaw warns the user. The run is still recorded as an `incomplete_turn` failure, so CLI exits, HTTP/ACP results, and scheduled tasks show it.

### Projection-backed harnesses

If your harness does not resume one restricted native session, capture the active branch after the turn is mirrored. Confirm that the current prompt and every current tool call and result are present. A turn with `suppressNextUserMessagePersistence` and no `userTurnTranscriptRecorder` has no prompt row; its evidence starts at the first mirrored row.

Put the frozen evidence on `settledAttempt.settledTurnFinalizationContext`:

| Value                                           | Meaning                                                                                                                                                      |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `source: "openclaw-transcript"` with `messages` | The complete application transcript through the boundary.                                                                                                    |
| `source: "harness"` with `data`                 | An immutable, bounded projection that only the owning harness interprets. The finalizer must verify its own context type.                                    |
| `source: "unavailable"`                         | Safe evidence could not be captured. The finalizer must reject it before any provider or native I/O. Do not use it for authentication or usage-limit errors. |

- Enforce size limits while you acquire messages. Do not keep an open transcript reader in `data`.
- Reject missing, unsupported, ambiguous, or oversized context. Do not truncate messages or drop earlier history.
- Command-only harnesses must keep the attributed assistant tool-call entry in `messagesSnapshot`.

To delay capture, await the optional `attempt.onSettledTurn(settledAttempt, captureContext)` after mirroring and before you release the attempt's binding. Core calls `captureContext` only when it needs the evidence. `captureContext` returns the same context union and must check that the attempt is still active. Do not keep it after the callback.
