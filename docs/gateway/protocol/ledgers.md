---
summary: "Audit ledger RPCs, scopes, cursors, and payloads"
read_when:
  - Reading the audit ledger over the Gateway protocol
title: "Gateway protocol ledger RPCs"
sidebarTitle: "Ledger RPCs"
doc-schema-version: 1
---

Read the Gateway's audit history from a client. For what is recorded, privacy, retention,
and proof limits, see [Audit history](/gateway/audit). For text queries and JSON exports,
use [`openclaw audit`](/cli/audit).

## Audit ledger RPC

| Method                | Scope           | Returns                                                                      |
| --------------------- | --------------- | ---------------------------------------------------------------------------- |
| `audit.activity.list` | `operator.read` | Run, tool, and message events, newest first.                                 |
| `audit.run.inspect`   | `operator.read` | Identity and decisions for one execution.                                    |
| `audit.list`          | `operator.read` | Run and tool events only, in the older `AuditEvent` shape for older clients. |

### `audit.activity.list`

All parameters are optional:

| Parameter                        | Values                                                                                  |
| -------------------------------- | --------------------------------------------------------------------------------------- |
| `agentId`, `sessionKey`, `runId` | Exact match. `sessionKey` matches run and tool rows only.                               |
| `kind`                           | `agent_run`, `tool_action`, or `message`                                                |
| `status`                         | `started`, `succeeded`, `failed`, `cancelled`, `timed_out`, `blocked`, or `unknown`     |
| `direction`, `channel`           | Message rows only. `direction` is `inbound` or `outbound`; `channel` is an exact match. |
| `after`, `before`                | Inclusive bounds in Unix milliseconds                                                   |
| `limit`                          | `1` to `500`                                                                            |
| `cursor`                         | `nextCursor` from the preceding page                                                    |

The result is `{ "events": AuditActivityEventV1[], "nextCursor"?: string }`.

Every event has `eventType`, `schemaVersion` (`1`), `eventId`, `sequence`,
`sourceSequence`, `occurredAt`, `kind`, `action`, `status`, `actor`, and `redaction`
(`"metadata_only"`). Other fields depend on `eventType`:

| `eventType`        | Required fields                                                   | Optional fields                                                                                                                 |
| ------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `agent_run`        | `agentId`, `runId`                                                | `sessionKey`, `sessionId`, `errorCode`                                                                                          |
| `tool_action`      | `agentId`, `runId`                                                | `sessionKey`, `sessionId`, `toolCallId`, `toolName`, `errorCode`                                                                |
| `inbound_message`  | `direction: "inbound"`, `channel`, `conversationKind`, `outcome`  | `agentId`, `runId`, `durationMs`, `resultCount`, identity references, `reasonCode`, `errorCode`                                 |
| `outbound_message` | `direction: "outbound"`, `channel`, `conversationKind`, `outcome` | `agentId`, `runId`, `durationMs`, `resultCount`, identity references, `reasonCode`, `deliveryKind`, `failureStage`, `errorCode` |

Message identity references are pseudonyms in the form
`hmac-sha256:v1:<32 hex key id>:<64 hex digest>`. Message events never include
`sessionKey` or `sessionId`. Run and tool `sessionKey` values are raw and can contain
platform account or peer ids.

Message field values:

| Field                 | Values                                                                                                                                                                                                                                                                                                         |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `conversationKind`    | `direct`, `group`, `channel`, or `unknown`                                                                                                                                                                                                                                                                     |
| Inbound `outcome`     | `completed`, `skipped`, or `failed`                                                                                                                                                                                                                                                                            |
| Inbound `reasonCode`  | `duplicate`, `reply_operation_active`, `reply_operation_aborted`, `fast_abort`, `plugin_bound_handled`, `plugin_bound_unavailable`, `plugin_bound_declined`, `plugin_bound_error`, `before_dispatch_handled`, `acp_dispatch_completed`, `acp_dispatch_failed`, `acp_dispatch_empty`, or `acp_dispatch_aborted` |
| Outbound `outcome`    | `sent`, `suppressed`, `failed`, or `unknown` (the message may have been sent)                                                                                                                                                                                                                                  |
| Outbound `reasonCode` | `cancelled_by_message_sending_hook`, `cancelled_by_reply_payload_sending_hook`, `empty_after_message_sending_hook`, `empty_after_reply_payload_sending_hook`, or `no_visible_payload`                                                                                                                          |
| `deliveryKind`        | `text`, `media`, or `other`                                                                                                                                                                                                                                                                                    |
| `failureStage`        | `platform_send`, `queue`, or `unknown`                                                                                                                                                                                                                                                                         |
| `durationMs`          | Inbound: dispatch time. Outbound: time to the final result, including queued time.                                                                                                                                                                                                                             |
| `resultCount`         | Inbound: queued reply payloads. Outbound: platform messages sent.                                                                                                                                                                                                                                              |

How `status` maps to the other fields:

| Event            | Mapping                                                                                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent run        | `started` and `succeeded` have no `errorCode`. Other statuses carry a matching `run_*` code.                                                                                  |
| Tool action      | `started` and `succeeded` have no `errorCode`. Other statuses carry a matching `tool_*` code.                                                                                 |
| Inbound message  | `succeeded` is `completed`, `blocked` is `skipped`, and `failed` is `failed` with `message_processing_failed`.                                                                |
| Outbound message | `succeeded` is `sent`, `blocked` is `suppressed` with `reasonCode`, `failed` is `failed` with `errorCode` and `failureStage`, and `unknown` is `unknown` with `failureStage`. |

When recording is disabled, the method still returns existing records until they expire.
[`logging.audit`](/gateway/config-observability#audit) controls recording; message
recording is `"off"` by default.

### `audit.run.inspect`

Send exactly one of `executionId` or `runId`. A `runId` that matches several executions
returns `ambiguous` with at most 50 candidates; ask again with one `executionId`. Decision
pages hold at most 100 entries.

Identity collection is off by default. Set `logging.audit.executionIdentity: true` and
keep the audit ledger enabled. Missing evidence does not prove that a run did not happen.

### Fall back to `audit.list`

Use `audit.activity.list` when the Gateway advertises it. When it is not advertised, an
older Gateway answers with `unknown method: audit.activity.list` or
`missing scope: operator.admin`. Retry with `audit.list` only if your filters do not use
message kind, direction, or channel.
