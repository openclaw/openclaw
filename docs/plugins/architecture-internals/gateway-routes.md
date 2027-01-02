---
summary: "Registering plugin HTTP routes on the Gateway, and their auth, scope, and lifecycle rules"
read_when:
  - You are exposing an HTTP endpoint or webhook from a plugin
  - You need the auth and runtime scope rules for plugin routes
  - You are registering or replacing routes from channel lifecycle code
title: "Gateway routes"
sidebarTitle: "Gateway routes"
---

Part of the [Plugin architecture internals](/plugins/architecture-internals) guide.

## Gateway HTTP routes

Plugins can expose HTTP endpoints with `api.registerHttpRoute(...)`.

```ts
api.registerHttpRoute({
  path: "/acme/webhook",
  auth: "plugin",
  match: "exact",
  handler: async (_req, res) => {
    res.statusCode = 200;
    res.end("ok");
    return true;
  },
});
```

| Field             | Required | Values                                                                                                        |
| ----------------- | -------- | ------------------------------------------------------------------------------------------------------------- |
| `path`            | Yes      | Route path under the Gateway HTTP server.                                                                     |
| `auth`            | Yes      | `"gateway"` for normal Gateway auth, or `"plugin"` when the plugin verifies requests itself, as for webhooks. |
| `handler`         | Yes      | Return `true` when the route handled the request.                                                             |
| `match`           | No       | `"exact"` (default) or `"prefix"`.                                                                            |
| `handleUpgrade`   | No       | Handler for WebSocket upgrade requests on the same route.                                                     |
| `replaceExisting` | No       | Required for dynamic registration to replace its own existing route.                                          |

`api.registerHttpHandler(...)` is not supported and causes a plugin-load error. Use
`api.registerHttpRoute(...)`.

For WebSocket routes, call the optional fourth argument to `handleUpgrade(req, socket, head, onAccepted)` as `onAccepted?.()` when the server accepts the handshake. This ends the HTTP span with status 101. If acceptance can happen after the handler returns, set `reportsUpgradeAcceptance: true` on the route. Otherwise the Gateway ends an unreported span at handoff without assuming acceptance. For a refusal, use `rejectWebSocketUpgrade` from `openclaw/plugin-sdk/websocket-runtime`.

### Conflicts and replacement

- Paths that normalize to the same value with the same `match` mode are one route.
  A static registration from the same plugin replaces it; another plugin cannot.
- Overlapping routes with different `auth` levels are rejected. Keep `exact`/`prefix`
  fallthrough chains on the same auth level.

Channel lifecycle code registers routes with `registerPluginHttpRoute(...)` from
`openclaw/plugin-sdk/webhook-ingress`:

- Set `replaceExisting: true` to refresh a route. Use the same nonempty `pluginId`,
  and keep `source` the same if either registration sets it.
- Set `reuseExistingSameOwner: true` to share a route that has the same nonempty
  `pluginId` and `source`. It stays until its last holder releases it.
- Set `throwOnFailure: true` when readiness depends on the route. By default a
  rejected registration is logged and returns a no-op unregister callback.
- Register from a live channel callback. A callback cannot register or replace
  routes after its startup or stop attempt has ended.

### Auth and scopes

`auth: "plugin"` routes do **not** receive operator runtime scopes. Use them for
webhooks and signature verification, not privileged Gateway calls.

`auth: "gateway"` routes run with the scopes set by `gatewayRuntimeScopeSurface`:

| Surface                     | Caller                                      | Scopes                                                                    |
| --------------------------- | ------------------------------------------- | ------------------------------------------------------------------------- |
| `write-default` (default)   | Any auth method other than trusted-proxy    | At most `operator.write`, even if the caller sends `x-openclaw-scopes`    |
| `write-default` (default)   | `trusted-proxy` without `x-openclaw-scopes` | `operator.write`                                                          |
| `write-default` (default)   | `trusted-proxy` with `x-openclaw-scopes`    | The declared scopes                                                       |
| `trusted-operator` (opt-in) | Identity-bearing auth modes                 | `x-openclaw-scopes`, or the full CLI default scope set without the header |

A paired device's approved scopes and the user's role limit these scopes further.

A gateway-auth route is not an admin surface by default. For admin-only behavior, use
`trusted-operator`, require an identity-bearing auth mode, and document the
`x-openclaw-scopes` header for your callers.

### External Control UI tabs

A sandboxed external tab backed by an `auth: "gateway"` route authenticates with a
short-lived signed cookie. Plugin-auth tabs load their iframe path directly.

- The cookie permits only `GET` and `HEAD` with `operator.read`. Use explicit
  Gateway-authenticated calls for mutations and WebSocket upgrades.
- The browser must use a secure context and allow cross-site cookies. The tab is
  unavailable on plain-HTTP LAN origins or when third-party cookies are fully
  blocked. Use HTTPS, Tailscale Serve, or loopback.
- Cookies do not isolate ports. Do not host mutually untrusted services on the
  Gateway hostname, including on other ports.
- The cookie is not a security boundary between native plugins. All native plugins
  and the UI they serve are trusted in-process code.

### Availability

A plugin route returns `503` with `Retry-After: 1` while the Gateway starts, suspends, or
restarts. Callers should retry.
