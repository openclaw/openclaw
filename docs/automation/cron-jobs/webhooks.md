---
doc-schema-version: 1
summary: "Gateway HTTP hooks that let an external service wake an agent or submit a turn"
read_when:
  - Letting an external service call OpenClaw over HTTP
  - Enabling, authenticating, and smoke-testing hook endpoints
  - Debugging a hook request status code
title: "Inbound webhooks"
sidebarTitle: "Inbound webhooks"
---

Gateway HTTP hooks: how an external service calls OpenClaw to wake an agent or submit an agent turn. Part of the [Automations](/automation/cron-jobs) guide.

## Webhooks

Gateway HTTP hooks let an external service wake an agent or submit an agent turn.
They are disabled by default. These endpoints are separate from [internal event
hooks](/automation/hooks) (`HOOK.md` handlers). They also differ from
outbound automation webhook delivery: here, the external service calls OpenClaw.

### Enable and test an agent hook

Start with a running Gateway and an agent that can complete a normal turn. Merge
this into your config, replacing the token with a long random value and `main`
with the intended configured agent:

```json5
{
  hooks: {
    enabled: true,
    token: "<long-random-hook-token>",
    path: "/hooks",
    allowedAgentIds: ["main"],
    allowRequestSessionKey: false,
  },
}
```

When hooks are enabled, use a dedicated URL path such as `/hooks` or `/api/hooks`.
The Gateway removes trailing slashes but rejects root paths, leading double slashes,
backslashes, and dot segments (`.` or `..`, including percent-encoded forms).
It also rejects paths that otherwise change during URL parsing. Encoded slashes
(`%2F` or `%2f`) stay literal; they do not separate path segments.

Use a token dedicated to hooks, not the Gateway auth token or password. On the
Gateway host, validate the config, restart the Gateway (or restart a foreground
process), and watch the logs:

```bash
openclaw config validate
openclaw gateway restart
openclaw logs --follow
```

In another terminal, send a harmless test. Replace the token, agent id, and port:

```bash
curl --include http://127.0.0.1:18789/hooks/agent \
  -H 'Authorization: Bearer <long-random-hook-token>' \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: webhook-smoke-001' \
  --data '{"message":"Summarize this test event: the sample import completed.","name":"Webhook smoke test","agentId":"main","deliver":false}'
```

The expected admission response is HTTP `200`:

```json
{ "ok": true, "runId": "<hook-request-run-id>" }
```

This means the run was admitted. It does **not** mean the model finished, a tool
succeeded, or a message was delivered. A request can wait up to 15 seconds for
admission.

To get the execution and delivery result in the same request, add
`"waitForCompletion": true` to the `/hooks/agent` payload. The response returns
HTTP `200` when the run settles:

```json
{
  "ok": true,
  "runId": "<hook-request-run-id>",
  "completion": {
    "status": "ok",
    "replyDisposition": "silent",
    "delivered": false,
    "deliveryAttempted": true,
    "deliverySuppressionReason": "silent"
  }
}
```

`replyDisposition` is `visible`, `silent`, or `empty`, without the reply text.
Execution and delivery failures after admission appear in `completion`, not as
HTTP errors. `deliveryError`, when present, is always `"delivery-failed"`; the
response never includes model output or private details. Send an
`Idempotency-Key` header so a lost response can be replayed without running again.

In `openclaw logs --follow`, search for `hook agent run completed` and the HTTP
`runId`. `status=ok` without a delivery error logs at info level; other statuses
(including skipped), thrown errors, and delivery errors log at warn level. For
this `deliver: false` test, expect `status=ok` with no announcement. `status=ok`
with `deliveryError` means delivery failed after a successful run; it is not
retried.

Completion records include `agentId`, `jobId`, hook name and source path,
`logicalSessionKey`, and, when available, `sessionId` and `sessionKey`.
Diagnostics are redacted and capped at 500 characters per string. Successful
output is not logged; read it in the agent's run session. The HTTP `runId` is not
an automation job ID for `openclaw automations runs`.

`sessionMode` defaults to `isolated`, so each request gets a fresh run session
with a generated `hook:<uuid>` key. A fixed `defaultSessionKey` serializes
requests that share it, even in isolated mode.

### Authentication

Every request must include the hook token via one of these headers:

- `Authorization: Bearer <token>` (recommended).
- `x-openclaw-token: <token>`.

Query-string `?token=...` authentication is rejected. Send JSON with
`Content-Type: application/json`. All hook endpoints accept `POST` only. The
[Hooks reference](/gateway/config-hooks#hooks) lists payload fields,
limits, routing policy, and error responses.

<AccordionGroup>
  <Accordion title="POST /hooks/wake">
    Enqueue a trusted notification for the selected agent's main session. Immediate wakes use ordinary session execution:

    ```bash
    curl --include http://127.0.0.1:18789/hooks/wake \
      -H 'Authorization: Bearer <long-random-hook-token>' \
      -H 'Content-Type: application/json' \
      --data '{"text":"The sample import completed","mode":"now","agentId":"main"}'
    ```

    HTTP `200` includes `eventOutcome: "queued"`, or `"coalesced"` when the same wake is already the most recent pending event. With `mode: "now"`, the response confirms admission, not execution or delivery; the event waits behind existing work in that session. The legacy `mode: "next-heartbeat"` queues the event for a scheduled turn in that session, skipping plugin commands and automations with a condition; if no eligible turn exists, the request fails. Use `mode: "now"` or schedule a session turn without a condition.

    HTTP `503` means the session queue is full, or the only eligible reminder is still running. Nothing is saved; retry after the session catches up. This also applies to mapped wake actions.

    A supplied `agentId` must name a configured agent. Supply it explicitly when the fleet has no implicit or retained legacy owner. A caller-selected `sessionKey` requires `mode: "now"`, `hooks.allowRequestSessionKey: true`, and the configured prefix policy; deferred wakes use the main session.

    Wake text is a system event, not an isolated, safety-wrapped email reader turn. Send only a short notification you control. Route raw email, documents, or other untrusted content through an `agent` action with a restricted reader.

  </Accordion>
  <Accordion title="POST /hooks/agent">
    Submit an agent turn with a required `message`. Optional routing, model, thinking, timeout, and duplicate-request protection fields are documented in the [payload reference](/gateway/config-hooks#hook-agent-payload).

    Keep `sessionMode: "isolated"` for fresh context. Set `"persistent"` only when repeated events should reuse prior context: direct requests then require an explicit `sessionKey`, `hooks.allowRequestSessionKey: true`, and nonempty `hooks.allowedSessionKeyPrefixes`.

    When supplied, `sessionKey` must be a nonempty string. Malformed or blank keys return `400` instead of silently selecting a default or generated session key.

    For direct channel delivery, supply both a concrete `channel` and `to`; add `accountId` to select an enabled channel account. Supplying only part of a destination, using `channel: "last"`, or selecting an invalid account returns `400` before dispatch. Direct hooks do not inherit the main session's last recipient.

    With no destination, the default `deliver: true` allows a completion system event on the target agent's main session. Set `deliver: false` to suppress successful announcements and ignore destination fields; completion is logged instead. Non-ok outcomes still produce a failure event. Disabling announcement is not a tool restriction: restrict the agent's tools separately if it must not send messages.

  </Accordion>
  <Accordion title="Mapped hooks (POST /hooks/<name>)">
    Custom paths resolve through `hooks.mappings`. The first matching mapping wins, ahead of presets. Templates or trusted local JS/TS transforms turn the payload into `wake` or `agent` actions; a transform returning `null` produces HTTP `204` without a run. See [Mapping details](/gateway/config-hooks#mapping-details).

    A transform can override the configured wake timing in either direction: return `mode: "now"` or `mode: "next-heartbeat"` for a wake action, or the corresponding `wakeMode` for an agent action.

    Persistent mapped hooks require a stable mapping `sessionKey` or `hooks.defaultSessionKey`. Template-derived keys require the same caller-key opt-in and prefix policy as request keys.

    `forEach: "<key>"` fans out over a top-level payload array. Each item sees a one-element array, so the Gmail preset's `messages[0]` means the current email. Fan-out answers after about 8 seconds; pending items continue in the background and a partial batch returns non-2xx. Retrying the same batch reuses recent agent items, but this is not durable exactly-once delivery, and mapped wakes are not deduplicated. The reference covers batch caps and response shapes.

  </Accordion>
</AccordionGroup>

### Verify and troubleshoot hook requests

| Observation                | Check or next action                                                                                                                                                                    |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `401`                      | Check the hook token, not Gateway auth; check that the proxy forwards the auth header.                                                                                                  |
| `404`                      | Check `hooks.enabled`, `hooks.path`, and whether the custom path matches a mapping.                                                                                                     |
| `400`                      | Read the response error: JSON, agent selection, session policy, or delivery coordinates may be invalid. Correct the request before retrying.                                            |
| `405`, `408`, or `413`     | Use `POST`; send the body promptly; stay within the documented body limit.                                                                                                              |
| `429`                      | Repeated authentication failures were throttled. Correct the token and honor `Retry-After`.                                                                                             |
| `409`                      | Resolve the target session conflict before retrying.                                                                                                                                    |
| `502` or `503`             | Check Gateway logs for preparation, capacity, or restart/suspension failures. Single-run admission timeout cancels queued work; fan-out pending work can still start.                   |
| `200`, but no chat message | Check completion logs first. `deliver: false` intentionally suppresses successful announcements; direct delivery needs both `channel` and `to`. HTTP admission does not prove delivery. |
| `204`                      | The mapping intentionally produced no actions, such as a `null` transform or an empty fan-out array.                                                                                    |

For delivery-enabled requests, confirm receipt at the intended channel and
recipient, and check warnings for `deliveryError`. `delivered: false` does not
prove failure (the agent may have sent with the `message` tool), and
`deliveryAttempted: true` does not prove receipt.

To retry an agent request, reuse its `Idempotency-Key` and payload; a replayed
`200` does not run the agent again. Use a new key for a new test. See
[hook retries](/gateway/config-hooks#hook-retries-and-fan-out).

<Warning>
Keep endpoints behind loopback, a tailnet, or a trusted reverse proxy. Use HTTPS
for remote calls and expose only the required path.

- Use a dedicated hook token and a dedicated subpath; `/` is rejected.
- Restrict `hooks.allowedAgentIds`, including the effective default-agent path.
- Keep `hooks.allowRequestSessionKey: false` unless required; when enabled, constrain `hooks.allowedSessionKeyPrefixes`.
- Treat external event content as data. Agent hook content is safety-wrapped by default, but wrapping does not remove tools or workspace access. Use a restricted agent for untrusted inputs and keep unsafe-content overrides disabled.

</Warning>
