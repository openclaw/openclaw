---
summary: "Invoke a single tool directly via the Gateway HTTP endpoint"
read_when:
  - Calling tools without running a full agent turn
  - Building automations that need tool policy enforcement
title: "Tools invoke API"
---

Call one tool over HTTP without running an agent turn. The endpoint is always on.

- `POST http://<gateway-host>:<port>/tools/invoke`, on the same port as the Gateway
- Maximum request body: 2 MB

<Warning>
A Gateway token or password gives **full operator access** to this endpoint. Keep it on loopback, a tailnet, or a private network. Never expose it to the public internet or share the credential with untrusted callers. To separate trust levels, run separate Gateways.
</Warning>

<a id="security-boundary-important" />

## Authentication

| `gateway.auth.mode` | What to send                                                                                   | Access                                                    |
| ------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `token`             | `Authorization: Bearer <token>` from `gateway.auth.token` or `OPENCLAW_GATEWAY_TOKEN`          | Full owner access. `x-openclaw-scopes` is ignored.        |
| `password`          | `Authorization: Bearer <password>` from `gateway.auth.password` or `OPENCLAW_GATEWAY_PASSWORD` | Same as `token`.                                          |
| `trusted-proxy`     | Send the request through your [identity-aware proxy](/gateway/trusted-proxy-auth)              | Default operator scopes, or those in `x-openclaw-scopes`. |
| `none`              | Nothing. Private networks only.                                                                | Same as `trusted-proxy`.                                  |

- The full scope set is `operator.admin`, `operator.approvals`, `operator.pairing`, `operator.questions`, `operator.read`, `operator.talk.secrets`, and `operator.write`.
- A device token gets only its own scopes.
- With `trusted-proxy`, a caller on the Gateway host that bypasses the proxy can use the Gateway password.

## Request body

```json
{
  "tool": "sessions_list",
  "action": "json",
  "args": {},
  "sessionKey": "main",
  "dryRun": false
}
```

| Field            | Type               | Meaning                                                                                  |
| ---------------- | ------------------ | ---------------------------------------------------------------------------------------- |
| `tool` or `name` | `string`, required | Tool to call. `name` wins if you send both.                                              |
| `args`           | `object`           | Arguments for the tool.                                                                  |
| `action`         | `string`           | Copied to `args.action` if the tool has an `action` property and `args` does not set it. |
| `sessionKey`     | `string`           | Target session. Default: the agent's main session, also selected by `"main"`.            |
| `agentId`        | `string`           | Use this agent's session. Returns `400` if it conflicts with `sessionKey`.               |
| `idempotencyKey` | `string`           | Gives the call a stable tool-call ID.                                                    |
| `dryRun`         | `boolean`          | Reserved. Ignored.                                                                       |

## Policy + routing behavior

A tool must be allowed by the same policy that applies to agents: `tools.profile`, `tools.allow`, `tools.byProvider.*`, the matching `agents.entries.<id>.tools.*` keys, and group and sub-agent policy. Otherwise you get **404**. Naming a tool in the request does not allow it. To allow an optional plugin tool or one outside the profile, use `tools.alsoAllow`.

With [named operator roles](/gateway/operator-scopes#named-operator-roles), the role's agent allowlist applies too. A role with `sandbox: "required"` can use only an existing sandboxed session, otherwise the call returns **403**.

<Warning>
There is no approval prompt here. If you allow `exec`, callers can run any command, even when `write` and `edit` are denied.
</Warning>

### Tools blocked by default

These tools are blocked over HTTP even when policy allows them:

| Tools                                                            | Why                                              |
| ---------------------------------------------------------------- | ------------------------------------------------ |
| `exec`, `spawn`, `shell`, `terminal`                             | Run commands.                                    |
| `fs_write`, `fs_delete`, `fs_move`, `apply_patch`                | Change files.                                    |
| `sessions_create`, `sessions_spawn`, `sessions_send`             | Start agents or send messages in other sessions. |
| `conversations_list`, `conversations_send`, `conversations_turn` | Access external conversations.                   |
| `automations` (alias `cron`), `gateway`, `plugins`, `openclaw`   | Change the Gateway.                              |
| `nodes`, `computer`, `mobile_ui`, `portal`                       | Control other devices or open network access.    |

### Upgrading direct session clients

Before upgrading, add `sessions_create` to `gateway.tools.allow` if your HTTP or
[WebSocket `tools.invoke`](/gateway/protocol/operator-methods#tools) clients need
independent session creation. Keep existing entries. Otherwise HTTP returns
`404` and the RPC result reports `ok: false` with `error.code: not_found`.
Allowing `sessions_create` does not enable `sessions_spawn`, or vice versa.

If you enable `sessions_spawn` for direct calls, visible child sessions inherit
the caller's tool restrictions at creation. To let those sessions create
independent sessions, allow both tools **before spawning**. Changing the list
later does not clear a saved restriction. Start a new child after updating the
policy. Upgrading does not add restrictions to existing session records.

Change the list with `gateway.tools`:

```json5
{
  gateway: {
    tools: {
      // Block more tools
      deny: ["browser"],
      // Unblock a tool for owner/admin callers
      allow: ["gateway"],
    },
  },
}
```

`gateway.tools.allow` does not give a caller more scopes. Without `operator.admin`, owner-only tools such as `automations`, `gateway`, `plugins`, and `nodes` stay unavailable.

### Configured MCP tools

Call an MCP tool by its agent-facing name, `<server>__<tool>`, for example `granola__list_meetings`. The same policy applies. To block it, use `tools.deny: ["<server>__<tool>"]` or `["<server>__*"]`.

Each call opens a new connection to the MCP server, so it is slower than in an agent turn. Servers with `oauth.identity: "per-requester"` are not available. If the server cannot connect, you get **500** with its error.

### Context headers

Group policies can use these optional headers:

| Header                       | Meaning                                 |
| ---------------------------- | --------------------------------------- |
| `x-openclaw-message-channel` | Channel, such as `slack` or `telegram`. |
| `x-openclaw-account-id`      | Account, when you have several.         |
| `x-openclaw-message-to`      | Delivery target.                        |
| `x-openclaw-thread-id`       | Thread.                                 |

## Responses

| Status | Meaning                                                                                                    |
| ------ | ---------------------------------------------------------------------------------------------------------- |
| `200`  | `{ ok: true, result }`                                                                                     |
| `400`  | `{ ok: false, error: { type, message } }` (invalid request or tool input error)                            |
| `401`  | Unauthorized                                                                                               |
| `403`  | `{ ok: false, error: { type, message, requiresApproval? } }` (tool call blocked by policy)                 |
| `404`  | Tool not available (not found or not allowlisted)                                                          |
| `405`  | Method not allowed                                                                                         |
| `408`  | Request body read timed out                                                                                |
| `413`  | Request body exceeded the max payload size                                                                 |
| `429`  | Auth rate-limited (`Retry-After` set)                                                                      |
| `500`  | `{ ok: false, error: { type, message } }` (the tool failed; it may have run, so check before you retry)    |
| `503`  | The Gateway is starting or the plugin reloaded. The tool did not run. Retry after the `Retry-After` delay. |

## Example

```bash
curl -sS http://127.0.0.1:18789/tools/invoke \
  -H 'Authorization: Bearer secret' \
  -H 'Content-Type: application/json' \
  -d '{
    "tool": "sessions_list",
    "action": "json",
    "args": {}
  }'
```

## Related

- [Gateway protocol](/gateway/protocol)
- [Tools and plugins](/tools)
