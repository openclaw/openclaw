---
summary: "Expose selected Gateway control-plane methods through the bundled, opt-in admin-http-rpc plugin"
read_when:
  - Building host tooling that cannot use the Gateway WebSocket RPC client
  - Exposing Gateway admin automation behind a private trusted ingress
  - Auditing the security model for HTTP access to Gateway methods
title: "Admin HTTP RPC plugin"
---

The bundled `admin-http-rpc` plugin exposes an allowlisted set of Gateway control-plane methods over HTTP, for trusted host automation that cannot keep a Gateway WebSocket connection open.

It is disabled by default. When enabled, it adds `POST /api/v1/admin/rpc` on the Gateway's listener (`http://<gateway-host>:<port>/api/v1/admin/rpc`). When disabled, the route returns `404`.

<Warning>
Treat this route as full operator access. Any caller that passes Gateway HTTP auth can use the methods below, within its credential's scopes. Keep it on loopback, a tailnet, or a private authenticated ingress, never on the public internet. Use separate Gateways when callers cross trust boundaries.
</Warning>

For OpenClaw clients and interactive tools that can keep a Gateway WebSocket connection open, use WebSocket RPC instead.

## Enable

Enable the bundled plugin:

<Tabs>
  <Tab title="CLI">
    ```bash
    openclaw plugins enable admin-http-rpc
    ```
  </Tab>
  <Tab title="Config">
    ```json5
    {
      plugins: {
        entries: {
          "admin-http-rpc": { enabled: true },
        },
      },
    }
    ```
  </Tab>
</Tabs>

A running Gateway applies this automatically. See
[Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

Disable it when you no longer need the HTTP surface:

```bash
openclaw plugins disable admin-http-rpc
```

## Verify the route

Use `health` as the smallest safe request:

```bash
curl -sS http://<gateway-host>:<port>/api/v1/admin/rpc \
  -H 'Authorization: Bearer <gateway-token>' \
  -H 'Content-Type: application/json' \
  -d '{"method":"health","params":{}}'
```

A successful response has `ok: true`:

```json
{
  "id": "generated-request-id",
  "ok": true,
  "payload": {
    "status": "ok"
  }
}
```

## Authentication

The route uses Gateway HTTP auth:

| `gateway.auth.mode`   | Send                                        | Access                                                                                                      |
| --------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `token` or `password` | `Authorization: Bearer <token-or-password>` | Full operator access. `x-openclaw-scopes` is ignored                                                        |
| `token` or `password` | `Authorization: Bearer <device-token>`      | That device token's scopes. Without `operator.admin`, pairing management covers only the device's own entry |
| `trusted-proxy`       | The identity headers your proxy adds        | `x-openclaw-scopes` is honored when present                                                                 |
| `none`                | Nothing                                     | **Unauthenticated.** Use only behind a private ingress you fully trust                                      |

## Security model

Requests use the same handlers and scope checks as WebSocket RPC. The manifest contract `contracts.gatewayMethodDispatch: ["authenticated-request"]` lets the route call Gateway methods. It is not a sandbox: trusted plugins run in the Gateway process.

While the Gateway is suspended, only `commands.list`, `gateway.suspend.prepare`, `gateway.suspend.status`, `gateway.suspend.resume`, and an exact targeted non-safe `gateway.restart.request` work. Other methods return a retryable `UNAVAILABLE`.

## Request

```http
POST /api/v1/admin/rpc
Authorization: Bearer <gateway-token>
Content-Type: application/json
```

```json
{
  "id": "optional-request-id",
  "method": "health",
  "params": {}
}
```

Fields:

- `id` (string, optional): copied into the response. A UUID is generated when omitted.
- `method` (string, required): allowed Gateway method name.
- `params` (any, optional): method-specific params.

The default max request body size is 1 MB.

## Response

Success responses use the Gateway RPC shape:

```json
{
  "id": "optional-request-id",
  "ok": true,
  "payload": {}
}
```

Gateway method errors use:

```json
{
  "id": "optional-request-id",
  "ok": false,
  "error": {
    "code": "INVALID_REQUEST",
    "message": "bad params"
  }
}
```

HTTP status follows the error code:

| Error code                 | HTTP status |
| -------------------------- | ----------- |
| `INVALID_REQUEST`          | 400         |
| `APPROVAL_NOT_FOUND`       | 404         |
| `NOT_LINKED`, `NOT_PAIRED` | 409         |
| `UNAVAILABLE`              | 503         |
| `AGENT_TIMEOUT`            | 504         |
| any other code             | 500         |

## Allowed methods

- discovery: `commands.list`
  Returns the HTTP RPC method names allowed by this plugin.
- gateway: `health`, `status`, `logs.tail`, `usage.status`, `usage.cost`, `gateway.restart.request`, `gateway.suspend.prepare`, `gateway.suspend.status`, `gateway.suspend.resume`
- config: `config.get`, `config.schema`, `config.schema.lookup`, `config.set`, `config.patch`, `config.apply`
- channels: `channels.status`, `channels.start`, `channels.stop`, `channels.logout`
- web: `web.login.start`, `web.login.wait`
- models: `models.list`, `models.authStatus`
- agents: `agents.list`, `agents.create`, `agents.update`, `agents.delete`
- approvals: `exec.approvals.get`, `exec.approvals.set`, `exec.approvals.node.get`, `exec.approvals.node.set`
- cron: `cron.status`, `cron.list`, `cron.get`, `cron.runs`, `cron.add`, `cron.update`, `cron.remove`, `cron.run`
- devices: `device.pair.list`, `device.pair.approve`, `device.pair.reject`, `device.pair.remove`
- nodes: `node.list`, `node.describe`, `node.pair.list`, `node.pair.approve`, `node.pair.reject`, `node.pair.remove`, `node.rename`
- diagnostics: `doctor.memory.status`, `update.status`
- sandbox: [`sandbox.recreate`](/cli/sandbox#recreate-while-the-gateway-runs)

Other Gateway methods are blocked.

## WebSocket comparison

Use WebSocket RPC for OpenClaw clients and tools that can keep a connection open. A shared-token WebSocket client without a trusted device identity cannot claim admin scopes, but the same token over this route gets full operator access.

## Troubleshooting

**`404 Not Found`** The plugin is disabled, runtime application failed, or the request is going to a different Gateway process. Check the enablement result and [inspect the plugin](/plugins/manage-plugins#apply-changes-and-inspect).

**`401 Unauthorized`** The request did not satisfy Gateway HTTP auth. Check the bearer token or the trusted-proxy identity headers.

**`405 Method Not Allowed`** The request used something other than `POST`.

**`413 Payload Too Large`** The request body exceeded the 1 MB limit.

**`400 INVALID_REQUEST`** The request body is not valid JSON, the `method` field is missing, the method is not in the plugin allowlist, or a suspension resume ID does not match the active lease.

**`503 UNAVAILABLE`** The Gateway method is starting, rate-limited, suspended, or waiting on a competing suspension/resume operation. Inspect `error.details` when present and honor `error.retryAfterMs` before retrying.

## Related

- [Operator scopes](/gateway/operator-scopes)
- [Gateway security](/gateway/security)
- [Remote access](/gateway/remote)
- [Plugin manifest](/plugins/manifest/capabilities#contracts-reference)
- [SDK subpaths](/plugins/sdk-subpaths)
