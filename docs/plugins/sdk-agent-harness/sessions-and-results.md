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

How a native session binds to an OpenClaw session and mirrors into its transcript, and how tool, media, terminal-outcome, and settled-turn results come back through the attempt result. Part of the [Agent harness plugins](/plugins/sdk-agent-harness) reference.

## Native sessions and transcript mirror

A harness can keep a native session id, thread id, or resume token. Store that binding in plugin state, associated with the OpenClaw session, and keep mirroring user-visible assistant and tool output into the OpenClaw transcript. The transcript serves channel-visible history, search and indexing, switching back to the built-in harness, and `/new`, `/reset`, and session deletion.

`resolveActiveEmbeddedRunSessionId(sessionKey, target?, { executionStartedOnly: true })` from `openclaw/plugin-sdk/agent-harness-runtime` excludes queued admission when you check for active execution. Omit the option to see all active ownership.

### Mirror user messages

Use `restorePreparedUserTurnOperationalMetaForRuntime({ runtimeMessage, preparedMessage })` from `openclaw/plugin-sdk/agent-harness-runtime`. It restores operational metadata on user messages and leaves native or hook-rewritten content and non-user messages unchanged.

- Pass an independent, trusted snapshot of the host-prepared input as `preparedMessage`. Clone `content` and selected-mention metadata before hooks that can mutate them.
- Human mentions survive only when the whole `content` value exactly matches the snapshot.
- After the append, pass its committed message, anchor, and actual `{ appended }` result to `userTurnTranscriptRecorder.markRuntimePersisted(...)`. Report `false` for a duplicate history match. Only `appended: true` can trigger an original-input commit notification.

### Reset and deletion hooks

| Hook                                   | Use                                                                                                                                                                                                                                   |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reset(...)`                           | In-place session reset. Failures are logged once per harness ID per process; later resets still call the hook.                                                                                                                        |
| `withSessionDeletion(params, run)`     | Removal of a session key, including expiry and maintenance. Acquires the native owner's lease, then invokes `run`. A new physical session ID at the same key is a transfer, not a deletion.                                           |
| `withSessionContextReset(params, run)` | Optional. Invalidates a binding after a same-key rewind or branch switch, keeping the key and history. `previousSessionId` is the recorded predecessor, so you can retire a binding not yet transferred. Compaction does not call it. |

For stored bindings, use `createNativeSessionBindingLifecycleV2`. For effects that only run after commit, use `createNativeSessionCommitFinalizer`. Opaque `run({ commit, rollback })` callbacks are deprecated; see [deletion companions](/plugins/sdk-migration/compatibility-policy#harness-deletion-companions).

- Recheck `params.assertCurrent()` after awaited work and immediately before you change native state.
- Cleanup must tolerate an absent session and be safe to retry after a process exit.
- Release subscriptions after `run`. Do not restore bindings after the session transaction committed.
- Post-delete hooks are notifications. Do not use them to remove durable bindings.

### ACPX state directory

ACPX moves sessions from its old `<workspace>/state` default to `<OPENCLAW_STATE_DIR>/acpx` when the new directory is empty and the old one contains only ACPX session records. Mixed directories stay in place. If the move fails, ACPX warns and keeps the old location. Set `plugins.entries.acpx.config.stateDir` to keep a different location; explicit values are never relocated.

### Native child observations

Implement optional `readNativeSubagents(params)` to show native children in the Control UI Subagents panel. A `sessions.describe` read opts in with `includeNativeSubagents: true`.

Return `coverage: "live"`, at most 128 children (`id`, `label`, and observed `status`), and `truncated`, or `undefined` when the observation owner is unavailable. Revalidate `params.assertCurrent()` after awaited work. Bind observations to the exact parent and native connection; never start, adopt, or resume execution just to inspect it. Native IDs are display identities, not session keys or cancellation handles. Completed observations may disappear.

### Fresh native thread seeds

`hostCapabilities.prepareBoundedSeed({ assertCurrent, signal, tokenBudget })` is optional and returns a readonly `AgentMessage[]`. Call it after native reuse fails and before you inject history. It can attempt one compaction for omitted history.

`hostCapabilities.findAcpRequest(requestId, signal)` is optional. It finds an earlier ACP request on the current branch, also when a compaction dropped it from the history you read: the saved reply, or the prompt if there is no reply. Without `requestId` it finds the newest entry an ACP turn saved, which can be a tool call or result. It returns `undefined` when nothing matches and rejects while the transcript index is not current. Read the full history then.

- Pass the history allowance as `tokenBudget`. Smaller valid values narrow the budget; larger, invalid, or non-finite values cannot widen it. Restored text and images count.
- Active requests are never trimmed. Preparation rejects if they alone exceed the allowance.
- Pass the binding's current-authority assertion and cancellation signal. Reuse the returned message instances with `prepareContextMedia`.
- Older version-1 hosts keep their bounded selection, and explicit context engines keep their own projections.

Bundled Codex and ACPX do not call it on a model switch or eligible fallback; they use the [history after a switch](/concepts/model-failover#history-after-a-switch).

## Shared native binding lifecycle

Official harnesses use the JavaScript-only, private `openclaw/plugin-sdk/agent-harness-session-runtime`. It is not a third-party Plugin SDK contract.

| API                                                                                                                                         | Use                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createNativeSessionBindingLifecycleV2`                                                                                                     | Lease acquisition, renewal, and transactional deletion and rollback. Supply a `NativeSessionBindingStateStoreV2` (awaited `lookup`, action-bound `withCurrent`, synchronous `assertLeaseCurrent`), a `workerCodec`, record codec, acquisition/retention policy, errors, and timing. |
| `captureLeaseAssertion(key)` inside `withLease`                                                                                             | Recheck the exact live lease before native requests or transcript writes. Combine it with host authority for normal work.                                                                                                                                                           |
| `retainNativeSessionGenerationAuthority`, `reclaimNativeSessionGenerationWithAuthority`, `resolvePreparedNativeSessionBinding` (await each) | Keep the host generation and predecessor across waits. The resolver awaits `readBinding` and returns `{ binding, authority, release }`. Release in `finally` after terminal cleanup; `authority.withLiveness` borrows the capture for cleanup.                                      |
| `createNativeSessionInitializationOwner`                                                                                                    | Ties binding and upstream-link writes to the exact host creation handle, so rollback removes only those.                                                                                                                                                                            |

Pass host authority through `assertCurrent` and validate the expected generation in `assertRecordCurrent`. Leases coordinate storage and grant no execution authority. Cleanup must reject an expired, replaced, or closed lease. A missing host entry permits an ephemeral session; a failed read cannot authorize a binding.

The old `createNativeSessionBindingLifecycle` and its synchronous store view are deprecated through 2026-12-31 and removed in the first January 2027 stable release. For the older generation helpers and `resolveNativeSessionBindingWithAuthority`, see the [generation authority migration](/plugins/sdk-migration/compatibility-policy#native-session-generation-authority).

## Tool and media results

Core builds the OpenClaw tool list and passes it into the attempt. When a harness executes a dynamic tool call, return the result through the harness result shape instead of sending channel media yourself.

### Same-turn retry context

Optional `params.continuation` carries recovery context when a transient failure retries the same task. `prompt` is the original request, and `messages` holds settled attempt snapshots in order, including completed tool calls and results. Keep the request visible outside bounded history projections and keep completed tool evidence. Do not execute those tools again, and do not persist the continuation as another user turn. Harnesses that ignore the field recover from the transcript.

### Result helpers

From `openclaw/plugin-sdk/agent-harness-runtime` unless noted:

| Helper                                                                                   | Use                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readEmbeddedMessageDeliveryFact`                                                        | Read the original result's `details.messageDelivery`. Only settled delivery counts as sent. Dry runs and suppressed sends must not suppress a later reply. Keep partial delivery evidence when the tool also reports an error.                                                                                                                    |
| `isDeliveredMessagingToolResult`                                                         | Messaging tool results without a delivery fact. For core conversation tools, `details.status` `sent` confirms delivery, as do `replied` and `timeout` for `conversations_turn`. `queued`, `suppressed`, and `unknown` do not, even with a message ID. Pass `requirePluginDeliveryId: true` when legacy plugin results need a concrete message ID. |
| `projectPluginMessageDeliveryFact`                                                       | Read legacy result envelopes into the shared delivery shape.                                                                                                                                                                                                                                                                                      |
| `isDeliveredMessagingToolSendToCurrentSource`                                            | Compare source routes.                                                                                                                                                                                                                                                                                                                            |
| `extractMessagingToolSourceReplyPayload`                                                 | Keep attachment metadata and the transcript owner's confirmation.                                                                                                                                                                                                                                                                                 |
| `sanitizeToolResult`                                                                     | Present results with the shared size and image rules. It does not mask secrets, and `logging.redactPatterns` does not apply to tool or transcript content.                                                                                                                                                                                        |
| `inferToolMetaFromArgs`                                                                  | Compact, lossy display metadata, or `undefined`. Array values deeper than 64 levels are omitted. Keep the original arguments for validation and execution.                                                                                                                                                                                        |
| `normalizeAcceptedSessionSpawnResult` (`openclaw/plugin-sdk/agent-harness-tool-runtime`) | Read successful `sessions_spawn` results from the original result, before middleware. Keep the `AcceptedSessionSpawn` in `acceptedSessionSpawns`, including `expectsCompletionMessage`. Returns `null` for an unaccepted or incomplete receipt.                                                                                                   |

Pass tool arguments unchanged to execution and event consumers; `sanitizeToolArgs` has been removed. Presentation middleware cannot establish new delivery facts.

Set `AgentHarnessAttemptResult.hostOwnedToolMediaUrls` only for native artifacts that the trusted harness runtime created and persisted itself. Every entry must also appear in `toolMediaUrls`. Never include model-selected dynamic-tool or OpenClaw-tool media. On `message_tool_only` routes, these artifacts survive source-reply suppression; send policy and ambient-room admission still apply.

## Harness delivery defaults

Set `deliveryDefaults.visibleReplies` to `"automatic"` or `"message_tool"` when a harness needs a default visible-reply policy. Explicit message config takes precedence.

The deprecated `sourceVisibleReplies` field still works for published harness plugins, including July 2026 versions of `@openclaw/codex`. `visibleReplies` wins when both are present. Migrate to it.

## Terminal tool outcomes

A harness that executes OpenClaw dynamic tools or native tools must call `AgentHarnessAttemptParams.observeToolTerminal` when each tool reaches its terminal outcome, before the attempt result is finalized. The callback is optional only for source compatibility: without reports, OpenClaw can lose a mutating-tool failure across later tool calls.

- Pass the protocol call id when one exists, the standard tool name, and the arguments that reached the tool after preparation or hook rewrites.
- Pass the original host tool result or thrown error as `result`. Serialized fields cannot replace it.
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

Return `AgentHarnessSettledTurnFinalizationResult`: the completed assistant message, finalization-call usage, transcript-ownership metadata, and diagnostic trace. Unknown fields and assistant tool calls are rejected. If you reuse your full attempt engine, call `projectSettledTurnFinalizationAttemptResult(...)` before returning. It rejects failure, tool, delivery, replay, and lifecycle evidence, but does not replace removing the native capabilities.

OpenClaw calls it once, outside the ordinary retry loop. A failure ends the run with the incomplete-turn warning, with no auth rotation, model fallback, or compaction. Finalization skips plugin prompt mutation, `before_agent_run`, LLM input/output, terminal revision, and `agent_end` hooks.

After a `length` stop, the prompt asks the model to say what it did not finish, and OpenClaw warns the user that the summary cannot confirm completion. The run keeps its original stop reason and records an `incomplete_turn` failure, so CLI exits, HTTP/ACP results, and scheduled tasks show the incomplete work.

The built-in runtime omits large tool-result bodies with a notice (`toolResultOverflow: "omit"`) before it drops older messages. The stored transcript is unchanged.

### Projection-backed harnesses

Capture the active branch after the settled turn is mirrored, and prove that the current prompt and every current tool call and result are present. A turn with `suppressNextUserMessagePersistence` and no `userTurnTranscriptRecorder` has no prompt row; its evidence starts at the first mirrored row. Harnesses that resume one restricted native session do not need this.

Put the frozen evidence on `settledAttempt.settledTurnFinalizationContext`:

| Value                                           | Meaning                                                                                                                                                                                                                           |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source: "openclaw-transcript"` with `messages` | The complete application transcript through the boundary.                                                                                                                                                                         |
| `source: "harness"` with `data`                 | An immutable, bounded projection that only the owning harness interprets. The finalizer must verify its own context type.                                                                                                         |
| `source: "unavailable"`                         | Finalization is permitted, but safe evidence could not be captured. The finalizer must reject it before provider or native I/O; core can still use its no-model fallback. Do not use it for authentication or usage-limit errors. |

- Enforce size limits while you acquire messages. Do not keep an open transcript reader in `data`.
- Reject missing, unsupported, ambiguous, or oversized context. Do not truncate messages or drop earlier history.
- Command-only harnesses must keep the attributed assistant tool-call entry in `messagesSnapshot`.

To defer capture, await the optional `attempt.onSettledTurn(settledAttempt, captureContext)` after mirroring and before you release the attempt's binding or model authority. Core calls `captureContext` only when a projection is needed. `captureContext` returns the same context union, must check the original attempt's live authority and cancellation, and must not be kept after the callback. Calls after the attempt closes, aborts, or loses its lifecycle are rejected.
