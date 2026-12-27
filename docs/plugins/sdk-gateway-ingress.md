---
summary: "Principal-bound remote Control UI transport and Gateway RPC for trusted plugin grants"
title: "Remote Control UI ingress"
read_when:
  - You are implementing a trusted plugin transport for the Control UI
  - You need the remote ingress security and lifecycle contract
  - You need Gateway RPC bound to the same person and grant as a remote UI
---

`openclaw/plugin-sdk/gateway-ingress` lets a trusted plugin serve the Control UI
and call Gateway RPC for one specific person or for the owner. The host supplies
the optional `controlUiIngress` factory on a plugin's service context, only for
bundled plugins and verified official installations. It is not part of
`api.runtime.gateway` or a tool invocation.

Check `capabilityVersion === 2` before you call `open()` or `bindPrincipal()`. An
older host could ignore a person option and open an owner connection. If the
capability is absent or older, report that OpenClaw needs an update and keep
delegated access disabled. Do not substitute a loopback connection or a synthetic
Gateway client.

## Open a handle

```typescript
import type {
  GatewayControlUiIngressFactoryV2,
  GatewayIngressPrincipal,
} from "openclaw/plugin-sdk/gateway-ingress";

async function openRemoteUi(
  factory: GatewayControlUiIngressFactoryV2 | undefined,
  principal: GatewayIngressPrincipal,
  signal: AbortSignal,
  assertCurrent: () => void,
) {
  if (!factory || factory.capabilityVersion !== 2) {
    throw new Error("Update OpenClaw to enable principal-bound remote ingress.");
  }
  return factory.open({
    audienceId: "example-grant-id",
    principal,
    publicOrigin: "https://ui.example.com",
    sandboxOrigin: "https://sandbox.example.com",
    operatorScopeCeiling: ["operator.read", "operator.write"],
    frameAncestors: [
      "codex-sandbox:",
      "https://*.web-sandbox.oaiusercontent.com",
      "https://chatgpt.com",
    ],
    signal,
    assertCurrent,
  });
}
```

- The public and sandbox origins must be exact, distinct HTTPS origins without
  paths or credentials. The WebSocket `origin` is the browser's actual Origin and
  must equal `publicOrigin` exactly.
- `audienceId` identifies one plugin-owned grant. Several live handles may share
  both origins, so the relay must select and authenticate the grant for each
  request on both origins, for example with its own browser session cookie.
- Paths stay unchanged. There is no per-handle base path.
- `frameAncestors` accepts exact HTTPS origins, `https://*.<domain>`, and an
  explicit `codex-sandbox:`. Other wildcards are rejected. The policy applies only
  to this handle.
- A changed Gateway origin policy closes existing handles. Open a new one.

These settings do not change `gateway.publicOrigin` or the global allowed origins.

## Principal, consent, and lifetime

`principal` is required:

| Principal                                            | Identity                                                                     | Requires                                                                                                                                                                                 |
| ---------------------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ kind: "owner" }`                                  | The shared owner                                                             | Token or password authentication without `gateway.roles`                                                                                                                                 |
| `{ kind: "person", profileId }`                      | The person who approved the grant in this Gateway's authenticated Control UI | Trusted-proxy authentication with verified Cloudflare Access profiles and `gateway.roles`. The proxy must use `cf-access-authenticated-user-email` and require `cf-access-jwt-assertion` |
| `{ kind: "delegated-person", profileId, admission }` | The same person, plus their original sign-in                                 | The same as `person`. Older hosts reject this kind                                                                                                                                       |

- Take `profileId` from the approving Control UI caller's admitted profile, never
  from a relay parameter or a claimed email. Missing, deleted, merged, and
  shared-owner profiles are rejected.
- Get a `delegated-person` principal from
  `captureGatewayIngressPersonPrincipal(client)` and store it verbatim. Do not
  construct `admission` or send it to a relay.
- A Team grant must never use the shared owner or the loopback maintenance
  password. Other authentication setups return `unsupported-auth` with
  configuration guidance.

### Consent and scopes

Your plugin supplies the consent UI and stores the grant. Offer **Read + write**
by default.

| Consent          | `operatorScopeCeiling`                | Result                                        |
| ---------------- | ------------------------------------- | --------------------------------------------- |
| **Read + write** | `["operator.read", "operator.write"]` | Read and write, within the person's role      |
| **Full**         | `["operator.admin"]`                  | Every operator scope the person's role allows |

The ceiling accepts any known [operator scope](/gateway/operator-scopes) or an
empty list, which gives no operator scopes. It never exceeds the person's current
role: a Full grant for a read-only role gives read access. Owner grants get the
whole ceiling.

### Grant lifetime

`audienceId` is not an OAuth token or a browser credential. Before you forward
HTTP, open a socket, or invoke RPC, authenticate the caller as the holder of that
exact grant. Your plugin and relay handle grant expiry, OAuth refresh limits,
storage, and revocation. Never treat an old owner grant as a person grant; ask for
approval again.

- `assertCurrent` must synchronously check that the grant is still live and throw
  when it is not. A signed or unexpired token alone is not enough.
- Abort `signal` when the grant is revoked, so open transports stop promptly.
- Profile removal or merging, role changes, and access-policy revocation end
  existing access. Open a new handle after you verify that the grant is still
  valid.
- For approvals made through OpenClaw ID, removing the member or the approving
  key, changing the role, or disabling OpenClaw ID ends access. Adding the same
  member or key again does not restore it. Approvals that did not record their
  sign-in source need revocation and a new approval to get this protection.
- Removing access only at Cloudflare does not revoke the plugin grant.

## Grant-bound Gateway RPC

For MCP tool calls or another plugin-owned RPC transport, use
`factory.bindPrincipal({ audienceId, principal, operatorScopeCeiling, signal, assertCurrent })`
after the same version check. It needs no UI origins and returns a
`GatewayIngressPrincipalBindingV1`:

- `request<T>(method, params, { signal }?)` runs a Gateway method with exactly the
  grant's effective scopes. It does not inherit admin authority from your plugin.
- `openControlUi({ publicOrigin, sandboxOrigin, frameAncestors })` opens a UI
  handle under the same grant.
- `close()` ends the binding and all its UI handles without waiting for in-flight
  work.

Use one binding for a grant shared by UI and RPC. Do not create an owner client
for MCP calls. A handle from `factory.open()` also has
`requestGateway(method, params, { signal }?)`, and closing it closes its binding.
Closing a handle from `binding.openControlUi()` leaves the binding open.

## HTTP and sockets

`GatewayControlUiIngressV2` exposes:

| Member                                                               | Use                                                                                                                                   |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `presentation`                                                       | The configured `basePath`, public and sandbox origins, and admitted scope ceiling                                                     |
| `request({ surface, method, pathAndQuery, headers, body?, signal })` | Returns a streamed `Response` and `pluginReadCookies`. `surface` is `control-ui` or `sandbox`. Paths include the configured base path |
| `openWebSocket({ pathAndQuery, origin, protocols, signal })`         | Returns the selected protocol and a `GatewayIngressSocketV1`. The main socket is at the base path, without `/ws`                      |
| `requestGateway(method, params, { signal }?)`                        | Grant-bound Gateway RPC                                                                                                               |
| `close()`                                                            | Refuses new work and aborts reads and sockets                                                                                         |

A socket accepts text or binary `GatewayIngressMessage` values through `send()`,
yields received values from the `messages` async iterable, and reports its final
close code and reason through `closed`.

| Limit, per handle             | Value                                   |
| ----------------------------- | --------------------------------------- |
| HTTP streams                  | 16                                      |
| Main sockets                  | 2                                       |
| Auxiliary sockets             | 2                                       |
| HTTP request or response body | 100 MiB                                 |
| WebSocket message             | 25 MiB, and lower before authentication |

Endpoint limits still apply. Send decoded bodies; compressed request bodies are
refused. Consume or cancel response bodies, and read or close sockets, to free
their slots.

`pluginReadCookies` covers only core-issued, signed, read-only asset or iframe
grants. Do not forward any other `Set-Cookie` header or Gateway credential.

Failures throw `GatewayControlUiIngressError`. Its `code` is one of `invalid-options`, `unsupported-auth`, `unavailable`,
`closed`, `limit-exceeded`, or `forbidden`. After `closed`, do not retry through
another authentication path.

## Browser device approval

Every ingress browser connects as `operator`, signs the normal device challenge,
and sends no credentials. The Gateway never issues it a reusable device token. A
known device ID with a different public key is refused.

- Ingress documents carry `data-openclaw-remote-ingress="true"`. The embedded UI
  has no shared-credential login, Gateway URL and secret controls, or service
  worker.
- A person grant keeps that person's session visibility, presence, and resource
  access.
- Questions need the `operator.questions` scope or a verified person with access
  to the session. An owner grant with a read and write ceiling does not show
  them.
- Requests above the effective ceiling are refused, and device scope upgrades
  cannot widen the grant. Change consent through your plugin instead.

These browsers appear in **Devices**, `openclaw devices list`, and the device
pairing RPCs. Revoke the plugin grant to end access; the device row stays. Ingress
creates no credential for the Gateway's direct listener. Credentials from other
sign-in paths must be revoked separately.

## Security boundary

Core treats every ingress request as `remote-forwarded`. Local-client trust,
silent local pairing, owner recovery, bootstrap credentials, Tailscale identity,
trusted-proxy headers, device-less access, and non-operator roles do not apply.
Forwarded identity headers cannot change the principal.

- **Served:** Control UI documents, assets, configuration and media, declared
  plugin panels, and a liveness response. The sandbox surface serves only its own
  shell.
- **Refused:** general APIs, webhooks, `/v1`, standalone MCP, worker and node
  transfers, undeclared plugin routes, and service workers.
- **Owner-only resources** stay owner-only. A person grant never acts as the
  owner.

<Warning>
A relay can read and change the content it forwards and use everything the grant
permits. The connection is not end-to-end encrypted against the relay.
</Warning>

The relay provides hosting and browser-session routing. This transport alone is not
a complete remote UI deployment.

## Unattended operator continuations

A service that stores its grants can register
`factory.registerPrincipalRecovery(resume)` before it binds principals. Scheduled
jobs and restarted work can then continue under the original grant.

The callback receives the original `audienceId`. Rebuild that exact grant from your
store and return a stable `recoveryId`, its principal, scope ceiling, a
service-owned signal, and a live `assertCurrent`.

- Return `undefined` only when the grant has definitely ended. Throw while the
  store is unavailable.
- Give a replaced grant a new `recoveryId`, even if its audience ID is reused.
- Do not use a request or relay-connection signal.

Core checks the original grant again on each continuation, along with the person's
role and Gateway access policy. Removing a person from a nonempty
`gateway.auth.trustedProxy.allowUsers` list blocks their pending work; an absent or
empty list is unrestricted. Another grant for the same person cannot replace a
revoked one. If the store is temporarily unavailable, a cron job uses its normal
transient retry policy. Revoked consent, access, or role stops the job.

Without this hook, interactive requests still work. A new scheduled continuation
reports a warning that protected operator actions need an interactive turn.
