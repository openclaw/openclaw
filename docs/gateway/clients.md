---
summary: "Build a third-party operator or WebChat client for the Gateway WebSocket protocol"
read_when:
  - Building an operator, dashboard, or WebChat client outside the OpenClaw repository
  - Implementing Gateway reconnect, history, approvals, or device pairing
  - Updating a third-party client for a new Gateway wire version
title: "Building a Gateway client"
doc-schema-version: 1
---

Use the published Gateway packages to build operator dashboards, WebChat clients, and other third-party applications. This guide covers authentication, reconnects, history, subscriptions, and upgrades.

For frame shapes, the handshake, errors, and every method, see the [Gateway protocol specification](/gateway/protocol).

## Install the packages

Install the verified stable release, `2026.8.1`, with exact version pins:

```bash
npm install --save-exact @openclaw/gateway-client@2026.8.1 @openclaw/gateway-protocol@2026.8.1
```

If a lockfile pins either package to `0.0.0`, rerun this command. Those artifacts have no usable code.

- [`@openclaw/gateway-protocol`](https://www.npmjs.com/package/@openclaw/gateway-protocol) provides schemas, validators, TypeScript types, capability names, and error readers. Its tarball includes the machine-readable [`protocol.schema.json`](https://unpkg.com/@openclaw/gateway-protocol@2026.8.1/protocol.schema.json); download it as a file, because you cannot import it.
- [`@openclaw/gateway-client`](https://www.npmjs.com/package/@openclaw/gateway-client) is the reference connection. Import the package root in Node, or `@openclaw/gateway-client/browser` in a browser.

The packages require Node.js 22.19.0 or newer. You supply storage and signing for the device identity and device token: through `GatewayClientHostDeps` in Node, or through callbacks plus a WebSocket adapter in a browser.

Package versions are separate from the wire protocol version. Pin and test the client and Gateway together, and check the [version rules](#track-protocol-versions) before upgrading.

## Choose scopes and pair the device

A chat client that also shows approval prompts should request `role: "operator"` with these scopes:

| Scope                | Use it for                                                                                |
| -------------------- | ----------------------------------------------------------------------------------------- |
| `operator.read`      | `chat.history`, `sessions.list`, `sessions.subscribe`, model status, and read-only events |
| `operator.write`     | `chat.send` and ordinary session mutations                                                |
| `operator.approvals` | Listing, displaying, and resolving exec or plugin approvals                               |

Add these only if your client needs them:

- `operator.questions` to handle interactive questions
- `operator.pairing` to manage paired devices or nodes
- `operator.admin` for administrative operations such as `config.patch`

See the [operator scopes reference](/gateway/operator-scopes) for the full rules.

Set up shared Gateway authentication with `openclaw configure --section gateway` or `openclaw onboard --gateway-auth ...`. Then let device pairing create the client's token. Do not add per-client tokens to `openclaw.json` by hand.

1. Persist an Ed25519 device identity in the client.
2. Wait for `connect.challenge`. Sign the device payload, using the challenge's `ts` as `signedAt`. A challenge without a non-negative integer `ts` is invalid.
3. Send `connect` with the role, scopes, and the shared Gateway token or password.
4. On a `PAIRING_REQUIRED` error, show the request ID and follow `error.details.recommendedNextStep`.
5. On the Gateway host, review the request with `openclaw devices list`, then run `openclaw devices approve <requestId>`.
6. Reconnect. Save `hello-ok.auth.deviceToken` with its role and scopes, and use it for later connections.

Asking for more scopes or a new role creates a new pairing request. Rotating the token cannot add access. See the [Devices CLI](/cli/devices) for approval, rotation, and revocation.

## Advertise client capabilities

`connect.params.caps` lists optional features your client supports. It does not grant access. Import names from `GATEWAY_CLIENT_CAPS`:

```ts
import { GATEWAY_CLIENT_CAPS } from "@openclaw/gateway-protocol/client-info";

const caps = [GATEWAY_CLIENT_CAPS.TOOL_EVENTS];
```

The available capabilities are `agent-kind`, `agent-list-compact`, `approvals`, `exec-approvals`, `inline-widgets`, `plugin-approvals`, `run-tool-bindings`, `session-scoped-events`, `session-scoped-stream-deltas`, `task-suggestions`, `terminal-offset-seq`, `tool-events`, `ui-commands`, and `usage-refreshing`. Advertise only what your client implements. Some agent tools are offered only to clients that advertise the capability they need.

With `usage-refreshing`, `usage.status` can return at once with `refreshing: true` and an empty provider list. Do not cache that response; request it again after a short delay.

<Warning>
Without `tool-events`, your client receives no live tool events, and the handshake reports no error.
</Warning>

## Validate attachments before sending

Operators can change attachment limits. Read `hello-ok.policy.attachments` on every connect and check files before uploading:

```ts
const attachments = hello.policy.attachments;
if (attachments) {
  const ceiling = isImage ? attachments.maxImageBytes : attachments.maxBytes;
  if (file.byteLength > ceiling) rejectLocally();
}
```

Both limits apply to one decoded file. Attachments travel as base64, so also check the whole request against `policy.maxPayload`.

Older gateways omit `policy.attachments`; send the file and handle the server's answer. The Gateway can still reject a file type, and text-only models can drop extra images.

## Recover state after reconnect

After every reconnect:

1. Call `sessions.subscribe` again with your list parameters, as described [below](#subscribe-instead-of-polling-usage). Also subscribe to the selected session with `sessions.messages.subscribe`.
2. Call `chat.history` for the selected `sessionKey` and replace your saved rows with `messages`.
3. If `inFlightRun` is present, adopt its `runId`, `text`, and optional `plan`, even when `text` is empty.
4. Read `sessionInfo.hasActiveRun` and `activeRunIds` to see whether a run is active.
5. Apply later `agent` events by `payload.runId` and `payload.seq`. Ignore a sequence you have already seen. If you find a gap, reload history.

`payload.seq` counts events in one run. The outer frame's `seq` counts events on the current connection and resets when you reconnect.

<a id="active-run-cache-matrix" />

### Active run IDs

`activeRunIds` lists every active run. An empty array means the session is idle. If `hasActiveRun` is true and `activeRunIds` is missing, a run is active but its ID is unknown.

How to update a cached value depends on the source:

| Source                                                                  | `activeRunIds` missing | `null`               | Array             |
| ----------------------------------------------------------------------- | ---------------------- | -------------------- | ----------------- |
| Full snapshot: `sessions.list`, `chat.history.sessionInfo`              | Clear the cached IDs   | Not sent             | Replace the cache |
| Incremental event: `sessions.changed`, `session.message`, run lifecycle | Keep the cached IDs    | Clear the cached IDs | Replace the cache |

Match only run IDs you started or received from the Gateway. Do not assume the first ID in the list is yours. Show an observer headline or run link only when its `runId` is in `activeRunIds`.

## Render generated image artifacts

Generated images arrive as `type: "image"` content blocks with a stable `artifactId`, MIME type, dimensions, size, and alt text. Keep that reference in your cache. Do not store the image bytes or temporary URLs.

1. Call `artifacts.download` with the `sessionKey`, optional `agentId`, and `artifactId`.
2. Fetch the returned `url` from the Gateway origin before `expiresAt`. Use the same TLS pin and proxy headers as your connection.
3. Check that the response is an image and no larger than 12 MiB.
4. If the URL has expired, call `artifacts.download` once more.

If an older image block has no `artifactId`, show an attachment placeholder.

## Download inline artifacts over HTTPS

`artifacts.download` normally returns base64 `data` over the WebSocket. If your client can reach the Gateway over HTTPS, pass `transport: "http"` to get a relative `url` and `expiresAt` instead. The URL supports `GET`, `HEAD`, and single byte ranges.

- Use the Gateway's HTTPS origin and the configured Control UI base path. A reverse proxy must forward `/api/artifacts/download/`.
- If HTTPS is unavailable, repeat the same call without `transport`.
- Links expire after five minutes and stop working when the connection that requested them closes. Request a new link after a reconnect.

Add `?variant=thumbnail` for a PNG preview up to 1200 pixels on its longest side. Only still PNG, JPEG, and WebP images get one; other files return the original bytes. Check the response MIME type.

## Use history metadata and stable anchors

Rows from `chat.history` can carry an `__openclaw` object:

| Field  | Meaning                                                                                                             |
| ------ | ------------------------------------------------------------------------------------------------------------------- |
| `id`   | Transcript entry ID. Use it as a history anchor, not as a unique row key.                                           |
| `seq`  | Position in the transcript. One entry can produce several rows, so keep rows with the same `id` and `seq` together. |
| `kind` | Marks generated rows: `compaction` (may include `tokensBefore` and `tokensAfter`) or `reset`.                       |

Page backward with `hasMore` and `nextOffset`. Offsets change after a reset or compaction, so do not save them as bookmarks. Save `__openclaw.id` instead. To return to a saved row, call `chat.history` with `messageId` and the `sessionId` that returned it. Anchored responses have no paging fields.

## Subscribe instead of polling usage

Do not poll `usage.cost` or `sessions.usage` to keep a session list current. Use them for reports.

1. Install the `sessions.changed` listener.
2. Call `sessions.subscribe` once per connection with your `sessions.list` parameters, such as `{ limit: 60, ownerFirst: true }`.
3. Read the list from the response: `{ subscribed: true, list }`. With `{}`, you subscribe but get no list.

Events can arrive before the response. Do not let the list overwrite a newer event; refresh with `sessions.list` if needed.

`ownerFirst: true` adds up to 60 of the viewer's own sessions to the first page. For the next page, use `nextOffset`, not the number of rows, and merge rows by session key. See [Session list bootstrap](/gateway/protocol/rpc-methods#session-list-bootstrap).

Apply each `sessions.changed` event from its nested `session` row. Match on agent, session key, and session ID together. Refresh `sessions.list` when the row is missing or the event has no key. Delete events carry the removed session ID and no row. Rapid changes can be combined, so you may not see every intermediate state.

## Backfill exec approvals

A client with `operator.approvals` should listen for approval events as soon as `hello-ok` completes, then call `exec.approval.list` for requests made before the connection. Merge the list with `exec.approval.requested` and `exec.approval.resolved` events by approval ID.

## Track protocol versions

The current wire version is `4`. Operator and WebChat clients must connect with `minProtocol: 4` and `maxProtocol: 4`. Only authenticated nodes and lightweight checks may also use version `3`.

A wire version change is breaking for third-party clients. Upgrade the client and Gateway together, and read the [changelog](https://github.com/openclaw/openclaw/blob/main/CHANGELOG.md) first. `protocol.schema.json` shows the release that added each core method and the scope it needs.

## Related

- [Gateway protocol](/gateway/protocol)
- [Embedding OpenClaw](/gateway/embedding)
- [Gateway RPC reference](/reference/rpc)
- [Gateway integrations for external apps](/gateway/external-apps)
