---
doc-schema-version: 1
summary: "Metadata-only activity history plus durable run identity and decision receipts"
read_when:
  - You need a durable record of what the Gateway did without storing content
  - You are deciding whether to enable message lifecycle auditing
  - You need to explain what audit records do and do not prove
  - You are changing or reviewing execution identity, admission provenance, or decision receipts
title: "Audit history"
---

# Audit history

The Gateway keeps a bounded, metadata-only audit ledger in the shared OpenClaw
state database. It answers operational questions such as "which agent ran,
when, and how did it end", "which tool actions did a run execute", and, when
message auditing is enabled, "did an accepted inbound message reach dispatch"
and "did an outbound message reach a terminal delivery state".

The ledger stores identity, ordering, provenance, action, status, and
normalized outcome codes. It never stores prompts, message bodies, tool
arguments, tool results, attachments, filenames, URLs, command output, or raw
error text.

## Choose the right audit view

- **Run, tool, or message activity:** use [`openclaw audit`](/cli/audit) to
  find recorded events across runs. Without `--explain`, `--run <id>` filters
  activity by run correlation; it does not select an exact execution.
- **Identity and decisions for one execution:** use
  `openclaw audit --run <id> --explain` to find retained executions, then
  `openclaw audit --execution <id> --explain` to inspect one. You can also use the Control UI's
  [Run inspector](/web/control-ui/settings#activity-tab). Identity collection
  is opt-in and applies only to newly admitted runs. The inspector does not
  infer a receipt from an activity row.
- **Administrative changes:** open **Recent changes** on Ask OpenClaw
  ([Change history](/cli/openclaw#change-history)) for recent applied system
  operations, config changes, and role assignments. The `openclaw.changes.list`
  RPC requires `operator.admin` and reads a separate journal, not run receipts.
  To look up a terminal operator approval without an exact execution link, use
  [approval history](/gateway/protocol/rpc-devices-nodes-and-approvals#approval-families).

An empty result means that view returned no matching retained evidence. Check
that you are querying the Gateway that handled the action, using the right
selector and time range, and that collection was enabled for that event at
the time. Queue delays, uncovered paths, failed writes, and retention limits
can all leave gaps. A recorded approval decision does not, on its own, prove
the approved action ran.

## Evidence sources

The Gateway also keeps an adjacent execution identity context for newly
admitted agent runs. This context is authoritative for the identity facts it
contains; it does not make the activity ledger lossless and does not turn audit
records into authorization evidence.

Terminal operator approvals are a separate authoritative source. Run
inspection adapts their existing first-answer-wins rows directly into decision
receipts; it does not copy approvals into the audit ledger or the generic
decision-fact table.

This includes operator-routed native Codex command and file prompts. The Codex
bridge carries the admitted agent, session key, run, tool, context, and
execution binding into the same approval owner, then returns only the approved
native scope. Auto-review, full-access policy, native hook decisions, and
requests rejected before operator routing have no operator-owned row and remain
unsupported as operator-approval evidence; later tool events never manufacture
one.

Shared outbound delivery is another owner-native source. Queue admission and
platform-send start use a lazy progress companion, while terminal message rows
remain in the activity ledger. Run inspection merges both sources directly;
neither is copied into the generic decision-fact table.

Scheduled runs with execution identity collection enabled bind their admitted
context and execution ids to the stored `cron_run_receipts` row. Inspection joins
that exact binding and preserves the receipt's recorded status, including for
runs recorded by older versions. Disabled collection creates no binding table
or rows. New task and flow lifecycle binding writes and inspection joins are
retired, but their existing tables and rows are not dropped or migrated. These
changes leave the database schemas unchanged;
see the [versioning contract](/reference/database-schemas/versioning).
Independent audit events and decision facts retain their existing retention
policies; they are not reconstructed from retained Task or TaskFlow rows. A
`runId` alone never joins an owner row to an execution. Missing, deleted, corrupt, or
mismatched bindings remain unknown or absent; they never change execution
behavior and are never copied into `execution_decision_facts`.

## Run identity inspection

Execution identity recording is off by default, including on fresh installs
and upgrades. Enable it explicitly for newly admitted runs:

```bash
openclaw config set logging.audit.executionIdentity true
```

Collection requires both `logging.audit.enabled` and
`logging.audit.executionIdentity` to be true. Setting either to `false`
stops new contexts immediately; no environment-variable alias or silent
migration enables the feature. Retained contexts remain inspectable until
their 30-day expiry.

Audit settings apply without restarting the Gateway. Changes affect subsequent
events and admissions; accepted writes still drain through the same queue, and
previously admitted identity contexts remain immutable. Enabling collection
does not backfill earlier activity or add identity to an already admitted run.

After session work admission succeeds, OpenClaw validates and freezes
one bounded identity envelope, immediately offers it to the existing audit
writer queue, and continues the run without waiting for writer readiness,
SQLite, or persistence. The queue drain initializes schema and HMAC-key state,
pseudonymizes raw references, constructs the immutable context, validates its
canonical bytes, and persists it through the existing shared-state worker.
The process-owned FIFO retains each accepted item until its worker attempt
settles. An accepted envelope can therefore be temporarily unavailable to
inspection while queued work finishes.

Persistence remains best-effort. Queue saturation, storage failure, shutdown
timeout, and process crashes can lose evidence; they log only a bounded
operational warning and never abort the run. Normal Gateway and direct-local
CLI shutdown flushes accepted work when the writer lifecycle permits, but
abrupt termination can still lose queued evidence.

A restart resume is a new admitted input and receives ordinary current-turn audit
facts when identity collection is enabled. The Gateway does not retain or restore
an execution-identity token for an interrupted turn. Existing evidence remains
inspectable under its original identity; the new turn does not manufacture missing
evidence for the old one.

Each admitted outer turn receives a new opaque `executionId`; `contextId`
identifies its immutable evidence record, while the existing `runId` remains a
possibly shared routing, session, or recovery correlation. Query one exact
execution with `audit.run.inspect` or
[`openclaw audit --execution <id> --explain`](/cli/audit). Use `--run <id>
--explain` to discover executions for a run correlation. One retained match
resolves directly. Multiple matches return `ambiguous` with at most 50
candidate execution ids and require exact selection; OpenClaw never chooses the
first or latest execution silently. The result explicitly states the evidence
state for these fields:

- trust domain, invoker, and ingress;
- agent principal, agent definition, and runtime instance;
- represented subject and sponsor;
- applicable grants and assurance evidence;
- parent or child lineage when available.

For a child started through `sessions_spawn`, the child owns a new context; it
never reuses or mutates the parent context. The spawning agent remains the
invoker. When admission has a verified human requester, `representedSubject`
records that person's installation-local pseudonym separately. A supported
explicit user selection can therefore create a child representing Bob while
the parent execution continues as Alice. This does not mean Bob personally
requested or approved the tool call. Agent-initiated `sessions_send` executions also record the trusted agent invoker
and prepared human subject when available; they do not invent spawn lineage.
`sessions_create` uses the visible-spawn creation path, so its opening execution
records the same lineage as `sessions_spawn`. The lineage
projection for `sessions_spawn` links the
parent context, execution, run, and agent when the exact private parent token
was available. Its delegation reference covers the spawn relation plus the
requester/controller and evaluated local/target policy inputs. Applicable
grants and runtime assurance remain separate evidence categories. This reports
the inputs that could narrow child authority; it does not claim that identity
changed an allow or deny decision.

If the private parent token was unavailable, the child remains inspectable but
the missing parent context, execution, and run evidence is explicit. ACP spawn
itself is observable. Actions performed wholly inside an external ACP runtime
without a callback are reported as unsupported evidence, never inferred from
task or transcript text. After admission, the ACP lifecycle owner records that
receipt when the prompt is submitted, using the exact admitted execution token.
It does not claim that a native side effect occurred; adapter authors must add
an authoritative native-action callback to provide stronger evidence.

Registered plugin runtime calls add bounded facts only after exact run
admission. A `before_tool_call` hook records its own allow or block as an
enforced plugin gate; hook errors that block execution are denials, while a configured
fail-open error remains unknown. Separate owner-native approval rows remain the
authority when a hook requests approval.

Plugin-owned node actions distinguish the Gateway gate from the action result.
Pairing, live connection, command capability, plugin policy, and active
authority checks are enforced. A node-reported success is attribution-only. If
the plugin policy returns without calling the supplied node callback, the
action is unknown with `node.action_callback` missing; OpenClaw does not infer a
send from the plugin result.

An attached worker records its current credential, bundle/version/features,
owner epoch, and turn-claim admission as one enforced gate. The existing
placement and worker-operation rows stay authoritative; their hashes,
credentials, tokens, environment ids, and session ids are not copied into the
generic receipt. Admission success proves only that the worker may connect, not
that a later worker action succeeded.

The foundation records direct local CLI ingress, Gateway boot-system ingress,
and admitted channel participants at their authoritative producers. For a
channel run, the trusted active registered native plugin produces the remote
participant fact. Core accepts it only across an exact record, registry epoch,
scope, and one-shot handoff; the room, route, account, thread, message, and
transport remain non-principal facts. `boundary-verified` describes that
in-process boundary verification, not an independent core query to Telegram,
Discord, or another remote service. Collected messages retain a person only
when every contribution proves the same participant. Mixed, missing, invalid,
stale, replayed, or unminted evidence is unknown, and an adapter that explicitly
lacks support is unsupported. OpenClaw never reconstructs a participant from
`SenderId`, `From`, session keys, or routing metadata. Plugins cannot publicly
mint or upgrade participant evidence; fake, copied, changed, stale, reused, or
lost host carriers remain unknown.
Other public ingress remains explicitly unknown when its
boundary cannot prove a more specific source. A direct local execution
is `unattributed`: the Gateway cell, local CLI ingress, configured agent, and
runtime binding are present, but no durable invoker principal is supplied at
this boundary. A run becomes
`attribution-only` only when an authoritative ingress supplies an invoker fact.
Neither state means that identity affected an allow or deny decision.

Configured webhook mapping ids identify only the matched ingress source. They
do not authenticate a person, service, or invoker. Shared hook authentication
and direct `/hooks/agent` requests therefore remain unattributed unless another
authoritative principal producer exists. A mapping transform that suppresses a
request before admission returns its normal HTTP response but creates no run,
execution identity, task, or decision receipt. A post-restart system input records
its attribution only after ordinary current-authority admission.

Authenticated Gateway attach records immutable audit facts once. Session
creation separately reads the current primary profile ID so a profile
link performed after attach cannot orphan session ownership. Ordinary session
provenance retains that id only; it does not retain a profile display label.
When execution identity recording is explicitly enabled, its audit context may
also retain the prepared display label after secret redaction and the
128-character bound. A resolved durable profile, including one established by
verified trusted-proxy or Tailscale identity, supplies a pseudonymized person
invoker. A paired device adds device assurance but never becomes a person.
Unidentified operator connections can receive the Gateway's durable
[shared owner profile](/concepts/user-model), including authenticated ephemeral
CLI and backend clients. That profile supplies attribution, not a verified
personal login or additional permissions. Connections without a durable profile
remain unattributed. If authenticated user evidence promises a durable profile
but profile resolution fails, the invoker is `unknown` rather than guessed from
headers, device ids, connection ids, or credentials.

Control UI `chat.send`, including queued replies and ACP turns, carries the
original prepared attach facts into execution admission. Later profile changes
or reconnects do not rewrite an admitted context. Collected replies retain
attribution only when every source supplies equivalent attach facts; conflicting
or missing evidence remains unknown. These facts do not grant sender or tool
authority and do not create a channel-admission enforcement receipt.

Each present context projects one run-admission receipt. Its outcome
is `not-applicable`, its policy and grant references are empty, and its reason
states that no identity-aware policy or grant evaluation was proven. This is
an explanation of admission evidence, not an enforcement claim.

Admitted channel runs also project a `channel/admission` decision receipt after
their exact context/execution/run tuple is queued. Coverage is `enforced` only
when every contributing ingress decision was participant-aware and
outcome-affecting. Wildcard/open policy and explicit attribution-only adapters
remain `attribution-only`; mixed or missing evidence is `unknown`. Identity and
the corresponding decision share the existing audit-writer FIFO.

An admitted session-tool access denial queues a private `session` decision
through that same FIFO. The access owner supplies the reason, policy inputs,
and missing evidence; the audit writer replaces the target session reference
with an installation-local HMAC before persistence. The raw session key is not
retained. A policy denial that changed the outcome is `enforced`, while an
ownership lookup that cannot supply `session.owner` evidence remains `unknown`.
Public inspection intentionally renders generic facts as an unverified
`decision.record`; it does not expose their private reason or target display.
Calls without the exact admitted execution and its active receipt authority
create no selector or fact.

Run-bound session tools also queue their owner-returned result after the final
await and authority recheck. Create, fork, send, patch, reset, archive, restore,
and delete facts distinguish committed or scheduled work from typed lifecycle
conflicts and definitive no-ops. These mechanics are `attribution-only`; the
public generic display remains unverified rather than presenting their private
reason or target as trusted evidence. When the operation has a resolved human
authority, its receipt includes a pseudonymous **Recorded authority subject**
from that prepared selection. The operation's subject can differ from the
immutable parent context; it is not inferred from message authorship, session
ownership, or a later participant lookup. This field does not verify the generic
receipt or prove human intent, approval, or authorization. No new successful
read, list, or history receipts are collected, and missing historical subjects
mean they were not recorded.

On otherwise compatible databases, older released readers reject generic receipt
payloads containing this new optional field and show those receipts as corrupt or
unknown. Previously written receipts remain readable; upgrading again restores
access to the retained new receipts. This receipt-format limitation is separate
from database schema compatibility: an older installation can refuse a newer
database before reading any receipt. Context subjects use an existing optional
field and do not have this receipt-reader limitation. Collection switches,
retention, row bounds, and approval records remain unchanged.

Direct session-sharing methods do not admit model runs,
so they do not synthesize run selectors. Sharing events preserve a verified
profile actor when one exists; an expected but unresolved profile is reported
as unknown, while omitted principal evidence is unattributed. Neither state is
reconstructed from operator scope, a shared token, session routing, or room
metadata. Member listings use the same distinction: `addedBy` contains only a
real principal id, `addedByState: "unknown"` reports explicit principal-less
evidence, and omission means no actor evidence was supplied. Internal storage
markers are never returned by the Gateway. Beta-only `local-operator` and
`operator.admin` member-attribution values are discarded as absent evidence;
they are not migrated or presented as principals.

For an admitted run with message auditing enabled, run inspection also adapts
the outbound message lifecycle. It uses fixed rules to merge the lazy progress
owner with terminal ledger rows and reports `queued`, `platform-started`,
`delivered`, `failed`, `unknown`, and intentionally `suppressed` as distinct
receipts. Queue and transport results are `attribution-only`: they record what
the delivery owner observed but do not prove authorization. The existing
message row keeps its keyed destination reference and `runId`; a lazy companion
retains the host-validated context/execution/run binding. Inspection requires
that exact tuple and never assigns run-only delivery evidence to an execution.
The binding remains diagnostic provenance. Only an exact target-validation,
message-policy, or turn-capability denial that changed the result is
`enforced`. Portable actions and early suppressions without a durable owner
record use the generic fact owner on the same audit-writer FIFO.

Cron lifecycle receipts are `attribution-only` and have a `not-applicable`
decision outcome. They report what the authoritative lifecycle owner retained;
they do not claim an authorization decision. Cursors are opaque and
source-specific. Existing numeric cursors and `a:`, `m:`, and `g:` cursors
remain accepted; cron uses `c:`. Well-formed historical `t:` and `f:` cursors
return `decision cursor is no longer retained; restart inspection without --cursor`.
They never alias another source or restart pagination silently.

When the same `runId` has a retained terminal row in `operator_approvals`, the
inspector also reads its owner-local `operator_approval_execution_identities`
binding. Only an exact context, execution, and run tuple projects the approval
as enforced. The receipt names the durable owner and record reference, the
exact stable reason code, the first-answer and terminal policy references, any
grant created by an allow decision, the exact context fields used, and a
bounded next step. It never includes the command, arguments, path, environment,
reviewer device id, resolver id, or approval presentation text.

Approval outcomes map to stable receipt reasons:

| Recorded approval result       | Receipt reason code                                                                       |
| ------------------------------ | ----------------------------------------------------------------------------------------- |
| Allow once / allow always      | `operator_approval_allowed_once` / `operator_approval_allowed_always`                     |
| Reviewer denial                | `operator_approval_denied_by_reviewer`                                                    |
| Deadline expiry                | `operator_approval_expired`                                                               |
| Run abort / Gateway restart    | `operator_approval_cancelled_run_aborted` / `operator_approval_cancelled_gateway_restart` |
| No approval delivery route     | `operator_approval_denied_no_route`                                                       |
| Malformed approval verdict     | `operator_approval_denied_malformed_verdict`                                              |
| Storage state blocks approval  | `operator_approval_denied_storage_corrupt`                                                |
| Unreadable or inconsistent row | `operator_approval_record_corrupt`                                                        |
| Missing execution binding      | `operator_approval_execution_link_missing`                                                |
| Malformed execution binding    | `operator_approval_execution_link_malformed`                                              |
| Mismatched execution binding   | `operator_approval_execution_link_mismatch`                                               |

Allowed, denied, expired, and cancelled rows are `enforced` because the
recorded human decision or owner policy that denies on error changed whether the action
could proceed. A no-route denial is `enforced` only because the approval owner
records `no-route` as the winning terminal reason before returning the
non-action. An unreadable row is `unknown`, never reconstructed. If a retained
approval names a run but its expected execution context is missing, run
inspection returns `decision_context_link_missing` with `unknown` coverage and
does not invent a receipt context.

Because `runId` is correlation rather than execution identity, it never
substitutes for the owner-local binding. Missing, malformed, or mismatched
binding rows project as `unknown` with no grant references and explicit binding
remediation, even when only one execution context is retained for the run. The
inspector never infers a binding from session metadata, timestamps, or retained
context counts.

Run inspection returns successful typed diagnostics instead of inventing
facts:

- `unknown`: the selected run or execution is not known, or expected context is
  corrupt or unreadable; this also covers a retained decision whose expected
  context link is missing;
- `unsupported`: best-effort activity shows the run, but no context is
  available, as with a pre-feature, disabled, or failed context write. A
  context just beyond retention also uses this state while its bounded cleanup
  is pending, with an explicit expiry remediation;
- `ambiguous`: a `runId` has multiple retained executions; select a candidate
  `executionId` before inspecting identity or decisions;
- `unattributed`: the supported run has no usable invoker principal;
- `attribution-only`: invoker attribution exists but was not evaluated for
  authorization.

The method requires `operator.read`. Requests are closed and select exactly one
`executionId` or `runId`. The public result always contains a required
`decisionDisplays` array and never contains the private raw receipt array or a
`decisions` key. The Gateway builds that result from an explicit safe-field
allowlist; clients do not classify receipt prose. Decision pages contain at
most 100 displays;
ambiguous run-discovery pages contain at most 50 candidate executions. Both use
bounded cursors. Approval and message-delivery selectors are minted from the
same owner-query row metadata as their projected receipts, use the
`approval-decision:` and `message-decision:` namespaces, and never derive from
receipt, resolution, or event identifiers.

Every client with `operator.read` in the same Gateway operator domain may
receive this retained identity category. This is intentional: the scope already
covers logs and session reads, collection is explicit opt-in, retained
references are bounded and pseudonymized, and optional display labels are
secret-redacted. `operator.read` is not a hostile multi-tenant isolation
boundary; use separate Gateway trust domains when operators must not share this
diagnostic data.

## Record families

Run and tool events are recorded whenever auditing is enabled (the default).
Message lifecycle events are opt-in and disabled by default.

| Family       | Actions                                                                            | Default |
| ------------ | ---------------------------------------------------------------------------------- | ------- |
| Agent runs   | `agent.run.started`, `agent.run.finished`                                          | on      |
| Tool actions | `tool.action.started`, `tool.action.finished`                                      | on      |
| Messages     | `message.inbound.processed`, `message.outbound.{queued,platform-started,finished}` | off     |

Every record carries a stable event id, a monotonic owner sequence, a lifecycle
timestamp, actor, action, status, `schemaVersion: 1`, and
`redaction: "metadata_only"`. The activity ledger contains terminal outbound
rows; run inspection obtains nonterminal outbound progress from its companion.
See [Audit records](/cli/audit) for the full field reference and query filters.

## Message lifecycle events

Choose message audit metadata in **Settings → Advanced → Logging**, or set
[`logging.audit.messages`](/gateway/config-observability#audit). Changes apply
to subsequent message lifecycle events:

- `off` (default): no message records.
- `direct`: only messages in direct conversations.
- `all`: direct, group, and channel messages.

Two authoritative boundaries produce message records:

- **Inbound** rows are written when an accepted message reaches core dispatch,
  including duplicate and terminal processing outcomes.
- **Outbound** progress records are written when shared durable delivery accepts
  queue custody and starts platform delivery. Terminal activity rows record
  sent, suppressed, failed, or an explicit `unknown` for crash-ambiguous sends.
  Queue recovery and dead-letter outcomes are included. Stable queue-derived
  source ids prevent recovery from duplicating a lifecycle row. Each original
  logical reply payload gets one row per reached stage; chunking and adapter
  fan-out aggregate into terminal `resultCount`.

### Conversation-kind classification

`direct` mode is a privacy boundary, so a message is classified as a direct
conversation only when destination facts prove it: the sending path declared
the destination conversation kind, or the delivery session route names exactly
the channel and peer being delivered to. Weaker signals, such as policy state
or the originating conversation, can classify a message as `group` (excluding
it from `direct` collection) but can never claim `direct`. Messages that
cannot be proven direct are classified `unknown` and are not recorded in
`direct` mode. Channels that do not declare chat types may therefore record
fewer rows in `direct` mode than they do in `all` mode.

## Privacy model

Message activity and progress records never store raw platform identifiers.
Account, conversation, message, and target identifiers, when correlation is available, are exported
only as installation-local keyed pseudonyms
(`hmac-sha256:v1:<keyId>:<digest>`):

- The HMAC key is generated on first use, is domain-separated per identifier
  kind, and lives in the same state database as the ledger.
- Pseudonyms are stable within one installation, so rows about the same
  conversation correlate without revealing the platform identifier.
- This is **correlation, not anonymization**: anyone with read access to the
  state database also has the key and can test candidate raw identifiers
  against the pseudonyms. RPC and CLI exports never include the key.
- If the key material is missing or corrupt while message rows are retained,
  the Gateway drops new message records instead of silently
  rotating to a new key, which would split correlation.

Run and tool records retain `sessionKey` and `sessionId` for correlation;
session keys can themselves contain platform account or peer ids.
Message records intentionally omit both.

Execution identity contexts use the same installation-local key owner with a
separate HMAC domain. Raw runtime, invoker, ingress-source, assurance, grant,
and child-delegation references exist only in bounded private admission
carriers. The deeply frozen queue payload is capped at 16 KiB and 16 entries
in each bounded evidence array. A structured clone strips prototypes at the
queue boundary. The queue drain replaces raw references with keyed
pseudonyms before persistence; they are never stored, exported, inspected, or
logged. Configured agent ids plus context, execution, and run ids remain
operator-visible.
Contexts never contain prompt or message text, command bodies, arguments,
paths, credentials, environment values, or arbitrary plugin payloads. Each
encoded context is also capped at 16 KiB.

Audit exports remain sensitive operational metadata even without content:
timing, channels, outcomes, and stable pseudonyms can correlate activity.
Protect exports with the same access controls and retention practices as other
operator records.

## Coverage and proof limits

The ledger is best-effort and deliberately bounded. Treat it as evidence of
what was recorded, not as proof of what happened:

- **Absence of a row proves nothing.** Pre-admission inbound drops, sends from
  plugin-local or direct-send paths that bypass shared durable delivery, a
  dropped admission envelope, and crash-lost queued work can leave no record.
- Agent-run starts are buffered until the run settles, then start and finish
  commit together. A running turn's start becomes visible at turn end. Live
  readers can see tool events before their enclosing run start; occurrence times
  and source ordering are preserved. If no identity context or other audit event
  exists yet, run inspection can report the running turn as unknown. A crash before
  settlement can lose the buffered start. The oldest start flushes separately
  when the 1,024-run buffer is full. An event that observes disabled collection,
  or normal shutdown, also flushes accepted unmatched starts.
- Writes go through a bounded asynchronous process-owned queue; queue
  saturation, storage failure, or a bounded shutdown timeout can drop records.
  In the [Gateway logs](/cli/logs), the first queue overflow warns that metadata
  was dropped even if another audit persistence warning was already logged.
  Repeated overflows do not emit another warning in the same process.
  A rejected metadata record does not stop the queue from accepting later records.
- Shutdown drops waiting metadata at its existing deadline but joins submitted
  worker operations before releasing the writer.
  Idle arrivals and lone queued items dispatch immediately. After an in-flight write
  settles, a partial batch of at least two items can wait one fixed 5 ms window before submitting
  up to 32 queued items in one transaction, preserving FIFO order. Later arrivals do
  not extend that window. A full batch, maintenance, or shutdown flushes it immediately.
  Per-item savepoints isolate rejected records, except for prevalidated single-statement
  inserts in plain SQLite event batches, where statement atomicity provides isolation.
  Successful items are acknowledged to the queue only after the shared commit. Queue acceptance itself
  still does not acknowledge persistence. Lock contention retains the unprocessed suffix;
  a failed batch commit retains the whole batch for a contention retry;
  an unknown worker outcome replays the unacknowledged batch with its original
  identities, so already committed records and their bindings are not duplicated.
  After the third consecutive unknown outcome, the writer reports and drops that
  batch so later queued work can proceed. Previously committed records remain.
- Crash-ambiguous outbound sends are recorded as `unknown` rather than
  invented outcomes.

This ledger supports debugging and operational review. It is not a lossless
compliance archive; if you need one, use an external system fed by
[OpenTelemetry](/gateway/opentelemetry) or channel-level tooling.

## Detecting audit degradation

The existing diagnostics exporters report process-wide `audit.health` snapshots.
This internal diagnostic event contains only aggregate counts and ages. It adds
no audit rows, identifiers, content, collection opt-ins, or authorization evidence.
Enable the normal [OpenTelemetry](/gateway/opentelemetry) or
[Prometheus](/gateway/prometheus) metrics exporter to consume it.

Snapshots coalesce changes after the current call stack. The existing Gateway
diagnostics heartbeat also samples idle or blocked writers. Delivery is
asynchronous: exporter callbacks do not run inside audit admission. Disabling
diagnostics stops emission, not audit collection. Re-enabling diagnostics can
report the process's accumulated counts on its next sample. The diagnostic
queue and exporter can themselves lose observations; missing metrics do not
prove a healthy writer.

### Count queue dispositions, not database rows

`openclaw.audit.writer.rows` (Prometheus:
`openclaw_audit_writer_rows_total`) has a fixed `outcome` label:

- `accepted`: row units admitted to the in-memory writer queue.
- `rejected_full`, `rejected_stopped`, `rejected_invalid`: row units refused
  at queue admission.
- `acknowledged`: row units removed after a successful worker response.
  Duplicate, no-op, and retention-expired writes can acknowledge without adding
  a retained row.
- `failed`: row units removed after a returned error, with no preceding
  unknown worker outcome for that queued request.
- `unconfirmed`: row units removed without a confirmed result, including
  exhausted unknown-outcome retries, an absent worker result, or a returned
  error after an earlier unknown attempt.
- `shutdown`: row units abandoned at shutdown without awaiting another
  attempt. This is a queue disposition, not proof that no earlier attempt
  committed. Submitted operations remain joined and are accounted from their
  actual result; they are not counted as discarded waiting work.

One row unit is one request except a paired run, which costs two. These are
the writer's 4,096-unit capacity units, not physical rows across audit companion
tables, globally unique events, or a completeness denominator. Batches contain
up to 32 **requests**. Internal replay retains the admission and accounts its
terminal disposition once. A caller offering the same logical source again is
another admission; storage deduplication remains independent.

Collection-ineligible inputs are excluded. Buffered run starts have not entered
the writer queue and are reported separately. A terminal pair rejected by the
writer can leave its start buffered for a later offer, so a rejection count is
not a count of permanently lost logical records.

Counters are cumulative and non-durable within one process. They reset when
that process restarts. Repeated snapshots and same-meter OTEL service restarts
do not recount them. A newly started exporter can receive the existing process
total; it is not a count of activity only since that exporter started. An abrupt
process exit can lose both audit evidence and unsampled health increments.

### Backlog and uncertainty

The exporters also expose current pending requests and row units, in-flight row
units, retrying writers, buffered run starts, pending run terminals, and the
oldest pending and buffered-start ages. In-flight units are a subset of pending
units, not an additional backlog. Ages use a monotonic clock and reset to zero
when their population is empty. They are observation-time backlog ages, not
database commit latency or evidence that an individual execution is missing.

Retry schedules include maintenance backoff. Unknown-outcome counts measure
worker attempts, not lost records. Maintenance-error counts remain separate
from activity-write dispositions. Use the existing worker-request timing
metrics for the `audit.writer.process` operation rather than interpreting
queue age as worker execution duration.

For operations:

- Alert on increases in rejected, failed, unconfirmed, or shutdown dispositions
  according to the installation's evidence requirements; do not add these
  populations together as confirmed data loss.
- A growing oldest-pending age with pending rows identifies delayed settlement.
  Pair it with retries, worker timing, and Gateway responsiveness to investigate
  contention or storage trouble.
- Backlog returning to zero establishes queue recovery, not restoration of
  previously abandoned evidence.
- A long-lived buffered start can simply be a running agent. Do not alert on
  its age alone as a writer failure.
- Check collection settings, retention, and the inspector's existing
  unknown/unsupported states before explaining an empty audit query. Aggregate
  process metrics cannot identify why one execution lacks a row.

Choose thresholds from a same-workload baseline and the operator's acceptable
evidence delay. Fault tests should compare independent database/public-read
results with these signals, confirm the injected fault, and measure detection
and recovery. A failed setup or unobserved fault is not a successful test.
External traces and metrics do not turn the best-effort ledger into a lossless
archive.

## Storage, retention, and migration

The Gateway's shared-state backend owns activity, execution evidence, and
administrative change history. By default this is SQLite at
`state/openclaw.sqlite` under the state directory. Check the Gateway's
effective `state` engine (`database.families.state.engine`, or
`database.engine` if unset). On PostgreSQL, that path is a
[local anchor](/reference/database-engines#anchors-and-backups), not a SQLite
copy of the audit rows; the matched PostgreSQL schema stores them.

The shared-state worker executes audit writes and maintenance off the Gateway
thread. Activity queries do not return rows older than 30 days, even before
physical pruning. The activity ledger can prune rows sooner when it reaches its
100,000-row cap. Expired rows are pruned during startup, hourly maintenance,
and later writes. Each ledger or progress cleanup
transaction deletes at most 1,024 expired rows and schedules more work until
settled. Retention maintenance keeps running even when collection is disabled.

Administrative change history keeps the latest 50,000 entries per journal
scope, rather than using the activity ledger's 30-day cutoff.

Outbound `queued` and `platform-started` records live in the narrowly owned
`outbound_message_progress` table. The table is created if needed on
the first enabled progress write, remains absent after startup, read-only
inspection, disabled collection, and terminal-only delivery, and does not
advance the state schema version. Missing under read-only inspection means no
retained progress. It is capped at 200,000 rows with the same 30-day retention.
Terminal `message.outbound.finished` rows stay in `audit_events`, so a compatible
older Gateway can open and use the database while ignoring the additive table.
Exact terminal linkage lives in the lazy
`outbound_message_execution_bindings` companion rather than changing the
released `audit_events` shape. It is created only for a host-validated exact
binding; run-only terminal writes leave it absent. Compatible older Gateways
ignore this additive table as well.

Upgrading from a Gateway with the earlier run/tool-only ledger migrates the
schema automatically at startup (or via `openclaw doctor --fix`); existing
rows and their ledger sequences are preserved.

Execution identity contexts also live in the shared state database. Stored
rows are keyed by unique execution and context ids; `runId` is a non-unique,
indexed correlation. Their
additive table is created lazily on first use without a schema-version bump.
Fresh and upgraded installations do not populate identity contexts until an
operator enables collection.
First-use schema creation, HMAC-key access, canonical context construction, and
persistence happen in the process-owned audit queue drain, never in
agent admission. On SQLite, audit writes use the shared worker's busy timeout. A
competing writer can delay that worker until the timeout, while the Gateway
thread remains nonblocking. Failed lock attempts retain FIFO retries with
bounded asynchronous backoff.
Contexts are retained for 30 days and capped at 100,000 rows. Exact-execution
inspection and run discovery never return a context, candidate, or admission
decision after that context is older than 30 days, even if physical cleanup
has not run. Expired
rows are pruned during Gateway startup, hourly audit maintenance, and later
context writes, with at most 1,024 identity-context rows removed per write or
maintenance tick. Maintenance continues when collection is disabled. An older
build ignores this table.

Immediately after expiry, inspection can report the run as `unsupported` while
the expired row still proves only that its identity context became unavailable;
no expired fields or decisions are returned. After bounded cleanup, the same
lookup can become `unknown` if no separately retained best-effort activity
remains. That transition does not prove the run did not occur. These limits
make the inspector an operational diagnostic surface, not a compliance
archive.

Terminal approvals remain in their owner-native `operator_approvals` table for
30 days. Inspection applies that cutoff even when physical pruning has not run.
The additive `execution_decision_facts` table is reserved for action boundaries
that have no owner-native durable record, including portable message actions,
policy denials, and early intentional suppressions. It is created lazily on
first generic fact write, retains facts for 30 days, caps the table at 250,000
rows, and prunes at most 1,024 rows per write or maintenance tick. Approval
paths never write this table. Its facts and approval rows are authoritative for
their recorded decisions. Delivery to the generic table uses the bounded audit
queue and remains best-effort until persisted; approval-owner writes do not
depend on that queue. The activity ledger cannot recreate either source after
loss.

Identity and decision overflow cleanup uses the existing timestamp/id indexes to
find the retention boundary. Each write deletes the oldest overflow rows within
the budget left after expiry cleanup, without building a set of all retained IDs.
The transaction, retention limits, and deletion order are unchanged.

Every generic decision-fact write rereads the immutable execution context and
requires the full context, execution, and run tuple. Projection validates the
same tuple again; a mismatch is `unknown`, not reassigned by context or run
correlation alone.

## Querying

The Gateway runs `audit.list` and `audit.activity.list` queries on the shared
state database worker so SQLite work does not block request handling. Filters
and the retention cutoff are captured when each read starts; sequence cursors,
result limits, and the existing `operator.read` permission are unchanged.

`audit.run.inspect` uses the existing read-only worker for identity discovery
and receipt queries. Missing databases and optional audit tables remain absent;
inspection does not migrate state or join the audit writer queue. Each request
captures its selectors, cursors, limits, and retention clock before yielding.

- CLI: [`openclaw audit`](/cli/audit) with filters for agent, session, run,
  kind, status, direction, channel, time bounds, and cursor paging.
- Gateway RPC: `audit.activity.list` (requires `operator.read`) returns the
  versioned V1 activity event union; the shipped `audit.list` RPC is unchanged
  for older run/tool clients. See
  [Gateway protocol](/gateway/protocol/ledgers#audit-ledger-rpc).
- Identity RPC: `audit.run.inspect` (requires `operator.read`) accepts one
  `executionId` for exact inspection or one `runId` for bounded discovery. It
  returns the immutable V1 context plus paged safe displays for admission,
  approval, owner-native outbound message, and generic decision records for an
  exact match, or a typed ambiguous candidate page with an empty display array
  when a run has multiple executions. Raw owner receipts remain private to the
  aggregation and storage owners.

## Maintainer invariants

Changes to identity producers, storage, and inspection must preserve these
boundaries alongside the operator behavior above:

- Only byte-identical replay of the stored record is treated as a duplicate. Retries, fallbacks, and
  recovery reuse the original admission identity.
- The parent approval row is the sole authorization owner. Its optional identity
  companion persists identity only for an exact host-validated source-run binding
  under explicit collection opt-in; disabled and unbound paths leave the table
  absent. It must not change approval decisions when provenance is missing,
  deleted, or corrupt. Do not add eager creation, late binding, dual writes,
  fallback readers, sidecars, or schema-version workarounds. Changes require
  enabled, disabled, integrity, downgrade, older-reader open/use, and
  candidate-reopen proof.
- Invoker evidence is tri-state: tagged principal-bearing input is `present`,
  tagged principal-less input is `unknown`, and omission alone is `absent`.
  Validate the closed raw variant before projection or field dropping; reject
  malformed, mixed, untagged, or extra-field input instead of normalizing it.
- Generic decision facts require an explicit product-boundary producer and an
  operator retention opt-in. The 30-day bound does not authorize default
  collection. Producers use admission's shared `AuditEventWriter` FIFO; never
  write the generic store directly, create another writer/key, or pseudonymize
  locally. The writer alone HMAC-projects raw references before persistence.
- `enforced` receipt coverage is diagnostic, not authority: emit it only when
  the owner changed the outcome and the exact context/execution/run tuple
  validates. After awaited work, synchronously revalidate the exact live owner
  immediately before the sink, with no intervening await. Stale, released,
  replaced, or throwing authority emits no receipt, not `unknown`. Same-run
  wrappers compose owner predicates; distinct admitted runs start new predicate
  roots. Insufficient decision evidence remains `unknown`.
- Display trust comes from owner-held call-path provenance, never
  receipt-controlled `source.owner` or prose. Pair every selected owner row or
  event with its required opaque selector from the same query/page result.
  Never derive or requery selectors from private receipt, resolution, or event
  identifiers, or drop corrupt, oversized, or unlinked outcomes.
- Admission validates a recursively owned, enumerable, accessor-free data
  snapshot constructed from descriptors before schema checks or ordinary
  property reads. Inherited properties are absent; accessors never run.
  Admission may only validate, bound, freeze, and enqueue: no synchronous
  SQLite, schema, filesystem, HMAC-key, or readiness work. Audit failure never
  delays or aborts execution.
- Public Plugin SDK ingress strips private recovery/admission authority,
  including JavaScript extra and inherited properties.
- Host-minted participant evidence is redeemed once against the finalized
  context and exact plugin record/lifecycle epoch. Mixed participants may remove
  sender-derived authority only; never widen or erase independent tools, grants,
  routing, or approval authority.
- Ask before changing reader scope, default-off collection, retained fields,
  the 30-day cutoff, maintenance/row bounds, or schema/protocol contracts.

## Related

- [Audit records CLI](/cli/audit)
- [Configuration reference](/gateway/config-observability#audit)
- [Gateway protocol](/gateway/protocol/ledgers#audit-ledger-rpc)
- [OpenTelemetry](/gateway/opentelemetry)
