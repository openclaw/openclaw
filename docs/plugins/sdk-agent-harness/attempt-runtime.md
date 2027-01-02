---
summary: "Runtime helpers a selected harness calls during and after an attempt: injection, middleware, outcome classification, usage, and agent-end side effects"
read_when:
  - You are accepting steering or queued input during a live run
  - You are transforming tool results before they reach the model
  - You are reporting output tokens or running agent-end side effects
title: "Agent harness attempt runtime"
sidebarTitle: "Attempt runtime"
---

The helpers a harness calls while an attempt is running and as it finalizes. Part of the [Agent harness plugins](/plugins/sdk-agent-harness) reference.

The `openclaw/plugin-sdk/agent-harness-attempt-runtime` and `openclaw/plugin-sdk/agent-harness-tool-runtime` subpaths are private to official plugins. Do not import them from a third-party plugin. The same applies to `file-access-runtime`, used below for staged files.

## Native thinking intent

`AgentHarnessAttemptParamsV3` and `EmbeddedRunAttemptParamsV3` are available from
`openclaw/plugin-sdk/agent-harness-runtime`. Only the native-auth branch allows
omitted `thinkLevel`. Preserve that omission through native start, resume, and
turn requests so the runtime keeps its own settings. A supplied level is explicit
intent, including `"off"`; validate it against the actual native model.

In V1 and V2, `thinkLevel` is always required.

## Guarded active-run injection

A backend that accepts source-bound controls sets `messageInjectionV2` on its
active-run handle. `setActiveEmbeddedRun` from
`openclaw/plugin-sdk/agent-harness-runtime` provides the type.

| Member                                                                     | Required | Use                                 |
| -------------------------------------------------------------------------- | -------- | ----------------------------------- |
| `version: 2`                                                               | Yes      | Contract version.                   |
| `isAvailable()`                                                            | Yes      | Whether the run can take input now. |
| `queueMessage(text, options, assertCurrent, authorityKind)`                | Yes      | Injects one message.                |
| `claimPendingUserInputAnswer(text, options, assertCurrent, authorityKind)` | No       | Answers a pending question.         |
| `cancelPendingUserInput(resolvedBy, assertCurrent, authorityKind)`         | No       | Cancels a pending question.         |

`authorityKind` is `"run"` for ordinary input or `"source-bound"` for input that is
valid only while its source is. Never relabel source-bound input as ordinary input.

- Call `assertCurrent()` after awaited preparation and immediately before you change
  the queue or send to the provider, including before retries.
- If you batch input, keep each item's own assertion. Drop revoked items without
  cancelling the others.
- Call `options.onQueueSettled()` once, after the input commits, is canceled, or is
  finally rejected. `onQueueAccepted(true)` only reports admission. The callback
  accepts optional `(error, closeReason)` arguments; the built-in runner supplies
  its settlement error and steering-close reason. Existing no-argument callbacks
  and backend calls remain supported. Missing arguments do not establish whether
  an input was read or withdrawn. Observing settlement does not request a wait
  for transcript commit.
- If the provider confirms reading later than it receives the input, call
  `options.onInputSubmitted()` once it has the input. A waiting sender then knows it was
  sent, and the next queued input can follow.
- If your runtime cannot check the assertion at the point of dispatch, do not
  implement V2.

Register a session-keyed native run from the host-provided `runAttempt` callback.
A standalone session-keyed call throws `AgentHarnessPreflightError` with code
`SESSION_CONTROLLER_ADMISSION_REQUIRED`; move it into the attempt. This applies to
V1 harnesses too. Do not mark ordinary session work as detached to avoid it.

Pass the resolved agent ID as the fifth `setActiveEmbeddedRun` argument so raw
`global` and `unknown` keys keep their owner. The returned cleanup function clears
only that registration; call it, or pass it as the sixth `clearActiveEmbeddedRun`
argument. A stale registration returns `undefined`.

V1 `messageInjection` still works for ordinary input. Source-bound controls need V2
and are rejected visibly when only V1 is available.

`queueAgentHarnessMessage` returns `true` only when the active turn can take the input
now; it refuses images for a text-only model, for example. It never retries a later
refusal, which `onQueueAccepted(false)` reports. Backends that accept
`waitForTranscriptCommit: true` must set `supportsTranscriptCommitWait`.

Copilot uses V1, so it rejects source-bound steering. Check status, cancel the run, or
start a new request instead.

## Tool-result middleware

Bundled plugins, and installed plugins you explicitly enable, can transform tool
results before the harness feeds them back to the model. Call
`api.registerAgentToolResultMiddleware(...)` and list the target runtime ids in the
manifest's `contracts.agentToolResultMiddleware`. Supported ids are `agentsapi`,
`codex`, and `openclaw`. After a plugin reload or install, changes apply to later runs.

| Option     | Default                       | Purpose                                                                       |
| ---------- | ----------------------------- | ----------------------------------------------------------------------------- |
| `runtimes` | every runtime in the manifest | A subset of the declared runtimes. Empty or undeclared runtimes are rejected. |
| `matcher`  | all tools                     | Non-empty standard OpenClaw tool ids to match.                                |

Each registration keeps its own `runtimes` and `matcher` pair.

`api.registerCodexAppServerExtensionFactory(...)` and
`api.registerEmbeddedExtensionFactory(...)` are removed. See the
[replacement](/plugins/sdk-migration/removed-surfaces#codex-app-server-extension-factories).

In the harness, read `details.messageDelivery.sourceReplyDelivered` from the host
message tool before middleware changes its result, and carry it into the attempt
result. It confirms that the final reply reached the external source.

Two helpers from `openclaw/plugin-sdk/agent-harness-runtime` read message-tool data.
Neither proves delivery or grants local-file trust:

- `extractMessagingToolSourceReplyPayload(result)` returns internal source-reply payloads.
- `collectMessagingMediaUrlsFromRecord(args)` returns attachment references for
  deduplication after a confirmed delivery.

## Reply attachments from a remote workspace

A harness whose files are remote can call the optional
`params.hostCapabilities.prepareReplyMedia` before closing its file transport.
The host applies the sender's read policy and the channel/account byte limit, then
saves the attachment for delivery. If the capability is absent, remote attachments are
unavailable.

| Request                                                                      | Result             | Harness action                                                                                                 |
| ---------------------------------------------------------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------- |
| `kind: "attempt"`, `attempt`                                                 | `preparedMedia`    | Set `attempt.preparedReplyMedia` on the same result object. Core applies it after final answer selection.      |
| `kind: "payload"`, `payload`                                                 | Prepared `payload` | Deliver this copy through `onBlockReply`; keep the persisted message unchanged.                                |
| `kind: "artifact"`, `buffer`, `fileName`, `assertCurrent`, optional `signal` | Prepared `payload` | Use for bytes you already downloaded from the provider. Validate the artifact's session, turn, and path first. |

For `attempt` and `payload` requests:

- Supply `readWorkspaceFile(relativePath, { maxBytes, signal })`. It must enforce the
  byte limit and workspace boundary and honor cancellation. Keep it alive until
  preparation finishes.
- Supply `workspaceRoot` when the remote workspace has a different absolute path.
- Supply `assertCurrent` when native session or transport access can be revoked
  independently of the attempt.

File paths in these replies belong to the remote workspace. A path outside it fails with
a notice, even if the same file exists on the Gateway. HTTP references and `media://`
attachments still work. Missing, denied, and oversized attachments produce the usual
delivery failure notice. Do not rewrite assistant text to insert Gateway file paths.

<a id="shared-attempt-mechanics" />

## Prompt context and hooks

Combine `currentInboundContext` with the current prompt for each message, including on
resumed sessions. Steering has its own `options.currentInboundContext`; do not reuse the
first turn's context. Keep this context out of the original user transcript and question
answers. It is model context, not tool authority.

If the host supplies `spawnWorkspaceGuidance`, check the final callable tools after
applying the harness's exclusions and run policy. Only show it for a callable
`sessions_spawn`. Recheck each turn, retry and fallback. Use request-only context
or a native application context that replaces the previous value when eligibility
changes. Keep it out of session instructions, saved user messages, prompt
projections and steering. It grants no permissions.

If the provider only accepts persisted user messages on resume, omit the hint.
Agents API uses the tool's structured workspace refusal in that case. It keeps
the original session and tool declarations.

`resolveAgentHarnessBeforePromptBuildResult` from
`openclaw/plugin-sdk/agent-harness-runtime` runs prompt hooks:

| Parameter                     | Use                                                                                                                              |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `currentUserMessage`          | The admitted message. A string plus a separate `currentUserMessageId` also works.                                                |
| `messages`                    | History, as an array or an async loader. The loader runs only when a `before_prompt_build` hook needs history.                   |
| `execContext`                 | `toolNames` (a function that returns the callable tool names), `execOverrides`, and `bashElevated`. Adds per-turn exec guidance. |
| `developerInstructions.build` | Callback that receives `toolsAllow` and `hasToolRestrictions`. Apply or reject per-turn tool restrictions here.                  |

An omitted `toolsAllow` or a `*` entry is unrestricted. An empty list, or one without
`*`, is restrictive. Agents API does not enforce hook tool lists.

## Assistant events

`data.itemId` on an assistant event identifies the native text item. If you persist part
of an item while it is still streaming, also set `data.occurrenceId` to an opaque string
for that interval:

- Fix the occurrence before you wait for persistence, and start a new one for later text.
  Keep the item ID and delta text the same.
- After the transcript write succeeds, return the captured IDs in `assistantItemIds`.

Text with neither ID stays live until the turn ends.

If an event's text is exactly the previous item text plus `data.delta`, you can pass the
previous text as `assistantAppendBase`. Send corrections as snapshots with the
replacement flag.

<a id="shared-host-tool-result-facts" />

## Workspace-staged attachments

Attachments can refer to files staged under the prepared workspace. Check them with
`root(workspaceDir)` and `createStagedInputPathMatcher(root)` from
`openclaw/plugin-sdk/file-access-runtime`, then read with
`root.read(relativePath, { maxBytes })`. Use the admitted media facts, not paths taken
from user or model text.

<a id="final-tool-argument-validation" />

## Terminal outcome classification

When a completed turn has no visible assistant text, call
`classifyAgentHarnessTerminalOutcome(...)` from
`openclaw/plugin-sdk/agent-harness-runtime`. It returns `empty`, `reasoning-only`, or
`planning-only`, which OpenClaw uses to decide whether to retry on another model.
`planning-only` needs your explicit `planText` field. Prompt errors, in-flight turns, and
intentional silent replies such as `NO_REPLY` are not classified.

## Live output-token usage

Call `params.hostCapabilities.reportOutputTokens?.(outputTokens, totalTokens)` once per
completed model response. Pass that response's output tokens and, when known, its
total tokens including input and cached tokens, not a thread-lifetime or cumulative
attempt total. Automation token budgets use the total to stop a run before its next
step. Deduplicate native response notifications before calling it.

OpenClaw adds the response to the run total, including across retries, and publishes the
`usage` event. Do not emit a second one. Invalid or nonpositive counts are ignored. The
capability is absent on older hosts. Report billing usage separately.

## Agent-end side effects

Native harnesses must await `runAgentEndSideEffectsAsync(...)` from
`openclaw/plugin-sdk/agent-harness-runtime` after they finalize an attempt. It starts the
`agent_end` hook without waiting for it. For local, non-interactive runs that must also
wait for plugin hooks, use `awaitAgentEndSideEffects(...)`. Both take the same
`{ event, ctx }` payload as `runAgentHarnessAgentEndHook(...)`, and their failures do not
change the attempt result.

The synchronous `runAgentEndSideEffects(...)` is deprecated, with removal
pending.

| Field                         | Set it to                                                                                                                                                 |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `event.modelIterations`       | The number of model calls, when the harness observes them directly.                                                                                       |
| `ctx.toolNames`               | The OpenClaw tool names the model could call.                                                                                                             |
| `ctx.readOnly`                | `params.hostCapabilities.readOnly`, or stricter if the native runtime is. Treat an absent value as read-only. Delayed work keeps this restriction.        |
| `completedTurnSource`         | The transcript target and entry id of the turn's final message. Hooks receive it as `ctx.completedTurn`. Omit it when no final entry should be reviewed.  |
| `ctx.foregroundPromptContext` | `buildEmbeddedForegroundPromptContext(params, agentDir)`, from the attempt's own parameters. Without it, the Skill Workshop experience review is skipped. |

The helpers add `event.skillsUsed`. These aliases are deprecated and supported through
2026-12-31:

| Alias                         | Use                     |
| ----------------------------- | ----------------------- |
| `ctx.modelIterations`         | `event.modelIterations` |
| `ctx.skillWorkshopAvailable`  | `ctx.toolNames`         |
| `skillExperienceReviewSource` | `completedTurnSource`   |
