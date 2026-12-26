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

The Gateway keeps a record of which agents ran, which tools they used, and how each
action ended. It can also record whether messages were received and delivered.

It never stores prompts, message bodies, tool arguments, tool results,
attachments, filenames, URLs, command output, or raw error text.

## Choose the right audit view

| Question                                               | View                                                                                                                                                                                                                       |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run, tool, or message activity                         | [`openclaw audit`](/cli/audit). `--run <id>` filters activity by run correlation, not by exact execution.                                                                                                                  |
| Identity and decisions for one execution               | `openclaw audit --run <id> --explain` to find executions, then `openclaw audit --execution <id> --explain`. Or use the Control UI's [Run inspector](/web/control-ui/settings#activity-tab). Identity collection is opt-in. |
| Administrative changes                                 | **Recent changes** on Ask OpenClaw ([Change history](/cli/openclaw#change-history)), or the `openclaw.changes.list` RPC (`operator.admin`).                                                                                |
| A terminal operator approval without an execution link | [Approval history](/gateway/protocol/rpc-devices-nodes-and-approvals#approval-families)                                                                                                                                    |

An empty result means only that no matching evidence was retained. Check that you are
querying the Gateway that handled the action, with the right selector and time range, and
that collection was enabled at the time.

## Record families

| Family       | Actions                                                                            | Default |
| ------------ | ---------------------------------------------------------------------------------- | ------- |
| Agent runs   | `agent.run.started`, `agent.run.finished`                                          | on      |
| Tool actions | `tool.action.started`, `tool.action.finished`                                      | on      |
| Messages     | `message.inbound.processed`, `message.outbound.{queued,platform-started,finished}` | off     |

See [Audit records](/cli/audit) for the fields and query filters.

Settings under [`logging.audit`](/gateway/config-observability#audit) apply to new events
without a Gateway restart:

| Key                               | Default | Effect                                                     |
| --------------------------------- | ------- | ---------------------------------------------------------- |
| `logging.audit.enabled`           | `true`  | Run and tool events. `false` stops all collection.         |
| `logging.audit.messages`          | `off`   | Message lifecycle events.                                  |
| `logging.audit.executionIdentity` | `false` | Run identity contexts. Also needs `logging.audit.enabled`. |

## Message lifecycle events

Choose message audit metadata in **Settings → Advanced → Logging**, or set
`logging.audit.messages`:

- `off` (default): no message records.
- `direct`: only messages in direct conversations.
- `all`: direct, group, and channel messages.

**Inbound** rows are written when an accepted message reaches core dispatch, including
duplicates. **Outbound** rows record sent, suppressed, failed, or `unknown` for sends that
a crash left ambiguous. Each logical reply payload gets one row per stage; `resultCount`
covers chunks.

### Conversation-kind classification

`direct` mode is a privacy boundary. A message is recorded as direct only when the
destination proves it. Otherwise it is classified as `group` or `unknown` and not recorded
in `direct` mode. Channels that do not declare chat types may therefore record fewer rows.

## Run identity inspection

Run identity records who or what started a run. It is off by default. Enable it for new
runs:

```bash
openclaw config set logging.audit.executionIdentity true
```

Setting it to `false` stops new contexts at once. Retained contexts stay inspectable until
their 30-day expiry. Enabling it does not backfill earlier activity.

Each turn gets its own `executionId`. A `runId` can match several executions. The result
shows who or what started the turn, how it arrived, which agent ran, on whose behalf, which
grants applied, and any parent or child run.

Query with `audit.run.inspect` or
[`openclaw audit --execution <id> --explain`](/cli/audit). Diagnostic states:

| State              | Meaning                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `unknown`          | The run or execution is not known, or expected context is corrupt, unreadable, or missing.                               |
| `unsupported`      | Activity shows the run, but no context is available, for example because collection was off or the context just expired. |
| `ambiguous`        | Several executions match the `runId`. Select one of the returned `executionId` candidates.                               |
| `unattributed`     | The run has no usable invoker.                                                                                           |
| `attribution-only` | An invoker is known but was not evaluated for authorization.                                                             |

What each source can prove:

- **Control UI and Gateway clients:** a durable profile supplies a pseudonymized person invoker. A paired device never becomes a person. The [shared owner profile](/concepts/user-model) gives attribution, not a verified personal login.
- **Channels:** a participant is recorded only when the channel plugin proves it. OpenClaw never guesses one from `SenderId`, `From`, or session keys. `boundary-verified` means verified inside OpenClaw, not checked with the remote service.
- **Webhooks:** `/hooks/agent` and mapped requests stay unattributed. A mapping id names only the ingress source.
- **`sessions_spawn`, `sessions_create`, and agent-initiated `sessions_send`:** the calling agent is the invoker, and a verified human requester is recorded as `representedSubject`. This does not mean that person approved the call.
- **Session sharing:** in member listings, `addedBy` contains only a real principal id. `addedByState: "unknown"` means the actor could not be identified.
- **ACP runtimes:** the prompt submission is recorded. Actions inside an external runtime without a callback are reported as unsupported evidence.

### Decision receipts

Receipts explain recorded decisions. Their coverage says how strong the evidence is:

| Coverage           | Meaning                                                         |
| ------------------ | --------------------------------------------------------------- |
| `enforced`         | The recorded decision changed whether the action could proceed. |
| `attribution-only` | The result was observed. It does not prove authorization.       |
| `unknown`          | Evidence is missing, mixed, or inconsistent.                    |

- Run admission reports outcome `not-applicable`. Cron receipts are `attribution-only`.
- Channel admission is `enforced` only when every contributing decision checked the participant. Open or wildcard policy is `attribution-only`.
- A `before_tool_call` block, and a hook error that blocks execution, are enforced plugin gates.
- For plugin-owned node actions, the Gateway checks are enforced, but a node-reported success is attribution-only.
- Outbound delivery appears as `queued`, `platform-started`, `delivered`, `failed`, `unknown`, or `suppressed`.
- Session-tool denials and results are shown as an unverified `decision.record`. A **Recorded authority subject** is a pseudonym, not proof of intent or approval.

Operator approvals, including operator-routed native Codex prompts, map to these reason
codes:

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

Allowed, denied, expired, and cancelled rows are `enforced`. Rows with a missing or wrong
binding are `unknown`. When an approval names a run whose context is missing, inspection
returns `decision_context_link_missing`. Receipts never include the command, arguments,
path, environment, or reviewer device. Codex auto-review, full-access policy, and native
hook decisions have no operator approval receipt. An approval does not prove that the
approved action ran.

<Warning>
Everyone with `operator.read` in the same Gateway can read this identity evidence. The scope is not isolation between hostile tenants. Use separate Gateways when operators must not share this data.
</Warning>

## Privacy model

Message records never store raw platform identifiers. Account, conversation, message, and
target identifiers are exported only as keyed pseudonyms
(`hmac-sha256:v1:<keyId>:<digest>`):

- Pseudonyms are stable within one installation, so rows about the same conversation correlate.
- This is **correlation, not anonymization**. Anyone with read access to the state database also has the key and can test candidate identifiers. RPC and CLI exports never include the key.
- If the key is missing or corrupt while message rows are retained, the Gateway drops new message records instead of rotating the key.

Run and tool records keep `sessionKey` and `sessionId`, and session keys can contain
platform account or peer ids. Message records omit both.

Identity contexts pseudonymize runtime, invoker, ingress, assurance, grant, and delegation
references. Agent, context, execution, and run ids stay visible to operators. Display
labels are secret-redacted and limited to 128 characters. Contexts never contain message
text, commands, arguments, paths, credentials, or environment values.

Audit exports remain sensitive even without content. Protect them like other operator
records.

## Coverage and proof limits

The ledger is best-effort. It shows what was recorded, not everything that happened:

- **Absence of a row proves nothing.** Messages dropped before admission, sends that bypass shared durable delivery, queue overflow, storage failures, and crashes can leave no record.
- A run's start record becomes visible when the turn ends. Until then, run inspection can report a running turn as unknown.
- Recording never delays or aborts a run. The first queue overflow logs a warning in the [Gateway logs](/cli/logs); later ones in the same process do not.

This is not a lossless compliance archive. If you need one, use an external system fed by
[OpenTelemetry](/gateway/opentelemetry) or channel-level tooling.

## Detecting audit degradation

The existing diagnostics exporters report process-wide `audit.health` snapshots.
This internal diagnostic event contains only aggregate counts and ages. It adds
no audit rows, identifiers, content, collection opt-ins, or authorization evidence.
Enable the [OpenTelemetry](/gateway/opentelemetry) or
[Prometheus](/gateway/prometheus) metrics exporter to see these series. If you
installed the exporter separately, update it to a version that supports audit
health. Updating the Gateway alone does not add these series to an older exporter.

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
  error or shutdown abandonment after an earlier unknown attempt.
- `shutdown`: row units abandoned at shutdown without awaiting another
  attempt and without a preceding unknown outcome. Submitted operations remain
  joined and are accounted from their actual result; they are not counted as
  discarded waiting work.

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
total; it is not a count of activity only since that exporter started. On graceful
Gateway shutdown, exporters can observe the settled queue before they stop. This
does not guarantee a final Prometheus scrape or collector delivery. An abrupt
exit can lose both audit evidence and unsampled health increments.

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

By default, audit data lives in SQLite at `state/openclaw.sqlite` under the state
directory. With a PostgreSQL `state` engine (`database.families.state.engine`, or
`database.engine` if unset), PostgreSQL stores it and that path is only a
[local anchor](/gateway/postgresql#what-stays-local).

| Data                                                | Retention | Row cap                                 |
| --------------------------------------------------- | --------- | --------------------------------------- |
| Activity ledger                                     | 30 days   | 100,000                                 |
| Outbound progress (`outbound_message_progress`)     | 30 days   | 200,000                                 |
| Identity contexts                                   | 30 days   | 100,000                                 |
| Generic decision facts (`execution_decision_facts`) | 30 days   | 250,000                                 |
| Terminal approvals (`operator_approvals`)           | 30 days   | -                                       |
| Administrative change history                       | -         | Latest 50,000 entries per journal scope |

Queries never return data older than its limit. Old data is removed even when collection is
off.

Upgrade and downgrade:

- Upgrading migrates the ledger at startup, or with `openclaw doctor --fix`, and keeps existing rows.
- Older readers show decision receipts that contain a recorded authority subject as corrupt or unknown. Upgrading again restores access.
- An older build can still refuse to open a database with a newer schema version.

See the [versioning contract](/reference/database-schemas/versioning).

## Querying

All methods require `operator.read`:

| Method                         | Use                                                                                                |
| ------------------------------ | -------------------------------------------------------------------------------------------------- |
| [`openclaw audit`](/cli/audit) | Filters for agent, session, run, kind, status, direction, channel, time bounds, and cursor paging. |
| `audit.activity.list`          | The versioned V1 activity event union.                                                             |
| `audit.list`                   | Run and tool events for older clients.                                                             |
| `audit.run.inspect`            | Exactly one `executionId` or `runId`.                                                              |

`audit.run.inspect` returns the V1 context and a required `decisionDisplays` array with at
most 100 displays per page, or at most 50 candidate executions when the run is ambiguous.
It never returns raw receipts. Cursors are opaque. Old `t:` and `f:` cursors return
`decision cursor is no longer retained; restart inspection without --cursor`. See
[Gateway protocol](/gateway/protocol/ledgers#audit-ledger-rpc).

<a id="evidence-sources" />

## Maintainer invariants

Changes to identity producers, storage, and inspection must keep these rules:

- Ask before changing reader scope, default-off collection, retained fields, the 30-day cutoff, row bounds, or schema and protocol contracts.
- Audit failure never delays or aborts execution. Admission only validates, bounds, freezes, and enqueues; it does no synchronous database, filesystem, or key work.
- Link evidence only through the exact context, execution, and run tuple, never through `runId` alone. Retries, fallbacks, and recovery reuse the original admission identity. Missing or mismatched evidence stays `unknown`.
- Emit `enforced` only when the owner changed the outcome. After awaited work, recheck the live owner immediately before writing. Stale authority emits no receipt.
- Invoker evidence is `present`, `unknown` (tagged without a principal), or `absent` (omitted). Reject malformed input instead of normalizing it.
- The approval row is the only authorization owner. Its identity companion must not change approval decisions. Do not add eager creation, late binding, dual writes, fallback readers, or sidecars.
- Generic decision facts need an explicit producer and operator opt-in, and go through the shared audit writer, which alone pseudonymizes references.
- Display trust comes from owner-held provenance, never from receipt contents. Do not derive selectors from private identifiers.
- Plugins cannot mint participant evidence. Participant checks may only remove sender-derived authority.

## Related

- [Audit records CLI](/cli/audit)
- [Configuration reference](/gateway/config-observability#audit)
- [Gateway protocol](/gateway/protocol/ledgers#audit-ledger-rpc)
- [OpenTelemetry](/gateway/opentelemetry)
