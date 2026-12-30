---
doc-schema-version: 1
summary: "CLI reference for activity records, execution identity, and decision receipts"
read_when:
  - You need to answer who ran an agent or tool, when it ran, and how it ended
  - You need content-free inbound or outbound message lifecycle metadata
  - You need a bounded, redaction-safe activity export
title: "Audit records"
---

# `openclaw audit`

Query the Gateway's activity history: which agents and tools ran, when, and how each run ended. Records hold metadata only, never message text or tool arguments. They are kept for 30 days.

See [Audit history](/gateway/audit) for the privacy model, limits, and what a record proves. A missing record does not prove that nothing happened.

```bash
openclaw audit
openclaw audit --agent main --status failed
openclaw audit --session "agent:main:main" --after 2026-07-01T00:00:00Z
openclaw audit --run 8c69f72e-8b11-4c54-98d5-1a3dd67450c3
openclaw audit --run 8c69f72e-8b11-4c54-98d5-1a3dd67450c3 --explain
openclaw audit --execution 5da4c4c3-e1c9-4c95-a17d-6e5c10fd45cf --explain --json
openclaw audit --kind tool_action --limit 50 --json
openclaw audit --kind message --direction outbound --channel telegram --json
```

## Turn collection on

| Setting                           | Default | Records                                                  |
| --------------------------------- | ------- | -------------------------------------------------------- |
| `logging.audit.enabled`           | `true`  | Agent runs and tool actions. The other settings need it. |
| `logging.audit.messages`          | `off`   | Messages. Set `direct` for direct chats only, or `all`.  |
| `logging.audit.executionIdentity` | `false` | Who or what started each run. Needed for `--explain`.    |

```bash
openclaw config set logging.audit.executionIdentity true
```

Changes apply to new events without a restart. Earlier activity is not added.

`openclaw agent exec` deletes its state, including audit records. To keep them, use `--state-dir <dir>` and query through a Gateway that uses that directory.

## Filters

| Flag                                              | Description                                                                                                       |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `--agent <id>`                                    | Exact agent ID.                                                                                                   |
| `--session <key>`                                 | Exact session key. Message records have no session key, so they never match.                                      |
| `--run <id>`                                      | Exact run ID.                                                                                                     |
| `--execution <id>`                                | Exact execution ID. Requires `--explain`.                                                                         |
| `--kind <kind>`                                   | `agent_run`, `tool_action`, or `message`.                                                                         |
| `--status <status>`                               | `started`, `succeeded`, `failed`, `cancelled`, `timed_out`, `blocked`, or `unknown`.                              |
| `--direction <direction>`                         | `inbound` or `outbound` messages.                                                                                 |
| `--channel <channel>`                             | Exact message channel.                                                                                            |
| `--after <timestamp>`<br />`--before <timestamp>` | Inclusive ISO timestamp or Unix milliseconds.                                                                     |
| `--limit <count>`                                 | Records per page, 1 to 500. Default: `100`. With `--explain`: up to 100 decisions or 50 executions, default `50`. |
| `--cursor <sequence>`                             | Continue from `nextCursor` in the previous JSON page.                                                             |
| `--explain`                                       | Explain one run. Requires `--run` or `--execution`, and accepts only `--limit`, `--cursor`, and `--json`.         |
| `--json`                                          | Output JSON.                                                                                                      |

<a id="recorded-events" />

### Read the results

Results are newest first. `-` means the value is not known. `unknown` status means the runtime did not report how the action ended; it is not a success.

For inbound messages, `durationMs` is the processing time and `resultCount` counts replies. For outbound messages, `durationMs` includes queue time and `resultCount` counts platform sends.

<Warning>
Audit output has no message text, but it still links agents, sessions, and people over time. Protect exports like other private records. Everyone with `operator.read` on the Gateway can read them.
</Warning>

<a id="discover-and-explain-executions" />

## Explain a run

A run ID can cover several executions, for example when a run is recovered. If `--run <id> --explain` finds more than one, it lists them and you pick one:

```bash
openclaw audit --execution <execution-id> --explain
```

The report shows:

1. **Identity**: who or what started the run, through which entry point, and which agent ran.
2. **Authority**: the grants that applied.
3. **Lineage**: the parent run, if any.
4. **Decisions**: admission, approvals, message delivery, and cron events for the run.
5. **Missing evidence** and **Next steps**.

Each field is `present`, `absent`, `unknown`, or `unsupported`. OpenClaw does not guess a person from a session key, device, display name, or shared credential. A direct local run shows `local-cli` with no person. See [Run identity inspection](/gateway/audit#run-identity-inspection) for what each source can prove, and [Decision receipts](/gateway/audit#decision-receipts) for coverage values and approval reason codes.

Message delivery uses these reason codes:

| Code                               | Meaning                                                       |
| ---------------------------------- | ------------------------------------------------------------- |
| `message_queued`                   | The message is in the delivery queue.                         |
| `message_platform_started`         | The channel started to send it.                               |
| `message_delivered`                | The platform confirmed it.                                    |
| `message_delivery_failed_<stage>`  | It failed at `queue`, `platform_send`, or an `unknown` stage. |
| `message_delivery_unknown_<stage>` | The result is unclear. Check the chat before you resend it.   |
| `message_suppressed_<reason>`      | It was not sent on purpose.                                   |

If the explanation is not available:

- `gateway_upgrade_required`: upgrade the Gateway and run the command again.
- The run is very recent: wait for it to finish and retry.
- Collection was off, or the record is older than 30 days: the evidence cannot be recovered.
- `decision cursor is no longer retained; restart inspection without --cursor`: run the command again without `--cursor`.

## Gateway RPC

Both methods require `operator.read`. See [Gateway protocol](/gateway/protocol/ledgers#audit-ledger-rpc).

`audit.activity.list` accepts the same filters and returns `{ "events": AuditActivityEventV1[], "nextCursor"?: string }`, with up to 500 events:

```bash
openclaw gateway call audit.activity.list --params '{"channel":"telegram","limit":50}'
```

`audit.run.inspect` accepts exactly one of `runId` or `executionId`:

```bash
openclaw gateway call audit.run.inspect \
  --params '{"executionId":"5da4c4c3-e1c9-4c95-a17d-6e5c10fd45cf","decisionLimit":50}'
```

| Parameter         | Description                                        |
| ----------------- | -------------------------------------------------- |
| `decisionLimit`   | Decisions per page, 1 to 100.                      |
| `decisionCursor`  | Continue from `nextDecisionCursor`.                |
| `executionLimit`  | With `runId`: executions per page, 1 to 50.        |
| `executionCursor` | With `runId`: continue from `nextExecutionCursor`. |

It returns `schemaVersion`, `run`, `identity`, `decisionDisplays`, `coverage`, and the optional `nextDecisionCursor` and `nextExecutionCursor`. When several executions match, `identity` is `ambiguous` and `decisionDisplays` is empty.

On an older Gateway, the CLI uses `audit.list`, which covers runs and tools only. `--kind message`, `--direction`, and `--channel` then fail with an upgrade message.

## Related

- [Audit history](/gateway/audit)
- [Gateway protocol](/gateway/protocol/ledgers#audit-ledger-rpc)
- [Sessions](/cli/sessions)
- [Cron jobs](/automation/cron-jobs)
