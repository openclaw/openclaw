# Logging diagnostic record reference

Field-level reference for Gateway diagnostic, timing and performance log records.
The published user guide is [Gateway logging](https://docs.openclaw.ai/gateway/logging);
it lists each record by message and links here for field meanings. Keep this file in
sync when a record's message, fields or thresholds change.

## Agent runtime records

### Reply watchdog failures

When the reply watchdog stops a run, the existing `lane task error` record includes
`staleReason` (`no_activity` or `rate_limited`) and `pendingTools`. The latter lists
at most the first five pending tools in start order, each with `toolName`,
`toolCallId`, and `elapsedMs` measured at the stop decision, before recovery or
abort cleanup can settle the tools. Code Mode entries can also include the bounded
`awaiting` bridge details described in [Code Mode internals](https://docs.openclaw.ai/tools/code-mode/internals#nested-tool-execution).
Tool arguments, results, and message content are excluded. Code Mode
host calls carry their own tool name and call ID, including on worker turns.
Automation run history appends these pending-tool details to its recovery cause;
provider rate-limit text keeps precedence.

Each stop request, cleanup expiry and hung (`blocked`) stop also writes a
`reply watchdog:` warning with `action`, `reason`, `step` (the step after the
answer that the run last entered, such as `drain-events`, `stream-settle` or
`transcript-drain`, else `none`), `stepMs` (how long ago it entered that step),
`lastProgress` and `sinceProgressMs`. It contains only step names and durations.

A `chat.send` refused with "Chat input is being admitted" also logs the
`sessionKey` that the send targeted.

### Operator authority failures

The existing `lane task error` record carries three additional fields when a
retained operator authority becomes inactive, including through sandbox and
state-lease error wrappers:

- `operatorAuthorityReason`: `source-invalidated`, `gateway-identity-retired`,
  `closure-released`, or `closure-revoked`.
- `operatorAuthorityCheck`: `source-current`, `source-revocation`, `gateway-current`,
  `before-sources`, or `after-sources`, identifying the owner check that failed.
- `operatorAuthorityAgeMs`: elapsed monotonic milliseconds from the original
  run-authority capture to creation of that failure. Retained/delegated copies
  keep the original capture age; a new admission creates a new capture.

`source-invalidated` identifies the failed source check or revocation callback;
it does not identify which upstream policy or lifecycle event invalidated it.
`gateway-identity-retired` means the captured Gateway resolver no longer returns
the same owner. Closure reasons distinguish a released final hold from a revoked
closure. These fields add no content or identifiers and emit no additional log
record. The recovery message remains visible to the user.

### Steering and input cancellation

Ordinary channel reply routing logs
`steering rejected; applying follow-up policy` at warning level when steering
falls back. The fixed `reason` code distinguishes an unavailable owner or
injection path, a pending source operation, changed authority, terminal-reply
state, and runtime rejection.
Records include the channel, opaque session ID, and input or active run IDs when
supplied. `disposition` distinguishes a follow-up policy decision, confirmed
or rejected queue admission, and a known queue-cap rejection; it does not confirm delivery.
These records omit message text, attachments, session keys, and raw exceptions.

When retained reply-delivery state prevents steering, the Gateway logs
`chat steering rejected; falling back to follow-up dispatch`. Its structured
fields distinguish the incoming input's `runId` from `activeRunId` and record
the session, active source turn, recovery claim, and exact `reason`:

- `terminal-pending` or `delivered-terminal`: a final-reply receipt is present.
- `unresolved-terminal-tool` or `delivery-ambiguous`: a final-reply delivery is unresolved.
- `already-delivered`: the active source turn is recorded as completed.
- `unknown-source-with-terminal-history`: the active source is unknown and
  completed source turns are retained.
- `stale-claim`: the recovery claim does not authorize the active source turn.
- `session-entry-unavailable`: the Gateway could not read the current session state.

These checks also run during ordinary conversations; the warning does not mean
a Gateway restart is in progress. Rejection falls back to follow-up dispatch;
it does not itself cancel the input.

`chat pending input aborted` records an accepted input that was aborted before
consumption, including inputs waiting in the follow-up queue. The message includes
the cause and whether the saved input became `cancelled` or `interrupted`.
Structured fields include its run, session, and agent IDs. Causes distinguish
`rpc`, `stop`, `timeout`, `restart`, `archive`, `delete`, `authority-revoked`, and `superseded`;
unclassified aborts use `aborted`. These records omit message text and attachments.

### Expected shutdown cancellation

During Gateway shutdown, automatic provider catalog discovery can be canceled,
and cron startup or session recovery can be refused admission. These expected
lifecycle outcomes do not emit failure warnings or errors. Provider, storage,
and cleanup failures still use their existing error reporting, including failures
that wrap a cancellation error.

### Provider request failures

Model transport failures emit `Model request failed` at warning level with the
provider, model, error name, available status, code, type, cause name and code,
and request and response IDs. The provider's error message and response body are
not logged, because they can echo prompts, tool results, or masked credentials.
Use the status, `code`, and `type` to tell an unknown model (for example `404
model_not_found`) from a bad key (`401 invalid_api_key`). Generated response
content and request payloads are not included. Log exports retain their existing
redaction policy.

Embedded attempts also log `Assistant attempt failed`, including the saved error
fields, before choosing recovery. Request validation and content-policy failures
stop unchanged model retries and fallback. Context limits use the existing
compaction recovery. Retired transcript input is terminal: changing models cannot
restore its admission, and the original rejection remains visible in diagnostics.

Anthropic-compatible HTTP failures preserve the HTTP status separately from a
bounded, redacted response body. JSON error bodies are parsed before diagnostic
redaction and preview truncation, so a long proxy error does not lose its status
or upstream rejection reason merely because the console preview is short.
Oversized or malformed bodies can still be omitted by the diagnostic redactor.

Chat displays recognized request-limit facts, including the allowed and actual
number of `cache_control` blocks, in both live failures and saved history. Raw
proxy metadata stays in redacted diagnostics rather than the chat message.

Saved failed replies also distinguish rate limits, authentication failures,
provider HTTP errors, and network interruptions. Worker inference preserves
bounded, redacted error details for classification, including when a large
partial response cannot fit in the transcript. Unrecognized errors still use
generic chat copy; inspect the Gateway logs and stored error for diagnosis.

Ordinary OpenAI Responses failures log one `provider-error` warning with available code, type,
and provider `requestId` metadata. Correlation with the originating model call
uses `clientRequestId` when the provider supplies its own request ID. Missing
fields and provider prose, request bodies, and response bodies are omitted.
Same-model retry scheduling is logged at `debug`; exhausted retries produce an
explicit error. Generic secret-egress request audit lines, including refusals,
stay at `debug`. Structured `secret.egress` events still count every outcome,
and certificate failures retain their actionable warning.

When the Gateway recovers from an error in the reply resolver, it logs a
`reply resolver failed` warning even when diagnostics are off. It has the run ID
as supplied (if present), whether a completed reply was delivered, the error
category and, when recognized, the failure kind or HTTP status. A confirmed final
reply gets no duplicate failure notice unless part of a streamed reply was also
visible. A reply cut off mid-response still gets a notice.

The terminal `message.dispatch.completed` and `message.processed` diagnostics
retain the failure outcome, identifiers, and timing. The extra free-form cause is
omitted at the default `info` file level and less verbose levels, from the warning
as well as from diagnostic subscribers and telemetry exports.

To collect that cause, set the effective **file** `logging.level` to `debug` or
`trace`. The warning then has it in `error.message`, and with
`diagnostics.enabled` the events have it in `error`. The existing
`OPENCLAW_LOG_LEVEL` and `--log-level` overrides apply; `logging.consoleLevel` or
`--verbose` alone do not enable it. Chat notices stay generic.

The cause uses mandatory built-in credential redaction plus
`logging.redactPatterns`, then is capped at 2,048 UTF-16 code units without
splitting a surrogate pair. Redaction is not a guarantee that arbitrary private
text is removed: debug causes can still contain provider or user content. Treat
debug logs and telemetry as sensitive, and return to `info` after diagnosis.

Responses output-identity conflicts record the event type, output position,
expected and observed item types, and whether a tool call completed, without
recording item IDs or response content. OpenClaw uses the existing bounded session
retry policy when the failing response produced no visible text or completed tool
calls and its request enabled only client-executed function tools. Continuation
keeps earlier tool results, so those completed actions are not replayed. Conflicts
after output or with provider-hosted tools remain terminal; inspect earlier
results before continuing. Previously emitted text remains terminal even if a
later snapshot clears it. Automatic recovery requires a successful completed
response without a refusal; conflicts before that terminal cannot be retried
because the final outcome is unknown. Failed or incomplete terminal responses,
including content filtering, cannot be overridden by identity recovery. The
identity checks stay enforced on every attempt.

When OpenAI Responses cuts off a tool call at `max_output_tokens`, the embedded
runner can continue once in the same run after earlier tools have settled. It
appends a runtime transcript notice identifying the unfinished call when its ID
is available and instructing the model to split the work into smaller tool calls.
The incomplete call is not executed, completed tool results remain available,
and earlier transcript entries are unchanged. A second truncation ends the run
with the existing unfinished-tool-call warning. Transport error logs include the
allowlisted incomplete reason without raw provider text; content-filtered and
unrecognized incomplete responses retain their existing failure behavior.

A worker message-size failure is separate from a model context-window limit.
Retry with a smaller response or continue on the Gateway. If the worker cannot
preserve the model's continuation data, stop or reclaim it before retrying on
the Gateway. Earlier tool actions may already have completed, so check their
results before repeating them.

### Model transport failure fields

OpenAI Responses transport failures retain structured status, code, type, and
error/cause names. When the active request signal was aborted, `abortReason`
identifies OpenClaw-owned causes with fixed labels: `idle_timeout`, `no_progress`,
`first_event_timeout`, `request_deadline`, `session_watchdog`, `restart`,
`superseded`, or `caller_abort`. Unclassified caller cancellation uses
`caller_abort`. Provider error messages and arbitrary abort-reason text are never
logged because they can contain prompt or tool content. Headers and request or
response bodies are also omitted.

Prompt-cache history warnings identify the first changed message and bounded
field paths, such as `content[0].thinkingSignature` or `content[0].arguments`.
They report no message content, argument values, or signature bytes. Unknown
extension keys appear as `other`; blocks beyond the retained diagnostic prefix
appear as `content[remaining]`. A history warning identifies changed model
context; it does not alone prove why a provider's cache-read tokens dropped.

### Model fetch metadata

`[model-fetch]` start and response metadata (provider, API, model, status,
latency, and request fields such as method, URL, timeout, proxy, and policy)
uses `debug` by default. Responses with a non-2xx status remain at `info`,
and transport failures remain warnings.
HTTP `400` records also include a bounded, credential-redacted `providerError`
from the provider's JSON error message when available. This distinguishes request
validation failures from upstream credit failures that use the same status code.
Diagnostics read at most 16 KiB with a one-second deadline; the SDK still receives
the original response body.
`[model-fetch]` and `[responses]` report caller-signaled `AbortError` as `aborted`
at `debug` (or `info` with the targeted flags), rather than as provider failures.
The requesting layer owns the final cancellation or timeout outcome; an SDK can
also abort its fetch when its own deadline expires. Explicit `TimeoutError`
reasons and failures without a caller abort remain warnings.
Elapsed time includes local-service preparation and waiting for response headers,
but excludes streaming the response body. The targeted debug flags above promote
start and fast successful response metadata to `info` when troubleshooting.

Embedded model requests attach the raw `sessionKey`, `runId`, numbered
`requestId`, and `requestNumber` to fetch and transport logs. When a failure
also includes a provider `requestId`, the local identifier is labeled
`clientRequestId`. String identifiers
use lossless JSON escaping so control characters cannot forge log lines; their
values are not redacted. The request sequence
continues across same-run retries. Fetch response logs include the HTTP
`httpRequestId` when supplied by the provider. Responses SSE and WebSocket
`stream_start` / `stream_done` logs record the actual requested tier and
`max_output_tokens`; completion also records the response ID, served tier,
provider-reported output and reasoning token counts, stream duration, total
request elapsed time, and terminal/incomplete reason. Unknown usage stays
`unknown`, not zero. These metadata fields contain no prompt or response text;
raw identifiers are retained locally and follow normal redaction at log egress.

`[anthropic] replayed thinking dropped: N block(s)` is a warning when Anthropic
reports dropping invalidated thinking from replay. It includes the mismatch
reasons and up to five affected message paths, not the thinking content. No
debug flag is required.

`[anthropic] server-side context edit: cleared N tool results (M input tokens)`
is an info-level line when Anthropic reports applying server-side tool-result
clearing. It contains counts only, without tool arguments or result content, and
requires no debug flag. See [Session pruning](https://docs.openclaw.ai/concepts/session-pruning#direct-anthropic-api-key-requests)
for the routes and thresholds that enable clearing.

### Chat-send startup

The Gateway logs `slow chat send` when acknowledgement or startup takes at least
one second. `stage=request` ends at acknowledgement; `stage=startup` ends when
agent execution starts. `replyInitialization` covers inbound dispatch through
session preparation. `preparation` covers work before the prepared reply starts.
`run` covers the prepared reply, including its remaining runtime setup, until
diagnostics finish. Ordinary startup still stops accounting when agent execution
starts. A `stage=steer` send can await a whole prepared reply, so its `run` includes
that turn's execution time rather than charging it to `preparation`. A `stage=queued`
report stops at the existing queue-disposition boundary; later execution is excluded.
These consecutive phases do not double-count prepared-reply time. Structured phase
events use the same names, including `chat.send.run`.
Fast sends retain numeric phase timings without formatting a log message;
enabled diagnostic phase subscribers still receive their observations.

`detail.*` fields attribute those intervals using the existing reply and agent
preparation spans, without enabling timeline file logging. They include session
binding, cold transcript hydration, writer admission, snapshot reads, and commit,
alongside workspace, Git baseline, hooks, and embedded preparation when used.
`reply.session.writer` includes both queue waiting and `reply.session.initialize`;
their difference indicates the writer wait. Parent and child spans overlap and
must not be summed. Unfinished spans stop when that send's diagnostics finish;
ordinary startup therefore excludes later model and tool latency. Structured
`chat.send.detail.*` phase events use the same durations when diagnostics are enabled.

Before acknowledgement, `detail.persist.stage.*` separates pending-input resolution,
storage preparation, reads, authority preparation, message preparation, and durable
commit. `detail.persist.transcript.*` covers target selection, owner authority,
append, and transcript publication; `detail.persist.turn.*` further separates the
append's preparation, authority, message hook, commit, and completion waits.
`detail.session.actor.command.queue` measures the physical writer FIFO wait;
`execute` includes the command's `commit` and `publication` intervals. Commit
timing includes worker delivery, transaction admission, and durable settlement;
it is not an isolated fsync measurement. `detail.persist.resolveInput` identifies
input/media resolution, and `detail.session.inputActor.acquire` times actor acquisition.
These nested spans use the same request-owned diagnostics without logging input
bytes or enabling timeline files.

`detail.attempt.setup.*` checkpoints separate initialization, workspace preparation,
and finalization. Within `workspace`, `policy` and `policy_finalize` cover session
policy admission and revalidation; `baseline_wait` records only the time setup
blocks on the concurrently captured Git baseline. `mkdir`, `sandbox`, and `roots`
cover directory creation, sandbox preparation, and permission-root resolution.
The `sandbox.*` checkpoints further separate session selection, state-owner
admission, workspace selection, GitHub identity, pruning, workspace/skills layout,
mounts, registry reads, backend provisioning, browser setup, and finalization.
`sandbox.layout.*` separates workspace creation, skill imports, remote connections,
eligibility, and synchronization. These are fixed labels and monotonic elapsed
times, including failed preparation. Read siblings as consecutive phases and
parents as inclusive totals; do not add a parent to its children. Prompt-media
warnings beginning `Native image:` concern image-file access, not container-image
validation, and occur outside attempt setup.

`detail.attempt.system-prompt.runtime-and-references` covers concurrent runtime
and reference preparation. `detail.attempt.system-prompt.context` covers concurrent
tool context, project memory, and TTS preference preparation; its nested
`tool-context` span covers concurrent memory and watched-session reads. These
group durations include overlapping work, not separate timings for each read.

Within `detail.attempt.system-prompt.context`, `detail.project-memory.*`
separates runtime selection, dynamic imports, provider preparation, candidate
retrieval, authority checks, rendering, provider close, and final publication.
Legacy memory runtimes instead report `legacy.manager`, `legacy.candidates`, and
`legacy.render`. The native provider owners further report
`detail.memory.provider-open.*` (authority preparation, runtime lookup, opening,
revalidation, failed-open cleanup, and binding) and `detail.memory.provider-call.*` (authority
preparation, execution, and revalidation). Authority phases include waits for
pending audience publications; candidate execution includes the provider's own
storage and filtering work. These fixed labels contain no project keys or memory
content, and include failed or denied operations. Parent totals overlap their
children; the same provider phases can also occur during other memory operations.

Fresh managed sandbox projections also record fixed stages beneath
`sandbox.workspace_selection.prepare.reconcile`: template selection and cloning,
checkout packing, indexing and materialization, manifest scanning, publication,
and cleanup. `dependency.install` separates package installation from
`dependency.retire`, which includes removing the disposable builder before its
files can be published. A slow reconcile total can therefore reflect container
removal even after the installer has exited.

`detail.worktree.managed.*` and `detail.worktree.sandbox.*` carry the worktree
owner's recorded phase durations, including `templatePrepare`, `templateApply`,
`templateValidate`, `templateRetire`, `checkout`, `runtimeQuiesce`, `runtimeResume`,
and `unattributed`. Template retirement includes removing an obsolete generation;
it is separate from retiring a dependency builder. Runtime quiescence
and resume include pausing and unpausing sandbox writers around synchronization.
The top-level `worktree` interval can describe an
earlier managed checkout; it is not the sandbox work inside `attempt.setup`.
Use the matching `detail.worktree.sandbox` total when comparing setup with its
nested worktree preparation. Recorded worktree summaries appear when their owner
finishes; a preparation spanning acknowledgement is reported at completion.

### Embedded attempt preparation

The `model-dispatch` prep summary extends `stream-ready` through history
sanitization, provider validation, history windowing, context-engine assembly
(including memory preparation), prompt building, prompt projection, and compaction
preflight. It ends at the first provider invocation, including a compaction request
when one is needed. These are elapsed checkpoints, not CPU measurements.

With timeline logging enabled, `provider.request.serialized` marks completion of
native request-body encoding, before the transport consumes those bytes. Its
`runId` and `spanId` match `provider.request.started`; the gap isolates request
projection, worker admission, and serialization after provider invocation.
The mark does not assert that the socket has sent bytes. A local mock provider's
request arrival can measure the remaining transport interval without model time.

Embedded `prep stages` summaries separate two tool-preparation intervals:

- `bundle-tools`: awaited MCP/LSP preparation, tool normalization and policy
  projection, measured after preparation admission.
- `tool-catalog`: synchronous catalog construction, including Code Mode or tool
  search when enabled, schema projection and tool diagnostics.

`tool-preparation` is an inclusive checkpoint from the preceding bootstrap
checkpoint. It includes both intervals, preparation admission waits and the
remaining bootstrap work. These entries overlap: do not sum them or interpret
them as CPU time. Later permission refreshes do not append initial-preparation
entries. The conditional Code Mode and tool-search catalog messages still report
their original activation/compaction events.

Older summaries charged bundle waiting to `code-mode` or `tool-search` and used
`bundle-tools` for a later bookkeeping checkpoint. Those names do not provide
the same timing boundaries as the corrected spans.

`waits=` reports completed prompt and dispatch spans in milliseconds. These spans
overlap stage totals. Summaries warn at ten seconds total or five seconds in any
stage. Faster summaries use trace logging. Missing timings can indicate unfinished
work.

### Session catalog provider waits

With process diagnostics enabled, the `gateway/session-catalog` logger records
`slow session catalog provider list` for attempts that settle after at least one second.
`admissionWaitMs` records initial provider admission waiting. `providerElapsedMs`
spans the first provider invocation through final logical settlement, including
waiting between steps of a stepped fill. `completionDelayMs` begins after final
settlement and queue release. The Gateway's earlier operator-start queue is separate.

`stepCount` counts admitted callbacks. `admittedStepMs` sums their elapsed time
through actual settlement, including authority checks, factory work, and I/O
waits. These fields are not an exact disjoint partition and do not measure CPU time.

`admitted` and `providerInvoked` distinguish an attempt that never entered the
queue's active slot from one that called the provider. Unreached intervals are
omitted. `outcome` reports the attempt's resolution or rejection;
`signalAborted` reports the signal independently and does not identify an error's
cause or prove that native work stopped. An active provider call or `next()` step
keeps its slot until its actual promise settles, including after cancellation.

`providerIdHash` hashes provider IDs of at most 256 UTF-16 units; longer IDs omit
the field. It supports correlation, not anonymization or authorization. Host
summaries count only returned gateway/node kinds, connection flags and error
presence, inspecting at most 512 hosts. `returnedHostCount` reports the full
array length and `hostCountsComplete=false` marks partial counts. No session rows,
host IDs, provider labels, search text or error messages are included.

Each summary describes an underlying provider attempt. Cached and in-flight
followers can receive several RPC responses from that one attempt. Later
`waitUntil` host publications have a separate lifetime and are not included in
the provider duration or returned-host counts. The log does not prove client
receipt, identify which native operation was slow, or cover attempts that never
settle. Missing records do not establish that there were no stalls.

### Codex catalog phases

The same `gateway/session-catalog` logger records three Codex summaries when
process diagnostics and warning-level logging are enabled. Each summary is
emitted only after its observed operation settles and takes at least one second:

- `slow Codex catalog list phases` covers the plugin's list operation.
  `managedSnapshotMs`, `controlWaitSumMs`, `exclusionMarkSumMs`, `adoptionSumMs`
  and `mappingMs` identify reached work. Counts include `localHostCount`,
  `controlPageCalls`, `exclusionMarkCalls` and `adoptionCalls`.
  `managedSnapshotMs` is absent when the optional snapshot method or store is
  unavailable. `nodeRegistryCalls` and `nodeRegistryMs` measure the existing node
  registry invocation; `pairedNodeCalls`, `pairedNodeSettled` and `nodeWaitSumMs`
  describe the paired-node promises reached by the list. Cache counters
  `coldStarts`, `refreshStarts`, `freshHits`, `staleHits` and `pendingJoins`
  distinguish new producers, background refreshes, immediate cached delivery
  and callers awaiting an existing cold page.
- `slow Codex catalog page producer` measures one control-page calculation.
  `listOperationId` identifies its originating list when observed. `origin` is
  `cold`, `refresh` or `uncached`. `controlRequestCalls` counts
  entered control requests; `inclusiveControlRequestWaitMs` sums their elapsed
  waits and `inclusiveControlRequestWaitMaxMs` reports the longest one.
  `postResponseMs` covers subsequent provenance checks and page projection.
  `provenanceChecks`, `provenanceCacheHits`, `provenanceReadCalls` and
  `provenanceMs` describe the existing provenance path. `provenanceReadCalls`
  counts calls to the metadata reader, not filesystem read syscalls or chunks.
  `stopReason`, when reached, is `exhausted`, `limit` or `page-bound`.
- `slow Codex catalog cache wait` measures a caller waiting for a pending cold
  page. `producerOperationId` links it to an observed producer;
  `listOperationId` links the surrounding list when available.
  `producerObserved=false` means the producer's diagnostic identity is
  unavailable, not that no producer exists.

Page-producer summaries also accumulate elapsed time at the existing control
phase transitions. Repeated phases, including selection retries, and multiple
control calls contribute to the same page totals. Each total is rounded only
when the summary emits. Unreached phases are absent; a reached phase may report
zero milliseconds.

Rejected control calls can add `controlFailurePhase` and
`controlFailureCategory`. The failure phase uses the same logical boundaries:

| Control phase    | Elapsed field            | Boundary                                                                                                                         |
| ---------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `load-control`   | `controlLoadMs`          | Loading and entering the control module before the request owner reports its first phase.                                        |
| `prepare`        | `controlPrepareMs`       | Options, guards, imports, or argument/budget evaluation before acquisition or client API entry.                                  |
| `acquire-client` | `controlAcquireClientMs` | Shared-client selection, process-registration preparation, possible startup, authentication, initialization, and readiness.      |
| `client-request` | `controlClientRequestMs` | The client API was invoked; readiness, shared native-request waiting, retries and caller continuation can still occur inside it. |
| `release-client` | `controlReleaseClientMs` | Logical lease release or cleanup, including a later deadline decision after cleanup. This is not proof of physical process exit. |

These are caller-observed intervals, frozen when that control invocation reports
failure or closes. They exclude underlying work continuing after an outward
timeout. A call on an already-pinned connection can omit acquisition and release
because the surrounding pin owns those operations. Setup/settlement gaps and
rounding mean the phase totals need not exactly equal the inclusive wait.

Categories are `deadline-observed`, `scoped-rejection`,
`rpc-method-unavailable` (typed RPC error code `-32601`), `rpc-error`, or `other`.
They use existing owner decisions and typed errors, without copying exception
messages, stacks, response data, or arbitrary error codes. Plain startup,
transport, and other unclassified errors remain `other`; the category does not
identify their cause. Public unavailable-host messages remain sanitized.

Successful cleanup preserves an earlier error's phase unless the outer request
owner observes its deadline. For `deadline-observed`, the phase is the active
stage at that later decision, even if cleanup just completed. For example,
`release-client/deadline-observed` can follow budget exhaustion before the client
API was ever invoked; it does not prove cleanup caused the deadline. A cleanup
error that replaces the request error reports `release-client`. Internally
handled retries and successful requests do not publish failure fields, and late
callbacks cannot overwrite a settled observation.

These fields do not prove a native request was written, a native process failed,
or a response reached the client. The containing list can resolve with an
unavailable host after a control call rejects.

`operationId` is local to `diagnosticEpoch`, PID and thread. It is not a session,
native request or audit execution identity. One producer can serve several
waiters, and a stale refresh can continue after a list returns. `outcome=resolved`
means that the observed operation returned; a resolved list can include
disconnected or error-bearing hosts.

All timings are elapsed time, including asynchronous waits. The inclusive
control-request interval and its logical phase totals do not isolate physical
request writes, wire latency or native CPU, and do not prove that a native
process stopped. Several callers can be waiting on the same underlying work.
Provenance time is included in post-response time, and host work can overlap,
so sums need not partition the list's elapsed time. `nodeWaitSumMs` sums existing
paired-node promise waits; it is not a disjoint node phase or proof of native
completion. If the list closes while a child promise is unsettled,
`pairedNodeCalls` can exceed `pairedNodeSettled` and the sum is partial. Later
host publications retain their separate lifetime. Unreached timings are omitted,
while a reached stage may report zero milliseconds.

The tracker admits at most 64 active diagnostic observations per JavaScript
runtime isolate and shares a budget of 60 records per fixed 60-second window
across these three summaries. These limits suppress observations, not catalog
work. Each record's metadata is capped at 28 scalar fields and 2 KiB, excluding
the logger envelope. `omittedObservations` reports accumulated capacity, rate
or metadata-limit suppression on a later emitted record. Window-boundary bursts
remain possible. Disabled diagnostics, logging levels, short operations,
non-settlement or logging failures can also leave no record.

The records contain fixed labels, counts, timings and diagnostic operation
identity. They omit connection fingerprints, queries, cursors, homes, paths,
session/thread identifiers, titles, credentials and raw errors. Existing trace
context may accompany the log; no trace or audit identity is created. These are
ordinary performance logs and do not change [audit collection](https://docs.openclaw.ai/gateway/audit),
authorization, cache behavior or deadlines. Their sanitized attributes may flow
through an already-enabled [OpenTelemetry log exporter](https://docs.openclaw.ai/gateway/opentelemetry/privacy-and-trace-context)
even when content capture is off. Missing logs do not prove an absence of stalls.

### Lifecycle queue waits

When process diagnostics are enabled, the `sessions/lifecycle` logger emits
`session lifecycle queue waiting` once when a queue acquisition is still pending
after one second. It identifies the controller mutation queue or lifecycle
admission/settlement wait and samples an observed current holder at that instant.
The holder can have changed since the waiter entered the queue. A delayed timer that runs after acquisition emits no
holder sample.

`operationId` and `holderOperationId` identify diagnostic operation instances
within `diagnosticEpoch`, PID and thread. Operations use the fixed boundary
labels `lifecycle`, `mutation` and `compaction`. Mutations also include the bounded
`mutationKind` (for example, `create`, `delete`, or `worktree-cleanup`);
queue samples include `holderMutationKind`. Existing request traces appear in `operationTraceId`/`operationSpanId`
and separate `holderTraceId`/`holderSpanId` fields when present. Missing trace
fields remain unknown; no new trace or audit execution identity is created.

`identityHash` is a salted digest of the already-normalized store/session
identity. It correlates only inside the same JavaScript runtime isolate and
diagnostic epoch. Raw session keys and paths are omitted. The digest is
operational correlation, not anonymization or authorization evidence.
Both records include `sessionScopeHash`, the salted digest of the first normalized
identity, and `identityCount`. For batches this names one scope, not every affected
session. `holderSessionScopeHash` identifies that same scope for the current holder.
No session titles, transcript content, repository names, or raw identities are logged.

`slow session lifecycle operation` records serialized mutations and compactions
taking at least one second through their actual owner release. Lifecycle effects
can span an entire agent turn, so their elapsed time alone is not a warning:
they are reported only after spending at least one second in a queue themselves
or being observed as the holder by a queue-waiting diagnostic. This observation
still counts if the warning budget suppresses the queue-waiting record. It separates
`mutationQueueWaitMs`, `lifecycleQueueWaitMs`, `completionDelayMs` and
`phaseDurationsMs.prepare`, `.run` and `.finalize`. The holder's current
`holderPhase` can also identify activation, admission or release work. A
`lifecycle` operation includes admission, validation, the store-writer barrier
and the acquired effect lifetime. Mutation timing includes the wait for captured
turns, claims and effects before its body runs. A holder can remain unknown while
a mutation waits for a turn or claim; an effect sample names only an effect whose
settlement that mutation is actually awaiting. `completionDelayMs` measures
synchronous owner-release cleanup after the callback settles. A
caller can cancel before all of its queued work unwinds; `signalAborted`
reports the signal without claiming that the holder has released.

Subagent-kill mutations also report `subphaseDurationsMs` for awaited caller facts,
caller Stop hooks, descendant discovery, durable kill intent, admission draining, runtime loading,
registry settlement and obligation retirement, prefixed with `prepare.` or `run.`.
These durations include rejected waits and accumulate repeated waits; they exclude
each operation's synchronous work before returning its promise. Registry settlement
includes its persistence and session cleanup bookkeeping. The joins for raw source
settlement and child-command process cleanup occur after the mutation and are not included.
The subphase totals therefore need not equal the enclosing phase durations.

The tracker preserves outer ownership across reentrant work and retires a
holder only when its actual callback exits and the owner releases custody. Its
metadata follows existing controller mutations and effects; it does not create
another execution queue. Per runtime isolate, it retains at most 128 holder descriptors and 32 one-shot
wait timers, and emits at most 60 records per minute. The mutation owner
explicitly distinguishes reentry, so unobserved outer mutation holders stay
unknown at capacity or after enablement. `omittedObservations` on a later record
reports suppressed observations; missing records never prove no wait.

Controller transition records use `session controller phase` on the `diagnostic`
logger at `info` level in the structured file log only, with the same process
diagnostics gate. They omit console output because the message alone does not
identify the phase or status. Slow lifecycle warnings remain on the console.
Session, source and priority-source identities are salted digests, and reasons
are fixed labels.
These records have a separate 60-record-per-minute budget so transition traffic
cannot suppress the slow warnings above. Their `omittedObservations` count applies
to phase records independently.

Elapsed intervals can include asynchronous waits and nested work, so phase
and queue totals need not form a disjoint partition. `isMainThread=true` identifies
the emitting thread; a long `.run` interval does not establish event-loop blocking.
Correlate it with event-loop delay or a CPU profile before attributing a stall.
Work before lifecycle admission, including request preflight, is outside these intervals.
A holder sample identifies
who owns that queue at the sampled instant, not every predecessor responsible
for the entire wait or which work consumed CPU. These are ordinary performance
logs. They do not use or change [audit identity](https://docs.openclaw.ai/gateway/audit), decisions,
retention, principal attribution or admission authority.

### Worker pool capacity

Gateway `status` responses include `workerPools.transcriptReconciliation` and
`workerPools.modelCatalog`. Each reports `maxWorkers`, `workers`, `workersCreated`,
`activeTasks`, and `pendingTasks` from the pool owner. Both Gateway pools admit one
worker at a time. Pending tasks include queued and executing work; creation counts
belong to the current pool lifetime. `workerPools.modelCatalog` also reports
`workerFailures`: how many model-catalog workers have failed (run out of memory,
exited, or timed out) since the Gateway started. A failed pool is replaced, so this
count survives replacement. Each failure also logs one
`model catalog worker failed` warning when it happens, with the worker's reason and
the number of agent catalogs to republish on a new worker. A worker that exits while
idle is counted and logged at once; the next catalog request replaces it.
Shutdown and plugin retirement are not counted. The startup trace's `memory.ready`
record also includes these pool counts.

These figures describe worker and task counts. Process RSS includes every isolate
and native allocation; Node's process heap flags can override a worker's requested
heap limits. Use constructor or per-isolate measurements when attributing memory
growth to a particular worker.

### Slow Git content reads

With process diagnostics and info-level logging enabled, `git/worker` emits
`slow Git content read` after a diff, diff-baseline, or PR branch-facts operation
lasting at least one second. The journal message includes the same fields as the
structured file log. Records are limited to 60 per minute.

`operation` identifies the caller family. `checkoutId` is a truncated SHA-256 of
the absolute checkout path; linked checkouts have different IDs. `checkoutClass`
is `managed` when the caller supplies managed-index ownership, otherwise
`unspecified`. Paths, refs, command arguments, and output contents are not logged.
For `checkout.diff`, `scope` distinguishes `all`, `uncommitted`, and `commit`;
`summaryOnly` distinguishes summary polling from full patch requests. These
fields describe the admitted request without inspecting the checkout again.

`workerQueueWaitMs` measures admission wait (null if never dispatched).
`firstHostRequestMs` includes that wait plus worker startup and work before the
first host request. `workerMs` covers subsequent worker and host work;
`settlementMs` covers final cleanup. `summedGitQueueWaitMs` measures waiting for
shared content-process slots, while `summedGitWallMs` sums command execution
including process settlement. Concurrent commands overlap, so their sum can
exceed operation duration; these are wall times, not CPU times.

`gitCommandCount` counts started host command requests, not Git's own subprocesses.
`gitStdoutBytes` and `gitStderrBytes` count captured bytes, excluding any truncated
output. `gitTimeoutCount` counts returned timeouts; `slowestGitCommand` records
the longest command's allowlisted name, diff mode when applicable, duration, and
termination. An operation can return successfully after a command times out
because optional statistics fall back to unknown. Artifact and maintenance
operations contribute to aggregate Git worker metrics but do not emit this log.

### Slow worktree cleanup

With process diagnostics and info-level logging enabled, two subsystems log
operations lasting at least one second after they return or throw:

- `agents/worktrees`: `slow managed worktree removal` measures removal through
  allocation-lease settlement. `admissionMs` covers acquisition attempts,
  backoff, setup, and scheduling before the removal callback starts. `bodyMs`
  covers that callback; `finalizeMs` covers drainage, final authority checks,
  lease release, and completion delivery. Create and restore operations do not
  emit this record.
- `git/ref-mutation`: `slow Git ref mutation` measures shared Git-ref queue
  operations. `resolveMs` covers common-directory resolution; `queueWaitMs`
  covers time from enqueue to callback entry; `queuedOperationMs` covers the
  callback and delivery of its settlement. It can include multiple Git commands
  and does not identify a queue holder or every predecessor.

Removal also records the stages reached inside `bodyMs`:

- `preparationMs`: authority and removal-claim checks, repository rebinding, and
  worktree lock inspection or unlock.
- `snapshotMs`: snapshot preparation and publication, including provisioned-file
  capture and snapshot-failure cleanup.
- `checkoutRemovalMs`: deletion admission checks and physical Git worktree
  removal through result validation.
- `bodyFinalizeMs`: branch deletion, prune, empty-parent cleanup, registry
  finalization, or removal-claim cleanup after failure. This is distinct from
  `finalizeMs`, which measures the allocation-lease wrapper's final settlement.

Unreached stages are absent; a reached stage can report zero milliseconds.
Exceptions close the active stage and include claim cleanup in `bodyFinalizeMs`.
These fields subdivide the admitted body, not individual Git commands or CPU
work. They use the same completion record and rate budget.

Both records include `durationMs` in integer milliseconds, `callbackEntered`, and
`outcome` (`returned` or `threw`). Removal that never enters its callback reports
all elapsed time as `admissionMs` and omits `bodyMs` and `finalizeMs`. Git directory
resolution failure reports `resolveMs` and omits unreached queue and operation
durations. Phase durations partition each record's interval before rounding.
These intervals include asynchronous waits: admission is not pure lock wait,
and queued operation time is not child-process CPU time. They nest within
broader operations such as session-patch `worktreeCleanup`; do not add nested
durations to the enclosing total.

Each subsystem has a separate fixed budget of 60 records per 60-second window
per JavaScript runtime isolate. Bursts across window boundaries remain possible.
`omittedObservations` reports suppressed records on the next emitted record,
then resets. Pending operations emit nothing until they settle; disabled
diagnostics, log levels, thresholds, and budgets can also leave no record.
Missing records never prove there was no delay.

The added fields are fixed scalar timings, outcomes, counts, `pid`, `threadId`,
and `isMainThread`. They omit repository paths, refs, arguments, raw errors, and
command output. Records preserve an existing valid diagnostic trace when
available; they create no trace, operation identity, or private-identity hash.
Use the trace to associate nested records, without treating elapsed time as CPU
attribution. These diagnostics measure cleanup without changing its ordering or
completion behavior.

### Slow agent database opens

Foreground Gateway startup reports a bounded set of `startup phase` records even
without opt-in tracing. CLI records identify entry-module loading, environment
selection, command imports, and state preparation before `loading configuration`.
Bootstrap subphases separate config-guard imports, config and database admission,
plugin metadata, payload verification, and lease acquisition. Gateway records
separate maintenance work, listener binding, plugin loading and attachment, worker
startup, model preparation, channel startup, and restored subagent activation.
Measured phases log both their start and elapsed
duration; `total` is elapsed time from process startup (or the current in-process
restart). These are wall times, including asynchronous waits, not CPU measurements.
Nested durations overlap their parent phases; do not add them to the parent total.
Plugin service starts taking at least 250 ms always log one compact
`sidecars.plugin-services.<plugin>.<service>` span with elapsed time and a
`success` or `failure` outcome, even without opt-in tracing. Plugin and service IDs
use encoded diagnostic segments; the record contains no service payload or error text.
Set `OPENCLAW_GATEWAY_STARTUP_TRACE=1` for the complete breakdown and per-plugin
import and registration timings. `cli.main.gateway-run-select-environment-imports`
separates the environment selector's module imports from its work;
`cli.environment.*` breaks down trusted dotenv loading, config reads, validation,
and recovery inside that work. These steps also appear in `process.bootstrap`.
For external plugins, `modulePreparationMs` measures awaited source acquisition
inside `loadMs`; it is not additional time to add to that total.

Desktop permission narrowing and session identity checks remain on their required
admission paths. Transcript projection repair, orphan settlement, channel
maintenance, pairing diagnostics, and restored-subagent activation run after
readiness. Retired plugin captures join the existing post-ready idle cleanup.
History reads use the transcript owner's bounded on-demand repair when needed.
Orphan status and its failure receipt settle together in the database worker,
with current run ownership checked before commit. These scheduling changes do
not change stored formats or require an update migration.
Each CLI admission pass shares one read-only state snapshot and releases it before
live guards and writes; acquiring a preparation lease still starts a fresh pass.

The `slow OpenClaw agent database open` warning includes `phaseDurationsMs` when
a persistent database open takes at least one second:

| Phase           | Work included                                                                                           |
| --------------- | ------------------------------------------------------------------------------------------------------- |
| `open`          | Permissions, handle eviction, and opening the connection.                                               |
| `validation`    | Integrity, version, and owner checks, including Worker waiting and revalidation during async admission. |
| `configuration` | Connection and WAL settings.                                                                            |
| `schema`        | Schema initialization or convergence when needed.                                                       |
| `registration`  | Post-validation eviction and permissions, cleanup setup, and shared-state registration.                 |

The integer millisecond durations partition `elapsedMs`, measured with a
monotonic clock after lease acquisition. Live cache hits remain quiet. These
are elapsed durations, including asynchronous waits, rather than CPU time or
proof that the main event loop was blocked for the whole interval.

The structured warning also includes `pid`, Node's `threadId`, and `isMainThread`
for the opener emitting it. Inspect each `openclaw logs --json` event's original
`raw` record; warn-level console text also carries these fields as `key=value` pairs.
An opener on the main thread may have awaited an integrity Worker, so these
fields do not identify the thread performing every phase. `admissionMode` records
the actual `sync` or `async` open driver. Async admission offloads its initial
integrity check; resumed validation and repair can still run on the opener.
Correlate the process ID with the log timestamp and current process; PIDs can be
reused after exit.

`integrityGateMs` covers the initial integrity check through admission
revalidation and resumption. When the driver measures its synchronous integrity
and foreign-key callback, `integrityCheckSyncMs` reports that callback's elapsed
time and `integrityOutsideCheckMs` reports the remaining gate time. The two
integer fields partition `integrityGateMs`; the remainder includes admission,
IPC, scheduling, and revalidation, not just a parent queue wait. These are wall
durations, not CPU time. A reclamation Worker can report this synchronous check
while its `admissionMode` is `async`. An asynchronous child-process check leaves
both fields absent because its parent cannot measure the callback itself.

SQLite reclamation Workers also emit `slow SQLite reclamation Worker operation`
at `warn` when their joined operation takes at least one second. The record is
emitted after a settled Worker result or native exit and parent admission settlement. It includes the
parent's `pid`, `threadId` and `isMainThread`, the actual Node `workerThreadId`,
`reclamationKind`, `elapsedMs`, terminal `outcome` (`resolved` or `rejected`), and
`exitCode`. Timing starts after admission to the archive Worker queue and includes
startup, validation, admission waits, work, and cleanup. It does not measure CPU
time, isolate a validation phase, or establish that the emitting parent thread blocked. Short writer sections can therefore remain
quiet while this whole-operation warning exposes slow preparation between them.
The record inherits an existing parent trace when available. Failed retained
reclamation operations also include `sessionIdHash` (when targeting one session),
`error` (the redacted message and causes), and `errorFrame` (the first stack frame).
These failures emit one warning even below one second, named
`SQLite reclamation Worker failed`; slower failures use the existing slow-operation
warning. Automatic maintenance that a newer session write supersedes before commit
is not a Worker failure: maintenance retries after the write quiet window, and a
fast superseded Worker logs `SQLite reclamation Worker superseded by newer inputs`
at debug level. Session identifiers use the same hash as other session SQLite diagnostics;
the failure fields are redacted and bounded to 2,048 characters each.
Cold storage reports `cold-batch` (archive or externalize), `cold-sweep` (cleanup),
`cold-maintain` (verification marks) and `cold-restore` (restore). Writer warnings
include Worker and admission IDs. Page reclamation logs as `session.history.free-pages`.

### State lease renewal failures

The `state/lease` logger warns on the first non-loss failure of a parent-scheduled
state lease renewal. It includes the lease scope, key, attempt number, and error
name and codes, without error messages, stacks, or database paths. Further failures
are counted until the lease timer closes or expires.

`state lease expired` warnings and the loss error distinguish a renewal still
pending (with its start time and age), the last renewal failing (with its attempt
and error classification), and no renewal attempted since the last committed
expiry (with the age of that successful commit). Each expiry warning includes
the failure count. A pending request identifies an unsettled actor operation;
it does not establish which actor phase is blocked. Lease durations, retries,
and ownership checks are unchanged.

### SQLite transaction timing

The `sqlite/transaction` warnings `slow SQLite transaction hold`,
`slow SQLite transaction step`, and `SQLite transaction lock wait failed`
include `database`, `operation`, `pid`, Node's `threadId`, and `isMainThread` for
the thread executing the transaction. Explicit labels take precedence; otherwise
diagnostics use the native database path and the current Worker operation.
An in-memory database is `:memory:`, a retired handle is `unavailable`, and a
caller without operation context is `unlabeled`. Hold warnings also include
`mode` (`deferred` or `immediate`). Inspect the original `raw` record in `openclaw logs --json` to
distinguish the main thread from Workers sharing the same process. `async: false`
describes the synchronous transaction helper; it does not identify the thread.

Hold time starts after `BEGIN` succeeds and includes the synchronous callback,
result checks, and commit or rollback. It excludes database opening and the
begin step. Host admission waits inside a transaction count toward its hold;
overlapping deferred read holds do not establish that multiple writers held a lock.
Successful begin and commit step timings include native execution, storage work,
and scheduling delays; they do not establish lock contention. The separate
`SQLite transaction lock wait failed` warning identifies caught SQLite lock
errors. These elapsed durations do not measure SQL CPU time or establish a
causal link to a nearby request.

Hold warnings label the callback as `callbackKind: "application-transaction"`:
OpenClaw's transaction body, not a SQLite busy handler or SQL function.
`phases.databaseAdmissionWaitMs` measures synchronous metadata exchanges with the
host, separately from authority waits in `hostAdmissionWaitMs`. Metadata waits
during COMMIT belong to this field and are excluded from the hold's `commitMs`.
The legacy
`sqlMs` field excludes both waits and commit time, but includes JavaScript between
SQL statements. The default 1,000 ms logging threshold does not establish a
one-second timeout.

Older builds report `session.reclamation.commit-settlement` for a parent-side
synchronous SQLite check after authorizing a reclamation or cold-storage commit.
The parent now atomically accepts the commit after checking live authority and
awaits settlement asynchronously, without that check or its lock wait.

Hot transcript reads identify their purpose in `operation`: `session transcript
<purpose> read`, where `<purpose>` is `identity`, `header`, `tail`, `incremental`,
`checkpoint`, `events`, `raw rows`, `storage rows`, or `match`. These fixed labels
distinguish readers without retaining session IDs or transcript content. Nested
reads remain part of the outer transaction's timing; older warnings use the
generic `session transcript hot read` label.

`session branch summaries read` covers the snapshot read and branch-summary
computation. Stored sessions perform this work in a background Worker; incognito
sessions use their process-held database. Cache hits do not perform this scan.

Immediate `BEGIN` warnings also include `beginAdmission`: `nativeAttempts` counts
actual native `BEGIN IMMEDIATE` calls and `nativeMs` measures those calls;
`serviceCalls` counts synchronous admission-service callbacks and `serviceMs`
measures them. A service callback may find no work, so its count does not mean
that reclamation was authorized. Failed attempts and throwing callbacks retain
their partial measurements. Deferred `BEGIN` and `COMMIT` have no breakdown.

These fields use the same wall clock as the unchanged `elapsedMs` total. Native
time excludes busy-timeout configuration and restoration; other bookkeeping can
leave a remainder. A service can synchronously join another transaction, whose
time is already included in the outer `serviceMs`; do not add nested warnings
together. The breakdown does not identify CPU time or a physical lock holder.

### SQLite session writes

The `session-sqlite` subsystem emits `slow SQLite session write` when total
elapsed time reaches 1000 ms, and `SQLite session write failed` when a write
fails. Both warnings include `operation`, a label from a fixed set of semantic
operation names identifying the callback that owns the SQLite writer lane.

The timing fields separate the elapsed interval into:

- `queueWaitMs`: time waiting to enter the writer lane.
- `writerExecutionMs`: the owning callback's duration, including asynchronous waits.
- `completionDelayMs`: time between callback completion and the caller resuming.

These fields are available when the queued callback started and finished;
`elapsedMs` records the total duration. The warning's console line carries the
same fields as `key=value` pairs; `openclaw logs --json` shows the original `raw` record.

`slow agent database reservation` covers direct, Worker, and ordered-read
reservations when `queueWaitMs + writerExecutionMs` reaches 1000 ms, even when
execution itself is fast. Completion delay alone does not trigger this warning.
When a writer was holding the lane at enqueue, `blockingOperation` and optional
`blockingCaller` identify that holder; `blockingWorkerOperations` lists its bounded
Worker operation labels. This is the holder observed at enqueue, not a breakdown
of every writer ahead in the queue. Reentrant borrowing does not emit a second
reservation warning. No reservation warning is emitted below the threshold.

Prometheus already exposes `openclaw_worker_queue_wait_seconds` with
`kind="sqlite_writer"` and bounded `request_class` labels. It measures Worker
request enqueue-to-dispatch time; an outer reservation wait before that enqueue
is visible in the reservation warning, not in this Worker histogram.

Use `operation` to locate the owning code path. It does not identify a specific
SQL statement, measure CPU time or lock contention, or establish that a nearby
RPC caused the delay. Older records may lack `operation`; do not infer it from
adjacent log messages.

For `session-entry.patch` and `session-entry-target.patch`, the warning and the
`openclaw.session.write` diagnostics channel also include `caller`: up to four
frames from where the entry write was queued, nearest first, joined by `<`.
Named functions appear by name; anonymous functions appear as a file name and
line, without directories. Frames of the session entry write functions and Node
internals are omitted. Use it to find which code fills the writer lane; it shows
where the write was requested, not the holder that made it wait.

`session.reclamation.worker-commit` labels every numbered Worker write admission,
not only its final commit. `reclamationAdmissionId` is the actual request ID,
scoped to that Worker and process. `reclamationAdmissionReleaseCause` records the
observed `worker-release` message or `worker-exit` event. It does not infer an
initial/final phase or prove successful commit or cleanup. An early failure can
leave the release cause absent because neither event has been observed yet.

For `session.lifecycle.artifacts-prepare`, the same warning includes a bounded
`artifactPreparation` object. `admissionMode` distinguishes an existing cached
handle from asynchronous acquisition; `admissionMs` stops when the planner
receives that handle. Asynchronous acquisition may include shared admission and
integrity-check waits, so it is not a CPU measurement.

The remaining millisecond fields separate node inventory and selection
(`nodeInventoryMs`), references and entry deletion plans (`referencePlanningMs`),
orphan selection and plans (`orphanPlanningMs`), and transcript marker iteration
(`markerScanMs`). Orphan planning excludes marker time. Counts report existing
node/window rows before agent or prefix filtering, referenced IDs, selected entries, entered marker queries,
consumed marker rows, and deletion plans. They are observed result counts, not
SQLite internal row visits. No identifiers, marker text, transcript contents, or
byte counts are added. `completed: false` marks partial observations when
preparation failed; absent fields were not completed. These fields do not change
the warning threshold or prove that a nearby request caused the work. Rounding
and work outside the measured subphases can leave a difference from
`writerExecutionMs`; do not assign that remainder to a specific phase.

For `session.history.archive-prune`, the same slow or failure warning can include
one bounded `archivePruning` object. Its `trigger` is recorded at the call site:
`initial`, `after-eviction`, or `final`. It distinguishes pruning passes within
the maintenance flow; it does not identify the request that caused maintenance.

The object aggregates observations across the pruning pass:

- `admissionMs`, `cachedAdmissions`, and `asyncAdmissions` measure database
  acquisition and count its observed modes. Admission time ends at callback entry
  or acquisition failure and can include shared admission and integrity-check waits.
  A refusal before mode selection adds admission time without incrementing either mode count.
- `checkpointMs`, `checkpointMaxMs`, and `checkpointCalls` report total time,
  longest call, and calls entered. `checkpointIncomplete` counts calls returning
  false, which can mean a busy checkpoint or an error; it does not identify a lock
  holder or distinguish those outcomes. A thrown checkpoint contributes to call
  count and time without incrementing `checkpointIncomplete`.
- `vacuumMs`, `vacuumPasses`, and `vacuumPagesRequested` measure incremental vacuum
  calls and their requested page counts. Requested pages are not confirmed
  reclaimed pages.
- `queryMs` covers existing archive-presence, candidate, unpublished-name, and
  freelist reads. `rowDeletionMs` covers the archive row-deletion
  transaction.
- `fileRemovalMs`, `removedFiles`, `missingFiles`, and `failedRemovals` report
  existing file-removal outcomes. `removedFiles` counts successful current-layout and
  legacy removals. `missingFiles` counts current-layout removal attempts that return
  `ENOENT`. Other current-layout failures and all unsuccessful legacy removals count
  under `failedRemovals`; the legacy count includes missing paths, non-files,
  and stat or removal failures.
- `measurementMs` and `measurements` cover awaited disk-usage measurement attempts,
  including failures and time queued for the measurement Worker, scanning, and
  returning the result. `legacyInventoryMs` covers legacy file inventory,
  filtering, and sorting.

All durations are wall time, including asynchronous waits, rather than CPU
measurements. `completed: false` retains partial observations when pruning
throws; an absent stage timing field means that stage was not entered.
`completed: true` means the pruning pass returned normally. It does not prove
that every checkpoint completed, every removal succeeded, or the high-water
target was reached. Rounding and unmeasured work can leave a remainder relative
to `writerExecutionMs`; `checkpointMaxMs` is already included in `checkpointMs`.

These fields reuse existing operations without additional store reads, per-file
records, paths, names, or content. They do not change the warning threshold,
checkpoint mode or timeout, or archive-retention behavior.

### Slow reply preparation

Before acknowledgement, `slow chat send` reports requests taking at least one
second, including the first turn of `sessions.create`. Its `detail.admission.*`
fields separate work admission and validation inside that admission.
The `detail.persist.*` fields separate pending input staging,
transcript persistence, and dashboard authority preparation.
These fixed labels contain no message content or session identifiers and require
no diagnostic flag. Durations include awaited work: `admission.revalidate` is
nested inside `admission.work`, so their values must not be added together or
treated as SQLite execution time.

Admission subphases separate operator retention (`operator`), lifecycle preparation
through the session writer barrier (`lifecycle_prepare`), ACP metadata
(`acp_metadata`), placement preparation and refresh
(`placement_prepare`, `placement_refresh`), and current session/retry validation
(`current_session`). Lifecycle preparation includes agent admission checks and
queue waits; it is not a pure SQLite lock timer. These fields use the
`detail.admission.` prefix. Sends without restart-safe recovery skip the unused
transcript lifecycle-header read; current session and caller checks still run.
Restart-safe admission reuses the request's prepared session entry for ACP metadata.
Final `current_session` validation stays ordered; a changed lifecycle causes ACP metadata to be prepared
again before that validation repeats. Durable input custody still completes before
acknowledgement.

After acknowledgement, `runAdmission` also covers steering into an active turn.
Its `detail.run_admission.steer_*` subphases separate authority, continuation and
delivery preparation, ordered admission (`steer_admit`), waiting for the backend
outcome (`steer_settlement`), and finalization (`steer_finalize`). `steer_prepare`
encloses preparation through ordered admission. A long `stage=steer` interval
can therefore be an intentional wait behind older input or for its transcript
commit, rather than slow startup of a new turn. Nested totals overlap.

When a reply spends a long time preparing, inspect the normal Gateway logs:

```bash
openclaw logs --follow --plain | rg 'timings|agent turn milestone|liveness warning'
```

Reply resolver, dispatch, and agent-turn preparation milestones include stage
durations, elapsed time, and available run/session identifiers. Without profiler
flags, they warn at 10 seconds elapsed or 5 seconds in one preparation stage. Codex preparation also
logs each completed slow stage immediately, including failures, and emits a
`native-turn-handoff` summary before submitting the native turn. Timing records
contain stage names and identifiers, not prompts or tool arguments.

Dispatch preparation separates `reply.wait_admission_ticket` from
`reply.admit_pre_dispatch`, `reply.admit_dispatch`, and
`reply.admit_command_resolution`. These spans distinguish waiting behind an
earlier input from waiting for the session's execution owner. A cancelled or
failed request that never reaches the reply resolver still reports slow
preparation under the same thresholds.

Embedded-run startup, prep, core-plugin-tool and auth stage summaries include
`pid`, `threadId` and `isMainThread` in the message to distinguish emitters sharing
a log file. These identify the summary emitter, not where every timed operation
ran. Elapsed stage time can include asynchronous waits and is not CPU time.

Use the first `turn_accepted`, `model_call_started`, `tool_execution_started`, and
`assistant_output_started` milestones to separate startup from later activity.
Delayed first assistant/tool activity is logged once at `info` by default,
because provider and tool latency is not itself a preparation warning.
These are runtime observations: native turn acceptance does not prove that a
provider request has started. Whole-turn summaries remain profiler-only because
their totals include model and tool time. Compare the individual preparation
stages before attributing a long turn to Gateway startup. A simultaneous
`liveness warning` with high event-loop delay
can explain delays across several sessions.

For shorter delays, [profiler flags](https://docs.openclaw.ai/diagnostics/flags#profiler-flags) lower the
warning thresholds. They are not required to diagnose a multi-second startup
stall.

`main-thread stall` warnings give `stallStartMs`, `stallEndMs`, and `reportedAtMs`
in Unix milliseconds. The Gateway measures scoped callback bounds. Unattributed
stalls use the gap between 20 ms heartbeats or, while idle, the missed wake
deadline and the resumed wake. These times bound the observed gap.

Count `main-thread stall` warnings with `stallStartMs` and `stallEndMs`.
`main-thread stall profile` covers the longest stall in the batch.
`windowStartMs` and `windowEndMs` bound the profile interval. `reportedAtMs` marks
emission.

On Node 26, the CPU recorder samples every 25 ms and reports samples within the
stall interval. Counts can include idle samples whose frames `inclusive` omits.
On Node 24, `sampleMode=interrupt` reports up to three point-in-time stacks.
`cpuProfile=unavailable` can accompany Linux kernel evidence.
See [CPU pressure and event-loop delay](https://docs.openclaw.ai/gateway/health#cpu-pressure-and-event-loop-delay) for runtime limits.

For Linux `state=D` stalls, `postReturnStack` shows up to 32 redacted frames,
including async callers V8 can recover. The report prioritizes the first OpenClaw
frame. `postReturnStackMode=interrupt-may-be-next-tick` means the inspector may
capture a later callback. CPU counts and durations describe the CPU profile.

The report also includes `self`, up to ten sampled leaf frames as
`[frame, samples, sampledMs, nearestAppFrame]`. The `nearestAppFrame` is the
nearest OpenClaw frame on that stack, or `null` when none is visible. For CPU
profiles, `sampledMs` is an estimate from the profile time deltas clipped to
the start of the stall. For interrupt samples, `sampledMs` is `null`.
`deepest` contains up to three sampled stack tails as `[samples, frames]`,
ordered from caller to sampled leaf. Each tail keeps up to three OpenClaw frames
among its 16 nearest frames, counting the leaf if it belongs to OpenClaw. If the
nearest OpenClaw frame is farther out, `[...]` separates it from the other frames.

The report payload has a hard 2 KiB limit. `reportTruncated=true` means lower
priority entries were omitted to fit, starting with inclusive ancestors, then
extra stack tails, lower-ranked self frames, and intermediate frames. JSON stays
complete, and sampled leaves take priority. `truncated` separately describes
limited native profile coverage. Code locations and symbols retain the same
redaction policy as other diagnostic profiles.

On supported Node runtimes, a worker also reports a continuously blocked main
thread after 30 seconds, then at most once per minute while the same stall
continues. `main-thread stall in progress` is written directly to standard error
(and the service journal), so it does not wait for the main event loop or the
configured file logger. It uses the existing bounded native recording: an
inspector interrupt takes the snapshot, and the worker parses, sanitizes, and
formats it within the same 2 KiB profile budget. `captureMs` measures the native
snapshot interrupt; no debugger listener or additional sampler is started.
Native waits that cannot service an inspector interrupt can still prevent a JS
profile; this mechanism diagnoses JavaScript spins, not every native deadlock.

### Model call size and timing

Model-call diagnostics record bounded request/response measurements without
capturing raw prompt or response content:

- `requestPayloadBytes`: UTF-8 byte size of the final model request payload.
  OpenAI and Anthropic Messages transports reuse the serialized body size, after
  payload hooks and transport adjustments. Other transports measure the payload
  exposed by their hook; this may differ from the final wire body. Injected
  Anthropic SDK clients and SDKs without a host fetch also use the hook
  measurement because they own encoding and network I/O.
- `responseStreamBytes`: UTF-8 byte size of streamed model response chunk
  payloads. High-frequency text, thinking, and tool-call delta events count
  only the incremental `delta` bytes instead of full `partial` snapshots.
- `timeToFirstByteMs`: elapsed time before the first streamed response event
- `durationMs`: total model-call duration

These fields are available to diagnostic snapshots, model-call plugin hooks, and
OTEL model-call spans/metrics when diagnostics export is enabled.

Local llama.cpp and native Ollama requests show “Waiting for the local model to
respond” after one second without a response event. Control UI, TUI, and channels
with progress drafts show this transient status, including later model calls in
the same turn. It clears on the first stream event, cancellation, failure, or
completion. Fast requests do not flash a waiting status, and no server polling
or user configuration is required.

If you cancel while this local-model wait is visible, the terminal acknowledgment
adds “Cancellation requested; the local model may still be finishing.” Control UI
and TUI show the caveat for five seconds; channels append it to their existing stop
reply. The run ends immediately. This is not evidence that the backend is still
busy or has released its slot, and fast cancels or cancels after output begins do
not add the caveat.

“Waiting for a free model slot” is reserved for request-correlated backend
evidence. The pinned llama.cpp server and Ollama do not expose that evidence for
queued requests: occupied slots, model residency, and silence alone cannot
distinguish queueing from loading or prompt processing. They use the generic
response-wait wording.

Completed llama.cpp and Ollama calls also report `providerProcessingMs` and
`providerWaitEstimateMs` in model-call diagnostics, provider request timeline
events, and Gateway stability snapshots and bundles. `openclaw gateway stability`
shows these as `processing` and `wait~`, alongside total `wall` time.

Processing is the server-reported prompt evaluation plus token generation time.
Estimated wait is the nonnegative difference between wall time and processing:
it includes backend queueing, model loading, transport, and terminal settlement
overhead, so it is not an exact slot-wait measurement. Ollama's `load_duration`
can include scheduling and is not counted as inference. These fields remain
absent when final server timings are missing or invalid, including cancellations
without final statistics. An aborted call does not prove the backend released
its slot. No additional server polling is performed.

Prompt-cache drop warnings include `requestGapMs` (start-to-start time since the
session's previous request), `responseId`, `sessionId`, and `promptTokens` when
reported by the provider. The previous/current wire summaries include the
requested `serviceTier` so tier switches can be distinguished from cache loss
on an unchanged route.
Drops classified as `unattributed` use `debug`; attributed drops remain warnings.
`providerPrefix` compares final encoded request segments against the last request
with usable cache-read usage: system instructions, tools, history messages, and
other request parameters except output caps. It names the first differing
segment or `prefix-match` when the previous prefix is unchanged. A match does
not prove provider cache availability or retention. Unsupported transports and
missing baselines report `unavailable`.

Prompt content is retained only as hashes, within the existing 512-entry
diagnostic tracker.
History comparison keeps the first 512 message hashes and one remaining-tail
hash. A changed tail reports `message-tail:512`; a growing or shrinking tail
reports `unverified-after:512` because its earlier prefix cannot be verified.
Background sessions sharing a provider cache key keep separate diagnostic
baselines. No prompt content or digest values appear in these warnings.

OpenAI service-tier rejection and downgrade records include the requested model,
account route, run/session IDs, original requested tier, and final wire-request
tier. Terminal responses also include the served tier, response ID/model, total
input tokens (including cached input), and cached tokens when reported. Changed
account-catalog observations log at `info`; repeated observations use `debug`.
Join the response ID to a prompt-cache diagnostic to inspect the same
completion; a downgrade alone does not prove a cache miss. These are raw file-log
fields and follow the usual redaction rules at egress.

## Gateway records

### Startup records

At startup, the Gateway logs the resolved default agent model plus the mode defaults that affect new sessions:

```text
agent model: openai/gpt-6-astra (thinking=medium, fast=on)
```

`thinking` comes from the default agent, model params, or the global agent default. When unset it shows `medium`. `fast` comes from the default agent or the model's `fastMode` params.

If a plugin reload supersedes startup plugin loading, the model line, loaded-plugin summary, and channel warnings use the replacement configuration and plugin metadata.

Completed `startup phase:` lines include `rssMb` (resident memory for the whole
process, including workers) and `heapUsedMb` (used JavaScript heap in the main
isolate). Both values are in MiB and are sampled when the phase finishes, so
service journals can attribute startup memory growth before readiness. They are
point-in-time readings, not peak memory measurements.

Before readiness, plugin load details are logged when loading and registration
take at least 250 ms or start a pooled worker. `workersStarted` counts confirmed
pool worker starts caused by that plugin's preparation, module evaluation, and registration;
`workerScripts` breaks those starts down by script. Concurrent recovery work is
excluded, as are unmanaged workers created directly by plugins. These are starts,
not live-worker or retained-memory counts; background
work that starts after the plugin's load detail is emitted is not included.
`OPENCLAW_GATEWAY_STARTUP_TRACE=1` also logs the faster, worker-free plugin loads.

Environment selection reports imports, config reading, recovery (including its
config-health database read), guarding, and runtime-path pinning separately.
These sub-phases appear during ordinary foreground Gateway startup without
enabling full startup tracing. Parent timings include their nested sub-phases;
do not add them together. Config-health timing includes any private database
snapshot preparation and cleanup required by that read.

The same lines include `workers` (live tracked worker isolates) and
`workerHeapSamples` (sampled workers/live workers). When samples are available,
`workerHeapMb` sums their total heap capacity in MiB; `workerHeapSource=cached`
identifies the existing diagnostics samples, which may be up to 60 seconds old.
Missing or stale samples are excluded, so partial coverage is not the total heap
of all workers. Startup logging never requests new worker samples.

### File logger behavior

Update and config previews print their diagnostics to the terminal without
writing file logs. CLI argument and Gateway startup refusal messages also stay
visible on the terminal.

Default-directory safety checks, file writes, and rotation run in a lazily started worker, preserving queued record
order without blocking the Gateway main thread on filesystem checks. Normal
shutdown drains queued writes; forced process exit retains a synchronous rescue
for records that have not started writing.

If a group- or world-writable ancestor without the sticky bit blocks both log directories,
the dropped-record warning identifies the ancestor. Its owner can remove group and other
write access (`chmod go-w`) for a private directory, or set the sticky bit (`chmod +t`)
for an intentionally shared temp directory. No change to the log file is needed.

If initial directory preparation fails, later records retry it. Once the path is
repaired, writing resumes without a restart. Records dropped during the failure
are not replayed.

Silent logging does not prepare a file. Requests that report or tail the log path
wait for its directory to pass the same ownership, permission, and ancestor checks
used by writes; they never report an unqualified fallback path.

By default, logging retains runtime call-site metadata without probing source-map
files. The existing `TSLOG_SOURCE_MAPS=on` diagnostic override remains available;
it enables tslog's synchronous source-map lookups.

With config hot reload enabled, changes to `logging.level`, `logging.file`, and
`logging.maxFileBytes` apply to the next log record, including records from
long-lived channel loggers. Queued records finish writing to their original file.
Explicit logger-level overrides, such as Baileys verbosity, remain in effect.

Startup guidance to keep local CLI/SDK and Gateway versions aligned uses `info`;
it does not indicate that a version mismatch was detected. In-memory auth storage
initialization does not emit synchronous-storage deprecation warnings. Explicit
calls to deprecated storage APIs still warn with their replacements.

Subsystem file logs omit call-site metadata (`_meta.path`) for `trace`, `debug`,
`info`, and `warn` records, including `raw()` lines, to avoid capturing and parsing
a stack on every routine message. `error` and `fatal` records retain it. Other than
`info`, all levels retain call-site metadata while diagnostics are enabled and an
internal log-record consumer is subscribed, preserving [OTLP code locations](https://docs.openclaw.ai/gateway/opentelemetry/privacy-and-trace-context).
`info` records, including `raw()` lines, remain stack-free with diagnostic consumers;
their severity, message, structured attributes, and trace context are still exported.
This follows diagnostic enablement and subscriptions on the next record, including
for existing subsystem loggers. Log messages, structured fields, and error stacks
supplied by callers are unchanged.

Talk, realtime voice, and managed-room code paths use the shared file logger for bounded lifecycle records intended for operational debugging and OTLP log export. Transcript text, audio payloads, turn ids, call ids, and provider item ids are never copied into the log record.

Discord realtime voice keeps session lifecycle transitions at `info`; audio chunks
and transcript deltas use `debug`. Model-fetch starts and successful responses
also use `debug`, regardless of duration. Non-2xx responses remain at `info`;
transport failures remain warnings. The existing
[model transport diagnostic flags](https://docs.openclaw.ai/gateway/logging#targeted-model-transport-diagnostics)
promote transport details to `info` when enabled.

Successful secret egress forwarding, including credential substitution, uses
`debug`. Refusals remain at `info`, and certificate failures remain
warnings. Their structured fields record the proxy outcome without request
payloads or credentials; see [secret egress proxy](https://docs.openclaw.ai/gateway/secrets/secret-store-and-egress#secret-egress-proxy).
Code Mode and Tool Search catalog preparation summaries also use `debug`.
[Prometheus metrics](https://docs.openclaw.ai/gateway/prometheus) count egress outcomes, catalog
preparations, and model calls independently of log levels.

Per-request GitHub API timing records also use `debug`, including fetches over
500 ms. Transport failures and rate-limit errors retain their normal handling.

Slow SQLite holds for `session.transcript.append-turn` include `context.messages`,
the number of messages submitted to that write transaction. This count includes
replays and messages later skipped by a predicate; it is not a transcript length
or committed-message count. It contains no message content or identities.

Plugin host cleanup failures during session reset or deletion emit one
`plugins/cleanup` warning per failure, including the operation, plugin, hook, and
error. Check the reported cleanup error before retrying. Successful cleanup
stays quiet, and failures remain best effort. Console diagnostics use the shared
secret redactor; plain-text console fields are capped at 2,048 characters.

Plugin replacement logs bounded retained-reference snapshots when work queues
and warns when its drain deadline expires. Structured file records include the
acquisition owner fields that were available when each reference was created:
`agentId`, `sessionKey`, `runId`, and `serviceId`. These raw facts identify the
work holding the previous generation; a missing owner stays `unknown`. Normal
log egress applies secret redaction, and support bundles omit the nested owner
details. Plain-text timeout warnings include the bounded structured fields.

### Log tail reads

Gateway tail reads and redaction run in a bounded background worker, so opening
the Logs tab does not tokenize log records on the shared chat event loop. Each
response keeps the requested line and byte limits (at most 5,000 lines and 1 MB).
The byte cursor skips completed records on subsequent polls. The reader may
inspect older bytes to preserve private-key redaction across window boundaries;
it uses the current redaction patterns and registered secrets for each request.

### Level decisions

- Embedded-run `continue_normal` decisions log at `debug`. Retry, profile-rotation, model-fallback, and error decisions remain warnings.
- Trace logging also includes diagnostic timing summaries for selected hot paths, such as plugin tool factory preparation. See [/tools/plugin#slow-plugin-tool-setup](https://docs.openclaw.ai/tools/plugin#slow-plugin-tool-setup).

### SQLite session write errors

Failed SQLite session writes include a bounded, redacted `error` summary in
their structured file-log record, with cause and error-code details when
available. Long summaries are truncated. The record retains its write timing
and store fields.

### Slow SQLite transcript hydration and appends

Slow transcript, session metadata, trajectory, audit writer, and knowledge transactions
(`session.transcript.*`, `sessions.transcript-*`, `session.metadata.*`, `trajectory.*`,
`audit.writer.*`, and `knowledge.*`), `session context snapshot read`, and
`session.lifecycle.delete` include native statement attribution on the existing
slow-hold warning. `statementExecutionMs` sums native execution calls;
`callbackOtherMs` is the remaining callback wall time, including JavaScript,
statement preparation, GC, and scheduling. Neither is CPU time. Hydration also
reports `callbackGcMs` from the current isolate's native GC sampler on Node;
absence means unavailable, while zero means no observed collection. GC overlaps
the statement/other wall times and must not be added to them or subtracted from
both. It cannot locate a collection within a particular statement.

The warning keeps thread identity before its bounded statement summary. The
summary ranks five groups by total time from at most 32 retained SQL shapes plus
an overflow group, reports omitted-group count, and identifies the globally
slowest statement separately. Statement IDs hash normalized SQL; no SQL text or
bindings are logged. `rows` counts returned rows (`get`/`all`) or consumed iterator
rows, including early close; it is not the number of rows SQLite scanned.
`changes` sums the native rows-affected count from successful `run` calls, including
zero-row writes. It counts executed changes, even if the transaction later rolls
back; it excludes trigger and foreign-key cascade effects. Reads keep `rows` and
do not gain `changes`; writes using `RETURNING` through a read method report only
returned rows. No additional query is issued to obtain these counts.

### SQLite snapshot cleanup

Failed removal of a temporary read-only SQLite snapshot is recorded once by its
cleanup owner in the structured file log, with the owned path, removal operation,
and filesystem error code when available. These diagnostics do not write to
subprocess stdout or stderr, so a successful read keeps its result and a failed
update retains its original error detail. Existing required-cleanup failures
remain errors.

### Agent database open validation

A completed physical agent-database open taking at least one second emits
`slow OpenClaw agent database open`. The record retains total elapsed time and
the `open`, `validation`, `configuration`, `schema`, and `registration` phases.
For a yielded integrity check, it also includes `integrityGateMs` and
`integrityGateOutcome` (`healthy` or `failed`). The gate includes the check plus
any driver waits, scheduling, and ownership revalidation. When admission uses a
separate integrity Worker, its lifetime is included. This does not isolate
native-check or CPU time.

When required-index validation completes, `canonicalIndexMs` reports the
subsequent synchronous inspection and any repair or rechecks, and
`repairedIndexCount` counts indexes successfully repaired by that operation.
A healthy initial integrity check can still require an index-definition repair.
A failed initial check can be recovered by a successful repair. Fields are
absent when their stage does not run, including the yielded-check fields for a
fresh empty database. These details cover portions of `validation`, not extra
time to add to it. The summary is emitted only at registration. Earlier failures
and live cache hits produce no summary. The details add no index names or
database contents.

### Slow cron list pages

A cron list page taking at least one second emits `cron: slow list page` through
its existing logger, subject to the file log level. The structured record names
`operation: "cron.listPage"` and reports `elapsedMs`, `waitToCallbackMs`,
`callbackMs`, and `completionDelayMs`, plus available source, matched, and returned
row counts, the outcome, and emitter `pid`, `threadId`, and `isMainThread`. Fast
pages emit no such record.

These are wall times, not CPU time: waiting includes scheduling delays, callback
time includes awaited work, and completion delay covers settlement after the
callback finishes. Each source page is measured separately. Caller visibility
filtering runs inside the page callback; delivery previews remain outside it. Existing
trace context is retained when present. Emitter identity identifies the logging process/isolate, not the owner of work
awaited by the callback. The diagnostic adds no job identifiers,
job contents, or request parameters.

### Slow cron list requests

With `diagnostics.enabled` active, a `cron.list` handler taking at least one
second emits `cron: slow list request` through the Gateway logger. The record
uses the existing request trace/span and reports `elapsedMs` plus fixed
`phaseDurationsMs` for `setup`, `listing`, `projection`, optional `previews`,
`response`, and `handlerExit`. Unentered phases are absent.

`sourcePageMs` and `sourcePageCount` aggregate source-page calls, including
failed calls. `returnedCount` appears once a page is selected.
`scopeAttemptCount` is zero for direct lists and one for scoped lists. Visibility
filtering, sorting, revision calculation, and pagination share one locked source
operation. For scoped lists, `scopeProcessingMs` is listing time minus source-page
time, covering work outside that operation. These components are already included in
the listing phase and must not be added to it again.

The bounded branch fields are `compact`, `previewsRequested`, and `scopeApplied`.
`previewsRequested` describes the selected response mode, not whether execution
reached that phase. `handlerOutcome` is `returned` or `threw`. `responseOutcome`
is `none`, `ok`, `error`, or `threw` for the handler's response callback. Its
`response` phase measures that synchronous callback, and `handlerExit` ends at
the handler's own cleanup boundary. Neither proves socket delivery or client
receipt. Outer RPC diagnostics retain those separate outcomes.

All durations are wall time, including awaits and scheduling, not CPU time.
Fast requests and requests with diagnostics disabled emit no summary. The
record adds no job identifiers, content, query strings, targets or error text,
and does not change individual slow-page warnings or response payloads.

### Slow Codex catalog pages

With diagnostics and warning logging enabled, a Codex catalog page taking at
least one second emits `slow Codex catalog page producer`. Its existing phase
totals distinguish client acquisition, request waiting, and page processing.
`diagnosticEpoch` and `operationId` identify the page observation;
`listOperationId` links its originating logical list when available.

`controlWaitersV1` is a JSON-encoded array joining sampled page waits to the
physical client and JSON-RPC attempt. Decode the string with `JSON.parse` to
read its tuples. It keeps the first two and latest two completed waiter summaries.
`controlWaitersOmitted` counts summaries excluded by the bounds. Each entry has
these positions:

| Index | Meaning                                                       |
| ----: | ------------------------------------------------------------- |
|     0 | Control request ordinal within the page                       |
|     1 | Overload attempt ordinal within that control request          |
|     2 | Physical client instance UUID                                 |
|     3 | JSON-RPC request id                                           |
|     4 | Waiter ordinal within that wire attempt                       |
|     5 | `new` or `joined` attempt                                     |
|     6 | Attempt creation time                                         |
|     7 | First possible write time, or `null` before any write attempt |
|     8 | Waiter attachment time                                        |
|     9 | Waiter settlement time                                        |
|    10 | Waiter outcome                                                |
|    11 | Wire outcome observed when the waiter settled                 |
|    12 | Wire outcome observation time, or `null` while pending        |

Times are rounded process-local monotonic milliseconds, comparable within the
same process. A later waiter retains the original attempt and possible-write
times. Waiter outcomes distinguish `resolved`, `native-error`, `timed-out`,
`aborted`, `authority-rejected`, `local-failed`, and `client-closed`. Wire outcomes
are `retained-pending`, `native-ok`, `native-error`, `ingress-rejected`,
`correlation-closed`, or `not-written`.

A possible write does not prove native acceptance. A joined waiter does not
mean another request was sent, and a timed-out waiter can leave the wire attempt
pending. Later wire settlement is not promised after the page observation closes.
These records contain no query, cursor, path, title, authentication data, or raw
error. Existing bounds remain 64 active observations, 60 warnings per minute,
28 metadata keys, and 2,048 bytes. Missing or omitted summaries are unavailable
evidence, not zero activity; durations do not attribute native CPU or client receipt.

### Connect and RPC timing

The validated `connect` handshake also participates in the existing Gateway RPC
metrics as `method="connect"`, including handler duration, first-response latency,
response bytes, and delivery failures. Handler time includes completion work after
the hello write; first-response time ends at the transport's write callback, not
at browser receipt. These are server wall times, including awaited work. A validated connect rejected
by restart or suspension admission reports a rejected dispatch and its response;
it has no handler sample because authentication was never entered.

Connect response logs follow the same slow-response threshold and include `authMs`
(credentials through authentication), `attachMs` (device authorization, identity,
scopes, and session attachment), `helloMs` (hello payload preparation), and
`sendMs` (serialization and transport write callback). Unreached phases are absent.
Bootstrap redemption or admission work between payload preparation and writing
can make total response time exceed the sum of these fields. No payload fields
or credentials are included. Failed connects also record `failurePhase` and the
existing admission `failureCause` so a rejection before attachment remains attributable.

The attach interval also includes these sub-phase wall times on connect response
logs: `deviceAuthorizationMs` (pairing policy, lookup and token issuance),
`nodePreparationMs` (node admission and pairing capture), `identityMs` (profile
admission), `scopeGrantMs` (scope/role policy and the identity-elevation audit log),
`operatorDeviceMs` (accepted device credential lookup), and
`sessionRegistrationMs` (remaining client preparation, access binding and transport
handoff). Nested fields `deviceLookupMs`, `deviceTokensMs`,
`profileEnsureMs` and `profileAuthorityMs` isolate pairing and profile operations,
including cache hits and worker queue/lock waits. Nested times overlap their parent interval;
do not add them to the total. These are elapsed times, so event-loop stalls during
awaited work also count. Unused or unreached sub-phases are absent.

Profile preparation further reports `profileAccessIdentityMs` (Cloudflare Access
verification or verified-assertion reuse), `profileGitHubMetadataMs` (GitHub public
metadata lookup or reuse), `profileBindingReadMs` (the current local account/email
or login binding), and `profileWriteMs` (canonical profile ensure/sync, which may
be a no-op). `profileAuthorityMs` covers local authority acquisition;
`profileProjectionMs` covers the resulting profile and recipient projection.
These nested timings contain no identity, assertion, or profile contents. Warm
account/email lookups use the existing profile catalog and its mutation settlement;
standalone callers and login aliases retain worker reads. Expired external
verification still blocks admission when roles or access policy require it.
Optional avatar adoption remains after hello.

The hello interval includes `snapshotMs` (presence, session defaults, update details,
and cached health) and `helloDescriptorsMs` (method and event descriptors). These
are nested wall times, not additional phases. Model catalog publication runs after
hello and is outside these intervals. Hello replies remain uncompressed even when
the connection negotiates permessage-deflate, because they can contain credentials.

With `diagnostics.enabled: true` and warning logging enabled, `sessions.list`
handlers and `sessions.subscribe` snapshot handlers taking at least one second
also emit `slow session list`. The `operation` field identifies which request
produced the record. The record
includes process/thread identity, the request trace, and row counts:
`selectedRowCount`, `dirtyRowCount`, `materializedRowCount`, and `reusedRowCount`.
The latter two distinguish selected rows refreshed during this request from
selected rows already resident when it began. Dirty counts describe pending
owner work at the start of the request.

`sessions.messages.subscribe` requests taking at least one second emit
`slow session messages subscribe` with `operation`, `elapsedMs`, and
`phaseDurationsMs`. Timing starts in the router, before the handler, and separates
`projectionReadiness`, `accessFacts`, `handlerPreparation`,
`retainedReadAdmission`, `replayPreparation`, and `observerCommit` from response
and cleanup work. Ordinary subscriptions prepare committed access facts without
waiting for display-row refreshes; incognito reads retain their exact-row
preparation. Approval subscriptions still prepare and validate the authoritative
replay before acknowledging. Records contain no session keys or message content.

With the same diagnostics and warning settings, `workboard.cards.list` requests
taking at least one second emit `slow workboard cards list`. The router records
`setup`, `projectionReadiness`, `accessFacts`, `admission`, `handlerPreparation`,
`handler` (including response delivery), and `cleanup` in `phaseDurationsMs`.
This includes authorization before the Workboard handler, so a fast card query
does not hide a slow session-access preparation.

Fixed `detail.sessionAuthority.*` timings distinguish profile preparation,
target preparation, and policy checks. Within target preparation,
`detail.sessionFacts.*` distinguishes inventory construction, storage readiness,
discovery, row reads, publication settlement, and selection. These are nested
wall times: do not add them to the outer phases. Failed calls retain the time
spent in each phase before the failure. Records contain no request parameters,
session or card IDs, paths, or error contents. Fast requests emit no warning; no additional logging
configuration is required beyond the existing diagnostics settings.

The `materialize` phase measures the wait for session-row projection readiness. In-flight
catalog renewals no longer block lists or descriptions once a catalog is loaded:
reads use the current catalog while its replacement loads in the background, then
rows refresh with the new catalog. Startup still waits for the first catalog.
Renewals that retain identical catalog content do not dirty resident rows.

Concurrent lists share metadata preparation and selected-row materialization.
Selected pages yield to the event loop between bounded materialization batches,
including when stored facts are already cached. A long `materialize` wait does
not by itself indicate an event-loop stall or repeated work for each caller.

Profile and run-registry publications refresh their derived display facts without
rereading session entries. Worker environment and placement publications refresh
only the selected rows' worker facts on their next presentation. Stored session
writes publish exact keys; broad list notifications do not schedule an all-row
drain. Sidebar preferences, `talk.realtime.model`, and other projection-neutral
config commits retain session rows. Agent identity edits refresh display facts on
presentation; store admission reconciles physical generations and retains unchanged
rows. Session policy, roster, sharing, and adopted model catalog changes still
refresh affected live rows before lists respond. Archived rows stay cold until selected.

Transcript-only row refreshes use a one-second window per resident session: the
first notification refreshes promptly, and further notifications collapse into a
trailing refresh. These pending notifications are not dirty rows until that
refresh is due. Transcript freshness can therefore lag by up to one window;
optional previews still wait for idle background backfill. Metadata, lifecycle,
catalog, and topology publications continue to invalidate immediately.
Transcript notifications do not invalidate parents or children: relationships,
inherited model settings, and subagent activity have their own metadata or
registry publications.

Records report phase totals, synchronous selection/row time, and
`yieldWaitMs`/`yieldCount` for awaiting shared projection readiness. These waits
can include coalesced work shared with other callers. Phase totals include their
wait intervals; do not add the detailed counters to those totals again.
`handlerElapsedMs` starts before parameter validation and excludes
admission before the handler. The `response` phase includes the synchronous response callback. These are elapsed
durations, not CPU time or proof of client receipt. No query text or session
contents are included.

The same record includes fractional-millisecond current-thread CPU measurements
for synchronous work: `prepareThreadCpuMs`, `rowThreadCpuMs`, and
`responseThreadCpuMs`. Preparation covers resident selection, filtering, and
sorting after projection readiness. Row CPU includes presentation and final list
construction. Both intervals finish before the response callback is measured;
response CPU excludes network waits. Measurements finish before this diagnostic
record is published or logged. Projection readiness waits, background
materialization, intervening microtasks, and worker CPU are not included.
These are selected inclusive CPU intervals, including same-thread native work and
garbage collection, not SQL-only CPU or a complete request CPU total.

Unvisited measurements are omitted. Each request retains its own selection,
presentation, and response CPU without inheriting shared background work.
If a CPU counter read fails, all CPU fields are omitted for that request;
its result and elapsed diagnostics are preserved. Existing activation and the
one-second warning threshold are unchanged, so missing slow records do not account
for CPU consumed by faster requests.

`chat.send` records `slow chat send <N>ms stage=request` when authorization,
input admission, and acknowledgement take at least one second. Phase durations
appear in the message text, including authority, run admission, attachments,
persistence, and response. A separate `stage=startup ack=<N>ms` record attributes
post-acknowledgement preparation to workspace setup, reply initialization,
skill preparation, and authoring. `worktree` covers pending workspace creation;
ordinary sandbox readiness remains inside inclusive `preparation`.
`replyInitialization` includes routing, admission-ticket waits, workspace bootstrap,
media processing, and session initialization until the prepared-session callback.
Initial session row-reader waits are included in that interval, rather than timed
separately. `snapshot` measures the agent-run transcript-start reader preparation,
nested inside `preparation`.
Startup measurement ends when the agent run starts, or when dispatch exits before starting one.
Accepted steering instead reports `stage=steer`; a deferred follow-up reports
`stage=queued`. These records include waits for the active run to commit the input
at its next boundary, including the steering receipt timeout. They use the same
one-second threshold and emit at most one post-acknowledgement record per send;
they are not startup latency. Rejected steering that starts a new run retains
`stage=startup`.
These records do not contain message text or session identifiers. Nested phases
can overlap; their sum is not the request duration. The
[Prometheus exporter](https://docs.openclaw.ai/gateway/prometheus) records the same fixed phases for fast
and slow sends when diagnostics are enabled.
Message formatting is deferred until the one-second threshold is reached.

Catalog lists additionally expose fixed request-stage observations through the
existing diagnostic event stream and [Prometheus exporter](https://docs.openclaw.ai/gateway/prometheus#catalog-list-stages).
These include initial/final projection readiness, provider or coalesced waits,
and synchronous planning/final-delivery thread CPU. Unlike slow logs, these
observations include requests below one second when an interested trusted
consumer is active. They do not change warning thresholds, startup-phase history,
request behavior or diagnostic collection settings.

### Client connections

Normal logging emits one `client connected` record per admitted operator or node
connection, including CLI and backend clients. It includes the connection ID, client ID and
display name, mode, role, authentication method, version, platform, build, remote
address, and authenticated user when present. This replaces the separate
`authenticated user connected` and `webchat connected` records; those records
overlapped and did not count ephemeral clients. Request content and credentials
are not included.

Compare these records with the `connect` RPC counter when investigating
connection churn. The counter includes failed handshakes; `client connected`
records admission before the hello response is sent. Client metadata is
caller-declared, so it identifies the claimed client kind, not a verified process.
For external pollers, reuse an authenticated Gateway connection for repeated
requests. Gateway-hosted plugins should use `api.runtime.gateway.request` or
`api.runtime.nodes`, which dispatch in-process; see
[Gateway and node runtime](https://docs.openclaw.ai/plugins/sdk-runtime/gateway-and-nodes).

### Console startup notices and worker output

Gateway startup notices for `OPENCLAW_RAW_STREAM` and `OPENCLAW_RAW_STREAM_PATH`
identify configured flags without printing their values. Successful LSP startup,
native web-search activation, and web-search provider auto-detection stay quiet.
Video generation retains the first skipped-candidate warning and all returned
attempts without repeating every skip at debug level.

SQLite worker diagnostics use stderr. After the final backend closes normally,
the worker flushes queued file logs and gives pending console output up to five
seconds to drain before acknowledging close. Source-loaded backends and compiled
workers share the same file-log queue. Forced worker termination can still discard
pending diagnostics.

### Redaction details

The built-in bare Telegram-token detector preserves the account/resource portion
of recognized AWS ARNs. This is not a general redaction exemption:
configured regexes and explicitly registered secret values still mask matching ARNs.

JSON console output and log tails preserve valid JSON while masking decoded values and serialized record context. Later rules see earlier masks. Structured credential fields use full masks; matched numbers, booleans, and null become the JSON string `"***"`. Log tails retain built-in credential patterns when custom patterns are configured.

Formatted health failures, Doctor Gateway connection notes, diagnostics exports, and captured provider/WebSocket console output retain redaction. `logging.redactPatterns` supplies deployment-specific patterns at these egress boundaries. Log IDs, sizes, and outcomes rather than message text, prompts, tool arguments, or tool results. WebSocket agent-event summaries contain character counts instead of assistant text or tool metadata.

### Skipped message events

When a session directive rejects a turn before model execution, its existing
`message.processed` event reports `outcome: "skipped"` with a closed `reason`
code and the usual channel, message, and session correlation. The rejection
does not add the user's message, model token, or error reply to that event.
