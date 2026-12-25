---
summary: "Handshake auth paths, device identity, pairing signatures, and TLS pinning"
read_when:
  - Choosing an auth path for a gateway client
  - Implementing device identity or signed pairing
  - Pinning a gateway TLS certificate
title: "Gateway protocol auth"
sidebarTitle: "Auth and device identity"
doc-schema-version: 1
---

This page covers the wire contract. To choose and configure an auth mode, see [Gateway authentication](/gateway/authentication).

## Auth

What to send, by Gateway auth mode:

| `gateway.auth.mode`                                     | Send                                                                                                                                                                 |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `token` or `password`                                   | The configured secret in `connect.params.auth.token` or `connect.params.auth.password`. Either field works. If you send both, the one that matches the mode is used. |
| `trusted-proxy`, or `gateway.auth.allowTailscale: true` | Nothing. The Gateway reads identity from request headers.                                                                                                            |
| `none`                                                  | Nothing. Use only on private ingress.                                                                                                                                |

A client built on `packages/gateway-client` picks credentials in this order: explicit shared token, explicit `deviceToken`, stored device token for this device and role, then `auth.bootstrapToken`. It also sends `auth.password` when set.

### Device tokens

After pairing, `hello-ok.auth.deviceToken` holds a token for this device and role.

- Store it with `hello-ok.auth.scopes` when it is new or changed. If it equals the token you already stored, keep the stored scopes. If you connected with the Gateway token or password, also add the scopes in this response.
- When you reconnect with it, request the stored scopes again.
- Treat it as opaque. For a signed-in person, it is bound to that person and device. A WebSocket reconnect also needs the device's signature.
- `hello-ok.auth.scopes` is what this connection may do now. If you request explicit scopes, they limit the connection.
- After a downgrade to an older Gateway, people must sign in again.

Over HTTP, send the device token as a bearer credential. Without it, Tailscale and trusted-proxy sign-ins allow the Control UI to read sessions. Verified Tailscale Serve sign-in also loads your own chat background, theme art, and installed plugin, tool and provider icons, like profile pictures. This does not grant access to standalone private files or protected plugin pages. `x-openclaw-scopes` can reduce those reads, not extend them. Trusted-proxy HTTP APIs follow [their own scope rules](/gateway/operator-scopes#identity-scope-grants).

**Setup-code pairing** returns a node token in `deviceToken` and usually an operator token in `hello-ok.auth.deviceTokens`. A full-access code, the default over `wss://` or loopback, includes `operator.admin`; a limited code does not. A node-only code returns no operator token. See [Full and limited access](/channels/pairing#full-and-limited-access). Store `deviceTokens` only when you connected with a bootstrap token over `wss://` or loopback.

**Rotate and revoke** with `device.token.rotate` and `device.token.revoke`:

- Both need `operator.pairing`. Without `operator.admin`, a paired device can manage only its own operator token, and only one with no more scopes than it has.
- Node and other non-operator tokens need `operator.admin`.
- `device.token.rotate` returns the new token only when the device rotates its own token while signed in with it. Store it before you reconnect.
- A token never gets a role that pairing did not approve.

### Auth failures

Read `error.details.code`, `error.details.canRetryWithDeviceToken` and `error.details.recommendedNextStep` (`retry_with_device_token`, `update_auth_configuration`, `update_auth_credentials`, `wait_then_retry` or `review_auth_configuration`).

| Code                     | What to do                                                                                                                                                                                            |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTH_TOKEN_MISMATCH`    | If `canRetryWithDeviceToken` is `true`, retry once with the stored device token. Do this only on loopback or on `wss://` with a pinned `tlsFingerprint`. If that fails, stop and ask the user to act. |
| `AUTH_SCOPE_MISMATCH`    | The token is valid but does not cover the requested role or scopes. Ask the user to re-pair or approve the scopes. Do not report a bad token.                                                         |
| `OPERATOR_ACCESS_DENIED` | The person signed in, but no role or access policy admits them. Keep reconnecting with backoff, and tell them to ask an administrator.                                                                |
| `PAIRING_REQUIRED`       | Wait for approval. See [Waiting for approval](#waiting-for-approval).                                                                                                                                 |

## Device identity and pairing

For the approval flow, see [Gateway pairing](/gateway/pairing).

- Derive a stable `device.id` from the fingerprint of the client's key pair.
- Sign the `connect.challenge` nonce on every connection.
- A new device needs approval, unless [local auto-approval](/gateway/pairing#silent-local-pairing) applies. A connection through the host's own tailnet or LAN address counts as remote.

Only two kinds of operator connections may omit `device`: Control UI clients signed in through `trusted-proxy`, and the internal `gateway-client` backend on direct loopback. The scopes a client declares without a device are ignored, except on that internal path. Calls then fail with `missing scope`.

### Waiting for approval

With setup-code pairing, `PAIRING_REQUIRED` can include `recommendedNextStep: "wait_then_retry"`, `retryable: true` and `pauseReconnect: false`. Keep reconnecting with the same bootstrap token until the request is approved or the token becomes invalid.

A Control UI client can wait on the open socket instead:

1. The `NOT_PAIRED` response has `details.code: "PAIRING_REQUIRED"`, `details.waitForResolution: true`, `details.requestId`, `details.deviceId` and optional `tickIntervalMs`. You cannot call methods on this socket.
2. The Gateway sends `tick` events while you wait. You can reconnect after two missed ticks.
3. It sends `device.pair.resolved` with `decision` `approved`, `rejected` or `expired`, then closes the socket. A newer request for the same device closes it without an event.
4. After `approved`, or a close without an event, connect again. After `rejected` or `expired`, wait for the user to retry. The browser client reports these as `PAIRING_REJECTED` and `PAIRING_EXPIRED`.

### Device auth migration diagnostics

Older clients that do not sign the challenge get one of these errors:

| Message                     | details.code                     | details.reason           | Meaning                                            |
| --------------------------- | -------------------------------- | ------------------------ | -------------------------------------------------- |
| `device nonce required`     | `DEVICE_AUTH_NONCE_REQUIRED`     | `device-nonce-missing`   | Client omitted `device.nonce` (or sent blank).     |
| `device nonce mismatch`     | `DEVICE_AUTH_NONCE_MISMATCH`     | `device-nonce-mismatch`  | Client signed with a stale/wrong nonce.            |
| `device signature invalid`  | `DEVICE_AUTH_SIGNATURE_INVALID`  | `device-signature`       | Signature payload does not match v2 payload.       |
| `device signature expired`  | `DEVICE_AUTH_SIGNATURE_EXPIRED`  | `device-signature-stale` | Signed timestamp is outside allowed skew.          |
| `device identity mismatch`  | `DEVICE_AUTH_DEVICE_ID_MISMATCH` | `device-id-mismatch`     | `device.id` does not match public key fingerprint. |
| `device public key invalid` | `DEVICE_AUTH_PUBLIC_KEY_INVALID` | `device-public-key`      | Public key format or normalization failed.         |

To fix them:

1. Wait for `connect.challenge`.
2. Use `connect.challenge.payload.ts` as `connect.params.device.signedAt`.
3. Sign a payload that includes the server nonce. Prefer `v3` (`buildDeviceAuthPayloadV3` in `packages/gateway-client/src/device-auth.ts`), which also covers `platform` and `deviceFamily`. `v2` is still accepted.
4. Send the same nonce in `connect.params.device.nonce`.

## TLS and pinning

Turn on TLS with `gateway.tls`. Clients can pin the certificate fingerprint with `gateway.remote.tlsFingerprint` or `--tls-fingerprint`. See [Remote access](/gateway/remote).
