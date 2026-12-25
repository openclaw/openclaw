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
- sandbox: `sandbox.recreate`

Other Gateway methods are blocked.

## Sandbox recreation (`sandbox.recreate`)

`sandbox.recreate` tears down live sandbox runtimes through the Gateway (requires `operator.admin` scope over both WebSocket RPC and `POST /api/v1/admin/rpc`).

### Selectors and validation

Provide **exactly one** scope selector, plus optional `browser`:

- `sessionKey` (non-empty string): exact match against a registered sandbox entry's `sessionKey`.
- `agent` (non-empty string): matches `agent:<id>` and child `agent:<id>:*` entries without prefix collisions (for example, `agent: "work"` does not match `agent:worker`).
- `all` (`true`): matches every registered runtime in the selected registry.
- `browser` (boolean, optional, default `false`): target sandbox browser containers instead of regular sandbox runtimes.

Validation fails closed with `INVALID_REQUEST` (HTTP `400`) for missing selectors, multiple selectors, wrong types, non-object params, or any unknown parameter key (such as a misspelled `browser` key).

To find the exact registered `sessionKey`, inspect active entries with `openclaw sandbox list --json` (or `openclaw sandbox list --browser --json` for browser containers) and read each entry's `sessionKey` field.

### Lifecycle and response shape

Teardown removes matching runtimes and clears their registry entries immediately. A fresh runtime is not started during `sandbox.recreate`; it is recreated lazily on the next sandboxed turn.

Live `sandbox.recreate` supports the built-in Docker, Podman, and SSH backends (plus Docker browser sandboxes when `browser: true`). For SSH runtimes, both the recorded `ssh.target` and the verified remote workspace binding (`ssh.workspaceRoot`) must match the agent's current configuration. Legacy or plugin sandbox backends whose managers do not enforce live request authority, as well as drifted or unbound SSH entries, are refused cleanly without touching backend resources while retaining registry custody; use offline `openclaw sandbox recreate` for legacy/plugin backends.

```json
{
  "ok": true,
  "matched": 1,
  "removed": ["openclaw-ssh-agent-work-1234abcd"],
  "errors": []
}
```

- **No matches**: calling `sandbox.recreate` when nothing matches is idempotent and returns `{ ok: true, matched: 0, removed: [], errors: [] }`.
- **Per-runtime failures**: when teardown fails or is refused for one or more runtimes (for example, an unavailable or unsupported plugin backend, or an SSH runtime whose current `ssh.target` or `ssh.workspaceRoot` does not match its registered binding), remaining matched runtimes still proceed. The RPC returns transport `ok: true` with payload `ok: false`, successfully removed IDs in `removed`, and `{ containerName, message }` entries in `errors`. Failed runtimes keep their registry entries so custody is not lost; inspect what remains and retry after fixing the underlying issue.
- **Request authority loss / revocation**: if the caller's operator authority ends while `sandbox.recreate` is running (for example, the caller's role is downgraded or connection authority is revoked), remaining runtimes are **not** started. Any teardown that already began finishes settling its registry entry, any pre-effect removal reservation is released back to its prior state, and the RPC returns a transport-level `UNAVAILABLE` error (HTTP `503`) even if one or more earlier runtimes were already removed. Because partial completion may have occurred before authority ended, inspect what remains with `openclaw sandbox list --json` (or `openclaw sandbox list --browser --json` for browsers) before retrying.

<Warning>
Live teardown is destructive:

- Removing an active runtime can interrupt in-flight commands executing inside it.
- For SSH sandboxes, teardown deletes the remote runtime directory on the SSH host; files stored only in that remote workspace are permanently lost.
</Warning>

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
