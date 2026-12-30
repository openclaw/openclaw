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

An external service can call the Gateway over HTTP to wake an agent or start an agent turn. Part of the [Automations](/automation/cron-jobs) guide.

## Webhooks

Gateway HTTP hooks are disabled by default. They are separate from [internal event
hooks](/automation/hooks) (`HOOK.md` handlers) and from outbound
[automation webhook delivery](/automation/cron-jobs/delivery#webhook-results).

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

The expected response is HTTP `200`:

```json
{ "ok": true, "runId": "<hook-request-run-id>" }
```

This means the run was accepted. It does **not** mean the model finished, a tool
succeeded, or a message was delivered. The response can take up to 15 seconds.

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
Execution and delivery failures appear in `completion`, not as HTTP errors.
`deliveryError`, when present, is always `"delivery-failed"`. Send an
`Idempotency-Key` header so you can safely retry a lost response without running
the agent again.

In `openclaw logs --follow`, search for `hook agent run completed` and the HTTP
`runId`. For this `deliver: false` test, expect `status=ok` with no announcement.
`status=ok` with `deliveryError` means delivery failed after a successful run; it
is not retried. Successful output is not logged; read it in the agent's run
session, named by `sessionId` and `sessionKey` in the log record. The HTTP `runId`
is not an automation job ID for `openclaw automations runs`.

`sessionMode` defaults to `isolated`, so each request gets a fresh run session.
Requests that share a fixed `defaultSessionKey` run one at a time.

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
    Send a trusted notification to the selected agent's main session:

    ```bash
    curl --include http://127.0.0.1:18789/hooks/wake \
      -H 'Authorization: Bearer <long-random-hook-token>' \
      -H 'Content-Type: application/json' \
      --data '{"text":"The sample import completed","mode":"now","agentId":"main"}'
    ```

    HTTP `200` includes `eventOutcome: "queued"`, or `"coalesced"` when the same wake is already pending. With `mode: "now"`, the event waits behind existing work in that session. The legacy `mode: "next-heartbeat"` waits for a scheduled turn in that session; if none exists, the request fails.

    HTTP `503` means the session queue is full, or the only eligible reminder is still running. Nothing is saved; retry later. This also applies to mapped wake actions.

    A supplied `agentId` must name a configured agent. A caller-selected `sessionKey` requires `mode: "now"`, `hooks.allowRequestSessionKey: true`, and an allowed prefix.

    The agent can end the turn silently with `NO_REPLY`. Wake text is a system event, without the safety wrapping that agent hooks get. Send only a short notification you control. Route raw email, documents, or other untrusted content through an `agent` action with a restricted reader.

  </Accordion>
  <Accordion title="POST /hooks/agent">
    Submit an agent turn with a required `message`. The [payload reference](/gateway/config-hooks#hook-agent-payload) lists the optional fields.

    Keep `sessionMode: "isolated"` for fresh context. Set `"persistent"` only when repeated events should reuse prior context. Direct requests then require an explicit, nonempty `sessionKey`, `hooks.allowRequestSessionKey: true`, and nonempty `hooks.allowedSessionKeyPrefixes`.

    For direct channel delivery, supply both a concrete `channel` and `to`; add `accountId` to select an enabled channel account. A partial destination, `channel: "last"`, or an invalid account returns `400`.

    With no destination, the default `deliver: true` posts a completion event to the target agent's main session. Set `deliver: false` to log successful completion instead; failures still produce an event. This is not a tool restriction: restrict the agent's tools separately if it must not send messages.

  </Accordion>
  <Accordion title="Mapped hooks (POST /hooks/<name>)">
    Custom paths resolve through `hooks.mappings`. The first matching mapping wins, ahead of presets. Templates or trusted local JS/TS transforms turn the payload into `wake` or `agent` actions; a transform returning `null` produces HTTP `204` without a run. See [Mapping details](/gateway/config-hooks#mapping-details).

    A transform can change the wake timing: return `mode` (`"now"` or `"next-heartbeat"`) for a wake action, or `wakeMode` for an agent action.

    Persistent mapped hooks require a stable mapping `sessionKey` or `hooks.defaultSessionKey`. Template-derived keys require the same opt-in and prefix policy as request keys.

    `forEach: "<key>"` runs once per item in a top-level payload array. Each item sees a one-element array, so `messages[0]` means the current email. After about 8 seconds the request answers, and remaining items continue in the background; a partial batch returns non-2xx. Retrying the same batch reuses recent agent items, but duplicates remain possible and mapped wakes are not deduplicated. The reference covers batch caps and response shapes.

  </Accordion>
</AccordionGroup>

### Verify and troubleshoot hook requests

| Observation                | Check or next action                                                                                                                         |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `401`                      | Check the hook token, not Gateway auth; check that the proxy forwards the auth header.                                                       |
| `404`                      | Check `hooks.enabled`, `hooks.path`, and whether the custom path matches a mapping.                                                          |
| `400`                      | Read the response error, then correct the JSON, agent selection, session policy, or delivery fields.                                         |
| `405`, `408`, or `413`     | Use `POST`; send the body promptly; stay within the documented body limit.                                                                   |
| `429`                      | Repeated authentication failures were throttled. Correct the token and honor `Retry-After`.                                                  |
| `409`                      | Check for a hook configuration change or a session conflict. Before retrying a batch, check which items were already accepted.               |
| `502` or `503`             | Check Gateway logs for capacity, restart, or setup failures. A single run that timed out is canceled; remaining batch items can still start. |
| `200`, but no chat message | Check completion logs first. `deliver: false` suppresses successful announcements; direct delivery needs both `channel` and `to`.            |
| `204`                      | The mapping intentionally produced no actions, such as a `null` transform or an empty fan-out array.                                         |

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
