---
summary: "Runtime helpers a selected harness calls during and after an attempt: injection, middleware, outcome classification, usage, and agent-end side effects"
read_when:
  - You are accepting steering or queued input during a live run
  - You are transforming tool results before they reach the model
  - You are reporting output tokens or running agent-end side effects
title: "Agent harness attempt runtime"
sidebarTitle: "Attempt runtime"
---

The helpers a selected harness calls while an attempt is running and as it finalizes: guarded input injection, tool-result middleware, terminal outcome classification, live token usage, and agent-end side effects. Part of the [Agent harness plugins](/plugins/sdk-agent-harness) reference.

## Native thinking intent

`AgentHarnessAttemptParamsV3` and `EmbeddedRunAttemptParamsV3` are available from
`openclaw/plugin-sdk/agent-harness-runtime`. Only the native-auth branch allows
omitted `thinkLevel`. Preserve that omission through native start, resume, and
turn requests so the runtime retains its own settings. A supplied level is
explicit intent, including `"off"`; validate it against the actual native model.
A level marked as host-inferred is omitted before the public handoff. Existing
callers that supply a level without an explicitness flag keep that supplied intent.

The host keeps the captured native thinking decision across retries and transport
refresh. Host error-message recovery cannot invent a different thinking level
for that branch. Host-owned routes continue resolving and passing a concrete
level, and the V1/V2 aliases remain required-level contracts. This version does
not change admission, cancellation, tool authority, or session lifecycle.

## Guarded active-run injection

Backends that accept source-bound controls advertise `messageInjectionV2` on
their active-run handle. The capability is contextually typed by
`setActiveEmbeddedRun` from `openclaw/plugin-sdk/agent-harness-runtime`; its type
can also be derived from that function's handle parameter. It requires
`version: 2`, `isAvailable()`, and
`queueMessage(text, options, assertCurrent, authorityKind)`.
The required third argument is a host-owned assertion for that individual
injection, not a run ID, fingerprint, or diagnostic identity. The required
`authorityKind` is `"run"` for ordinary input or `"source-bound"` for input
whose source lifetime also constrains dispatch. Both retain the backing-run
check; a source-bound input must never be relabeled as ordinary input.

Invoke `assertCurrent()` alongside the backend's own live-run check after
awaited preparation and immediately before queue mutation or provider dispatch.
The host normalizes false or throwing source authority into rejection and keeps
that injection revoked even if the source later appears current again. Plugins
invoke the supplied assertion; they do not reconstruct its authority. Batched
backends retain and revalidate each item's assertion, including before retries;
omit revoked items without cancelling independently accepted work or poisoning
later authorized controls.

If the provider confirms reading later than it receives the input, call `options.onInputSubmitted()` once it has the input. A waiting sender then knows it was sent, and the next queued input can follow.

When supplied, call `options.onQueueSettled()` once after that input commits,
is canceled, or is terminally rejected. `onQueueAccepted(true)` only reports
admission. A backend that returns early for `waitForTranscriptCommit: false`
retains the settlement callback until its exact input finishes; core uses it
to release the selected sender's retained source authority.

Optional V2 `claimPendingUserInputAnswer(text, options, assertCurrent, authorityKind)`
and `cancelPendingUserInput(resolvedBy, assertCurrent, authorityKind)` methods
require the same assertion and authority kind. Carry it through question registration and persistence to the final
claim or cancellation boundary. Do not implement V2 by checking only before
calling an SDK method that itself awaits before dispatch. If the sink cannot
enforce the assertion, leave V2 unsupported.

Register a session-keyed native run from the host-provided `runAttempt` callback.
The host admits that attempt through the session controller and binds its
authority before invoking the harness. `setActiveEmbeddedRun` inherits that
binding; plugins must not manufacture a controller operation or substitute a
session key for admission. A standalone session-keyed call now throws
`AgentHarnessPreflightError`, exported from
`openclaw/plugin-sdk/agent-harness-runtime`, with code
`SESSION_CONTROLLER_ADMISSION_REQUIRED`. Move such calls into the host-admitted
attempt. This runtime requirement applies immediately, including to V1 harnesses.

A retained `replyOperation` keeps its published observations: a native yield
remains `phase: "running"` with `result: null` until settlement, then reports
`completed`. Direct attempts report `turnKind: "visible"`. Failure and Stop
retain their existing result codes.

Pass the resolved agent ID as the fifth `setActiveEmbeddedRun` argument so raw
`global` and `unknown` keys retain their owner. Calls inside a matching live host
binding inherit its validated agent. The returned cleanup function retains this
exact registration; call it with an optional reason or pass it as the sixth
`clearActiveEmbeddedRun` argument so an old callback cannot detach a successor
run. A stale registration returns `undefined`.

Sessionless detached native work does not own a session turn. A host-admitted
detached attempt may retain a session key for policy context, but it cannot
schedule or Stop that session; the host's detached authority must remain current.
Do not mark ordinary session work detached to bypass admission.

The V1 `messageInjection` and queue options remain supported within an admitted
attempt.
`queueAgentHarnessMessage` steers session-keyed turns through the session
controller. Sessionless native work accepts input through its exact native
registration instead. The helper returns `true` only when that active turn or
native sink can take the input now (for example, it refuses images for a
text-only model), and it never retries a later refusal. Once controller injection
is attempted, `onQueueAccepted` reports the outcome, including `false` for a
refusal. Backends that accept `waitForTranscriptCommit: true` must set
`supportsTranscriptCommitWait`; otherwise core refuses that wait.
Ordinary V1 injection retains its existing behavior within that admitted turn. Source-bound controls
require V2 and reject visibly before queue or I/O when only V1 is available;
they never fall back to an unchecked V1 callback. Existing deprecation windows
for injection capabilities are unchanged.

Copilot uses V1 message injection. The `@microsoft/copilot-sdk` method `send`
awaits trace context without exposing a final authorization check. OpenClaw
rejects scoped steering before queuing a message, claiming a question, or
contacting the provider. Unscoped injection still works. Check status,
cancel the run, or start a new request. Migrate to V2 when the SDK can
check authorization at dispatch. Preserve the published support window.

## Tool-result middleware

Bundled plugins and explicitly enabled installed plugins with matching
manifest contracts can attach runtime-neutral tool-result middleware through
`api.registerAgentToolResultMiddleware(...)` when their manifest declares the
targeted runtime ids in `contracts.agentToolResultMiddleware`. This trusted
interface is for async tool-result transforms that must run before the selected
harness feeds tool output back into the model. Supported runtime ids are
`agentsapi`, `codex`, and `openclaw`.

The Gateway and standalone agent runtimes register enabled middleware when
they prepare a plugin generation. Tool results use the registrations from
their run's generation. A successful plugin reload or install publishes
updated registrations for subsequent runs.

Middleware options may combine `runtimes` with a `matcher` tool-name list.
Each registration keeps that pair intact, so registering the same handler for
different runtimes does not broaden either matcher. Matchers use non-empty
standard OpenClaw tool ids; omit `matcher` to match all tools.

Omitting `runtimes` uses every supported runtime declared in the plugin's
`contracts.agentToolResultMiddleware`, including `agentsapi` when declared.
Supply `runtimes` only to select a subset of that declaration. Registration
rejects an empty runtime list or any targeted runtime missing from the manifest.

The legacy `api.registerCodexAppServerExtensionFactory(...)` and
`api.registerEmbeddedExtensionFactory(...)` hooks have been removed. Use
`api.registerAgentToolResultMiddleware(...)` for tool-result transforms, with
`contracts.agentToolResultMiddleware: ["codex"]` for Codex-only middleware. See
the [removed factory registration and replacement](/plugins/sdk-migration/removed-surfaces#codex-app-server-extension-factories).

Retain `details.messageDelivery.sourceReplyDelivered` from the host message tool
before middleware transforms its result, and carry it into the attempt result.
This confirms a final external source reply and does not depend on destination
arguments or transcript mirrors.

Use `extractMessagingToolSourceReplyPayload(result)` from the same runtime
subpath to retain internal source-reply payloads through presentation changes.
For a confirmed messaging delivery, `collectMessagingMediaUrlsFromRecord(args)`
collects its attachment references for delivery deduplication. Neither helper
establishes delivery or grants local-file trust.

## Reply attachments from a remote workspace

A harness whose files are remote can call the optional
`params.hostCapabilities.prepareReplyMedia` before closing its file transport.
The host applies the existing sender read policy and channel/account byte limit,
then saves authorized attachment bytes for delivery.

| Request                      | Result             | Harness action                                                                                            |
| ---------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------- |
| `kind: "attempt"`, `attempt` | `preparedMedia`    | Set `attempt.preparedReplyMedia` on the same result object. Core applies it after final answer selection. |
| `kind: "payload"`, `payload` | Prepared `payload` | Deliver this copy through `onBlockReply`; keep the persisted message unchanged.                           |

Both requests supply `readWorkspaceFile(relativePath, { maxBytes, signal })`.
The reader must enforce the byte limit and workspace boundary and honor
cancellation. It receives only paths authorized under the host's captured
policy. Supply `workspaceRoot` when the remote workspace has a different
absolute path; the host maps that alias to the logical workspace before checking
policy. Supply `assertCurrent` when native session or transport ownership can be
revoked independently of the host attempt. The host retains this additional check
through the final media write and publication. Keep the reader alive until preparation finishes.

Raw file paths in these replies belong to the remote workspace. Paths outside
that workspace fail with a labeled remote-file notice, even if a Gateway-local
file exists at the same path. HTTP references and securely validated Gateway
managed media, including `media://` attachments, remain available.

For artifacts whose bytes the provider has already admitted, use `kind: "artifact"`
with `buffer`, `fileName`, `assertCurrent`, and an optional `signal`. The host
stages those exact bytes under the captured channel/account byte limit and returns
a prepared `payload`. This request grants no filesystem reads and applies no
image transformation or host-file MIME allowlist. The harness owns validation of
the provider artifact's session, turn, environment, and path before downloading it;
the host owns the outbound destination and retains live authority through publication.

Missing, denied, and oversized attachments produce the usual delivery failure
notice; preparation does not fall back to a stale Gateway workspace file.
Prepared facts contain file locations and failures, never a live reader. Do not
rewrite assistant text or transcript messages to insert Gateway file paths.
When the capability is absent, this remote attachment preparation is unavailable.

## Shared attempt mechanics

Official native harnesses use `buildCurrentInboundPrompt` from the private
`openclaw/plugin-sdk/agent-harness-attempt-runtime` to combine the prepared
`currentInboundContext` with the current prompt using the channel's joiner.
Submit this context with each message, including resumed sessions. Steering
receives its own `options.currentInboundContext`; do not reuse the initial
turn's context. Keep context out of the original user transcript and pending
question answer text. Conversation fields are model context, not tool authority.

`resolveAgentHarnessBeforePromptBuildResult` from
`openclaw/plugin-sdk/agent-harness-runtime` runs prompt hooks with prepared history
and tool authority. Pass the admitted message as `currentUserMessage`; the helper
extracts its text parts and `idempotencyKey` for ordinary and authorized hooks.
String input and a separate `currentUserMessageId` remain supported. The harness
owns the fallback when no admitted message exists. Pass `execContext` (callable tool
names, `execOverrides`, `bashElevated`) to get per-turn exec guidance, such as the
pending-update `background: true` hint.

Supply `messages` as an array or an async loader, which runs only when a `before_prompt_build`
hook needs history. Heartbeat-only contributions do not read conversation history.
The production-private `resolveAgentHarnessHistoryLimits` helper applies the embedded
runner's transcript read guard (16 MiB or 10,000 events) to Codex, Agents API and Muse.
Harness history therefore holds everything since the latest compaction and only grows
between compactions. Its `contextTokenBudget` argument is deprecated and ignored.

Agents API retains the first successfully prepared, bounded hook history for
retries of the same logical run and native session. Prompt hooks still run on
each attempt with the current input and live host authority; their history stays
at the original before-turn snapshot. Accepted steering therefore does not force
a new transcript read through the original message's now-stale admission.
This snapshot is data, not renewed transcript-read permission: later transcript
changes are observed by the next logical run, and a changed recorder, session,
or run identity requires a fresh read. Session reset and run
cancellation retain their existing authority checks.

The `developerInstructions.build` callback receives `toolsAllow` and
`hasToolRestrictions`. Omitted policy or a trimmed `*` entry is unrestricted;
an empty list or a list without `*` is restrictive. Backends enforcing per-turn
restrictions apply or reject them inside that callback, before authorized recall
runs. Agents API continues with hook context but does not enforce hook tool lists.

Official harnesses use the JavaScript-only private
`openclaw/plugin-sdk/agent-harness-attempt-runtime` for deadlines, cancellation,
and lifecycle/event publication; it is not a third-party Plugin SDK contract.
Codex and AgentsAPI also use `shouldIncludeAgentHarnessRuntimeContext` to exclude
runtime prompt additions from lightweight cron inputs, and
`resolveAgentWorkspaceMemoryRouting` to select admitted memory tools and check
that they reach the prompt workspace. Backends retain workspace selection, tool
name normalization, and native prompt rendering.

`createAgentHarnessAttemptDeadlineController` takes the original `startedAtMs`,
execution `timeoutMs`, backend `settlementTimeoutMs`, abort `signal`, and timeout
callback. The first `beginSettlement(receivedAtMs)` starts an absolute settlement
deadline; repeated calls do not extend it. Abort or `dispose()` closes it.
`createAgentHarnessAttemptCancellation` retains explicit cancellation reasons
and freezes admission at the terminal boundary. `emitAgentHarnessAttemptEvent`
isolates observer failures, and `createAgentHarnessAttemptLifecycle` gates
lifecycle events and deduplicates execution phases. Native interruption,
completion decisions, output flushing, and cleanup remain backend-owned.

Assistant event `data.itemId` identifies the native text item for cumulative
snapshots and delta merging. A harness that persists part of an item while it
continues streaming also supplies `data.occurrenceId`, an opaque string identifying
the exact live interval. Freeze that occurrence when capturing the transcript
candidate, before awaiting persistence, and allocate a new occurrence for later
bytes without changing the native item ID or delta text. Successful transcript
publication supplies the captured IDs in `assistantItemIds`; failed writes do not
retire them. Retries retain every occurrence actually included in the candidate.
Without `occurrenceId`, retirement uses `itemId` or the host's source receipt.
Text without either identity stays live until terminal settlement; matching
durable text alone never proves ownership.

For a cumulative assistant event whose text is exactly the previous item text
plus `data.delta`, you can pass that previous text as `assistantAppendBase`.
The Gateway uses it to merge a matching append without scanning the reply.
Send corrections as snapshots with the appropriate replacement flag.

The private `openclaw/plugin-sdk/agent-harness-tool-runtime` provides correlated
execution promises and argument/start snapshots through
`createAgentHarnessToolExecutionRegistry` and
`createAgentHarnessToolExecutionBoundaryRegistry`. Consumed snapshots cannot be
republished by late completion. Core tool guards and `observeToolTerminal`
remain authoritative; native decoding and result encoding stay with the harness.

## Shared host-tool result facts

Official harnesses use the private JavaScript-only
`openclaw/plugin-sdk/agent-harness-tool-runtime` to execute host tools and record portable tool facts.
`runAgentHarnessToolInvocation` owns argument preparation, validation at the
existing execution boundary, monotonic execution snapshots, middleware, and
cleanup. Its result and failure callbacks carry those facts to native adapters
without taking over their receipt or timeout owner. It applies the one fresh
tool-result bound after middleware (head and tail, full output saved to a file);
a harness that executes tools itself calls `boundAgentHarnessToolResult`.
Execution argument snapshots are readonly and shared by progress and terminal
observers. Tool execution and result middleware receive separate mutable inputs;
terminal formatters retain their own post-execution capture so they can observe
changes made by the tool without aliasing later middleware.
`recordAgentHarnessToolResultTelemetry` collects host-tool delivery, media, TTS,
and cron facts using the caller's prepared source-reply projection.
The invocation preserves execution failures when presentation middleware
rewrites a result. `recordAgentHarnessMessagingDelivery`
records an already-confirmed messaging delivery, and
`recordAgentHarnessToolResultMedia` collects and trust-filters presented media.
Callers retain their native receipt, routing, cancellation, and result-encoding
contracts; these helpers do not establish delivery or grant execution authority.

## Workspace-staged attachments

Admitted attachment facts can refer to files staged under the prepared workspace
instead of the managed media store. Use `root(workspaceDir)` and
`createStagedInputPathMatcher(root)` from `openclaw/plugin-sdk/file-access-runtime`
to verify staging ownership before a bounded `root.read(relativePath, { maxBytes })`.
Match the fact's workspace to the attempt's prepared workspace, retain the host's
current-run assertion through awaited reads, and use admitted media facts rather
than paths extracted from user or model text. The matcher shares the staging
owner's exact marker contract and caches results only for that capture.

## Final tool-argument validation

Official native harness adapters can call
`runWithToolExecutionValidation(callId, validate, execute)` from
the private `openclaw/plugin-sdk/agent-harness-tool-runtime` around the host-bound tool's
`execute` call. The validator receives the final arguments after policy and
before-call hooks have adjusted them, at the existing tool execution boundary.
Use the shared schema validation helpers for the declared tool schema. Do not
copy private validation markers or run a second before-call hook. Validation is
scoped to the tool call and remains isolated from concurrent calls. Once `execute`
settles, its validator is released. A later callback inheriting that completed
call's validation scope is rejected rather than skipping validation.

Retain accepted background work before middleware: `isAsyncStartedToolResult`
and `readAsyncStartedTaskIds` from `openclaw/plugin-sdk/agent-harness-tool-runtime`
expose its task metadata. `normalizeAcceptedSessionSpawnResult` from
`openclaw/plugin-sdk/agent-harness-tool-runtime` preserves a child session's
completion ownership. Carry their recorded facts into the attempt result so
recovery cannot replay accepted work.

## Terminal outcome classification

Native harnesses that own their own protocol projection can use
`classifyAgentHarnessTerminalOutcome(...)` from
`openclaw/plugin-sdk/agent-harness-runtime` when a completed turn produced no
visible assistant text. The helper returns `empty`, `reasoning-only`, or
`planning-only` so OpenClaw's fallback policy can decide whether to retry on a
different model. `planning-only` requires the harness's explicit `planText`
field; OpenClaw does not infer it from assistant prose. The helper
intentionally leaves prompt errors, in-flight turns, and intentional silent
replies such as `NO_REPLY` unclassified.

## Live output-token usage

Call `params.hostCapabilities.reportOutputTokens?.(outputTokens)` once per
completed model response. Pass that response's output tokens, not a
thread-lifetime or cumulative attempt total. Deduplicate native response
notifications before calling it.

The host binds this callback to the admitted run, adds the response to its
lifecycle-scoped total, and publishes the cumulative `usage` event globally and
through `params.onAgentEvent`. Do not emit a second usage event. Retries share
the same run total; run cleanup releases it. A closed or superseded capability
rejects reporting. Invalid or nonpositive counts do not emit an event.

The capability is optional for compatibility with older hosts; when absent,
live output-token reporting is unavailable. Keep last-response context
snapshots and persisted billing usage separate from this live counter.

## Agent-end side effects

Native harnesses must await `runAgentEndSideEffectsAsync(...)` from
`openclaw/plugin-sdk/agent-harness-runtime` after they finalize an attempt. It
prepares transcript anchors through the history reader before releasing the
turn lease, then starts the portable `agent_end` hook without waiting for it.
Use `awaitAgentEndSideEffects(...)` for local, non-interactive runs that must
also wait for plugin hooks. The synchronous `runAgentEndSideEffects(...)`
remains deprecated through 2026-12-31, with removal in the first January 2027
stable release. These helpers accept the
same `{ event, ctx }` payload as
`runAgentHarnessAgentEndHook(...)`; their failures do not alter the completed
attempt result.

Set `event.modelIterations` when the harness observes model calls directly, and
`ctx.toolNames` to the OpenClaw tool names the model could call. The helpers add
`event.skillsUsed` from the run's skill-usage record. `ctx.modelIterations` and
`ctx.skillWorkshopAvailable` are deprecated aliases for those two fields,
supported through 2026-12-31.

Set `ctx.readOnly` from `params.hostCapabilities.readOnly`, narrowed by any
stricter native runtime policy. The host captures the admitted session mode and
participant ceiling before handing control to the harness. Treat an absent
value as read-only. Delayed work retains this restriction; it does not gain
write authority when the foreground session's mode changes. Forked-turn outcomes
report their effective `readOnly` restriction, including a session that became
read-only before the queued fork started.

Set `completedTurnSource` to the transcript target and entry id of the turn's
final message. The helpers resolve it once, under the turn lease, and pass
`ctx.completedTurn` to `agent_end` hooks. Omit it when the turn left no final
entry that should be reviewed. `skillExperienceReviewSource` is its deprecated
alias, supported through 2026-12-31.

Pass `ctx.foregroundPromptContext` built with
`buildEmbeddedForegroundPromptContext(params, agentDir)` from the same
`EmbeddedRunAttemptParams` the attempt ran with. The detached Skill Workshop
experience review reads only the turn's requester identity from it (sender,
owner flag, group and channel), so a queued review is checked again against that
sender's current tool policy before it runs. The rest of the review's context
comes from the stored session. Omit it only for runs that have no foreground
prompt, such as CLI hook contexts; the review is skipped for those.
