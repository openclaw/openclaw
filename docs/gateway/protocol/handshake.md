---
summary: "Connect frame, hello-ok payload, client capabilities, roles, and scopes"
read_when:
  - Writing the connect frame for a new client
  - Debugging a rejected or downgraded handshake
  - Choosing the role and scopes a client should request
title: "Gateway protocol handshake"
sidebarTitle: "Handshake and roles"
doc-schema-version: 1
---

Connect a client, read the Gateway response, and negotiate capabilities.
For authentication setup, see [Gateway authentication](/gateway/authentication);
for permissions, see [Operator scopes](/gateway/operator-scopes).

## Handshake

The Gateway sends a challenge first:

```json
{
  "type": "event",
  "event": "connect.challenge",
  "payload": { "nonce": "…", "ts": 1737264000000 }
}
```

Use `ts` as `connect.params.device.signedAt`. Treat a challenge without a valid non-negative integer `ts` as an error.

Reply with `connect`:

```json
{
  "type": "req",
  "id": "…",
  "method": "connect",
  "params": {
    "minProtocol": 4,
    "maxProtocol": 4,
    "client": {
      "id": "cli",
      "version": "1.2.3",
      "platform": "macos",
      "mode": "operator"
    },
    "role": "operator",
    "scopes": ["operator.read", "operator.write"],
    "caps": [],
    "commands": [],
    "permissions": {},
    "auth": { "token": "…" },
    "locale": "en-US",
    "userAgent": "openclaw-cli/1.2.3",
    "device": {
      "id": "device_fingerprint",
      "publicKey": "…",
      "signature": "…",
      "signedAt": 1737264000000,
      "nonce": "…"
    }
  }
}
```

You can send up to 15 more frames, each at most 64 KiB, right after `connect` without waiting for the reply. They run after sign-in, and responses can arrive out of order. If sign-in fails, they are discarded.

### Hello response

After the WebSocket upgrade, the Gateway allows 65 seconds for a handshake with a nonempty `Origin` header. Worker connections and connections without an origin still have 30 seconds. The header selects a timeout, not who can sign in.

Set `OPENCLAW_HANDSHAKE_TIMEOUT_MS` on the Gateway to override these defaults. This does not change the timeout in your browser.

```json
{
  "type": "res",
  "id": "…",
  "ok": true,
  "payload": {
    "type": "hello-ok",
    "protocol": 4,
    "server": { "version": "…", "connId": "…" },
    "features": { "methods": ["…"], "events": ["…"] },
    "snapshot": { "…": "…" },
    "auth": {
      "role": "operator",
      "scopes": ["operator.read", "operator.write"]
    },
    "policy": {
      "maxPayload": 26214400,
      "maxBufferedBytes": 52428800,
      "tickIntervalMs": 15000,
      "attachments": { "maxBytes": 20971520, "maxImageBytes": 6291456 }
    }
  }
}
```

`server`, `features`, `snapshot`, `policy` and `auth` are always present. `auth.scopes` is what this connection may do. `auth.deviceToken`, when present, is the credential to reuse for this device and role. See [Device tokens](/gateway/protocol/auth#device-tokens).

Optional fields:

| Field                                                              | Use                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server.commit`, `server.builtAt`                                  | Build of the running Gateway.                                                                                                                                                                                                                 |
| `controlUiUrl`                                                     | Public Control UI address for shareable links. Missing when `gateway.publicOrigin` is unset or the UI is off. Grants no access.                                                                                                               |
| `snapshot.appliedConfigHash`                                       | Config revision in use. If it differs from `config.get.configRevisionHash`, saved changes are not applied yet. To guard config writes, use `config.get.hash` instead.                                                                         |
| `snapshot.controlUiIdentityUrl`                                    | HTTPS sign-in URL for trusted-proxy or Tailscale Serve identity. Use normal HTTPS trust, not a pin, and never send tokens or passwords to it. Discard it on disconnect.                                                                       |
| `pluginSurfaceUrls`                                                | Map of surface name to URL. URLs can expire. Renew with `node.pluginSurface.refresh` (nodes) or `plugin.surface.refresh` (Control UI with `operator.read`), for example `{ surface: "canvas" }`. After `FORBIDDEN`, stop until you reconnect. |
| `snapshot.authMode`, `snapshot.bindHost`, `snapshot.tailscaleMode` | How the Gateway is exposed, startup flags included. Only for `operator.admin`. Do not draw conclusions when they are missing.                                                                                                                 |

### Reusing hello feature lists on reconnect

A client that keeps the feature lists in memory can avoid receiving them again:

1. Add `hello-feature-catalog-v1` to `connect.params.caps`. The hello then includes `features.catalogRevision`.
2. On reconnect, also send `hello-feature-catalog-v1:<revision>`.
3. If the lists are unchanged, the hello has that revision, `features.catalogUnchanged: true` and empty `methods` and `events`. Use your stored lists. Take everything else from the new hello.

If the revision does not match one you hold, reconnect without these tokens.

### Attachment limits

`policy.attachments` gives the decoded size limits for `chat.send`, `sessions.send` and the first turn of a new session. It can be missing.

| Field           | Meaning                                                          |
| --------------- | ---------------------------------------------------------------- |
| `maxBytes`      | Largest attachment (`agents.defaults.mediaMaxMb`, default 20 MB) |
| `maxImageBytes` | Largest image: `maxBytes`, at most 6 MB                          |

- Also check the whole encoded request against `policy.maxPayload`. Attachments travel as base64, so a 20 MB file is about 26.7 MB and exceeds the default 25 MiB frame limit.
- File types are not advertised. The Gateway can still refuse a file or leave out extra images.
- Read the limits again after each reconnect.

### Resume a photo upload

If `features.capabilities` includes `chat-image-upload-v1`, a paired client can upload one JPEG or PNG in parts for an existing chat before `chat.send`. Keep the original bytes and the same message ID in the local queue. Use the full `agent:<agentId>:<session>` key and its matching agent. For a new chat, a short alias, an incognito chat or a Gateway without this capability, send the photo inline.

1. Call `chat.imageUpload` with `sessionKey`, `agentId` if used, `idempotencyKey`, `mimeType`, `sizeBytes` and `sha256` (lowercase hex). The response gives `uploadId` and the next byte `offset`.
2. Repeat those fields with `uploadId`, `offset`, `content` (base64 for at most 32 KiB of bytes) and `partSha256`. Wait for the confirmed offset before sending the next part. After a disconnect or a lost receipt, repeat step 1. Unfinished uploads expire after 30 minutes without new bytes.
3. When `offset` equals `sizeBytes`, use the same session and submission ID in `chat.send`. In the attachment, replace `content` with `imageUploadId` (the returned ID), `sha256` and `sizeBytes`. Keep the MIME type and filename. Only `chat.send` starts the turn. Follow the [send retry rules](/gateway/protocol/rpc-session-control#retry-a-send) if its response is lost.

For `PHOTO_OFFSET_CHANGED` or `PHOTO_UPLOAD_REQUIRED`, repeat step 1 and resume from the returned offset. An expired upload starts at zero. For `PHOTO_UPLOAD_LIMIT`, finish another upload or wait for an inactive upload to expire.

Keep later messages in the same conversation behind the pending send. A receipt for image bytes does not confirm delivery of the message.

### Connection lifecycle and credentials

**Gateway is starting.** `connect` can return a retryable `UNAVAILABLE` with `details.reason: "startup-sidecars"` and `retryAfterMs`. Wait and retry. A call to a plugin method that is not registered yet also returns a retryable `UNAVAILABLE`, with `details.method`.

**Lost response.** After a timeout or disconnect during a config write, follow [config-write reconciliation](/gateway/protocol/rpc-talk-config-and-agents#reconcile-a-config-write-after-a-lost-response).

**Setup check.** `openclaw.setup.verify` returns `{ ok: false, status: "unavailable", error }` while saved settings or a restart are pending. Keep the selected model and retry afterwards.

**Setup codes.** A QR or setup-code connection returns a node token and, unless the code is node-only, one operator token. This example is for a limited code; a full-access code adds `operator.admin`:

```json validate=false
{
  "auth": {
    "deviceToken": "…",
    "role": "node",
    "scopes": [],
    "deviceTokens": [
      {
        "deviceToken": "…",
        "role": "operator",
        "scopes": [
          "operator.approvals",
          "operator.questions",
          "operator.read",
          "operator.talk.secrets",
          "operator.write"
        ]
      }
    ]
  }
}
```

See [Device tokens](/gateway/protocol/auth#device-tokens) for how to store them. Wider access needs a separate approval.

**Retired methods.** Use plugin surfaces instead of `canvasHostUrl`, `canvasCapability` or `node.canvas.capability.refresh`. Use `sessions.companion.ask` instead of `sessions.observer.ask`.

### Worker role and closed protocol

Cloud workers use a separate protocol on `/__openclaw__/worker`, or on a loopback port that the Gateway reaches through its own SSH tunnel. You cannot register a worker by hand, and a worker connection cannot call operator, node or plugin methods.

A worker signs in with a short-lived credential, and its build must match the Gateway's. A refused worker sees only `admission-rejected`. The Gateway log has the reason.

<a id="chat-input-custody-capability" />

### Server capabilities

`hello-ok.features.capabilities` lists what this Gateway supports. It does not grant permission. If an entry is missing, do not assume support from the protocol version or the method list.

| Capability                       | Meaning                                                                                                                                                                            |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chat-history-known-messages`    | `chat.history` can leave out messages you already have. See [Chat history](/gateway/protocol/rpc-session-control#chat-history).                                                    |
| `chat-input-custody-v1`          | Queue modes and exact input receipts. See [Chat input reconciliation](/gateway/protocol/rpc-session-control#chat-input-reconciliation).                                            |
| `chat.send.requireIdle`          | Send only when the session is idle. See below.                                                                                                                                     |
| `chat.send.replacesQueued`       | Edit a waiting message in one request. See [Session controller](/concepts/session-controller).                                                                                     |
| `chat-send-routing-contract`     | See [Session control](/gateway/protocol/rpc-session-control).                                                                                                                      |
| `session-approval-recipients-v1` | People without `operator.approvals` may subscribe with `includeApprovals: true` to see approvals they are part of. Without this entry, only clients with `operator.approvals` may. |
| `session-message-order-v1`       | For the same session and observer ID, cleanup waits for registration, not the reply. Without this entry, do not assume that a timed-out registration ran before cleanup.           |
| `ios-agent-finished-v1`          | [Agent completion alerts](/platforms/ios#agent-finished-alerts) for the iOS app.                                                                                                   |
| `control-ui-browser-focus`       | The bundled Control UI can be focused.                                                                                                                                             |
| `control-ui-dashboard-panels`    | The enabled, bundled Control UI can show plugin panels in a focused session Dashboard.                                                                                             |

To send only when idle, set `requireIdle: true` with matching `sessionId` and `expectedSessionId`, and the active branch's `expectedLeafEntryId`. Omit queue modes and intents. A retryable `UNAVAILABLE` with `details.reason: "chat-session-busy"` means the message was not accepted. Send the same request with the same key later.

### Client capabilities

Declare what your client supports in `connect.params.caps`. Unknown entries are ignored. Capabilities do not grant permission.

If the Gateway advertises `node-invoke-traceparent-v1` in `connect.challenge.payload.capabilities`, a WebSocket node that can echo trace context can set `connect.params.nodeInvokeTraceparentMaxBytes` to its maximum incoming message size in bytes. The Gateway includes `traceparent` in the `node.invoke.request` payload only if the complete event fits. Return it on the request frame for `node.invoke.progress` and `node.invoke.result`, not in the method parameters. Omit the offer if the receive limit is unknown.

| Capability                           | Effect                                                                                                                                                                                                                             |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hello-health-on-demand`             | Hello has `snapshot.health: {}`. Use the `health` method when you need it.                                                                                                                                                         |
| `health-summary`                     | Leaves `agents` and `sessions` out of health events and hello.                                                                                                                                                                     |
| `hello-presence-self`                | Hello has only your own presence row. The [presence stream](/gateway/protocol/presence#opt-in-presence-deltas) supplies the rest.                                                                                                  |
| `tool-events`                        | You accept structured tool events.                                                                                                                                                                                                 |
| `inline-widgets`                     | You can render inline widgets.                                                                                                                                                                                                     |
| `no-question-input`                  | You cannot collect structured answers. The agent asks in plain text.                                                                                                                                                               |
| `ultrafast`                          | You accept the value `"ultrafast"`. Without it, that setting is shown as Fast (`true`).                                                                                                                                            |
| `chat-only-assistant-text`           | You render assistant text from `chat` events, so matching `agent` events are left out. See [event families](/gateway/protocol/rpc-bootstrap-and-events#common-event-families).                                                     |
| `chat-queue-status`                  | You show pending inputs, so successful queue notices are left out. `pendingInputs.items[].stuck` marks an input behind a stuck turn.                                                                                               |
| `chat-history-compact-delta-v1`      | Leaves repeated session snapshots out of history updates.                                                                                                                                                                          |
| `chat-history-known-messages`        | `chat.history` can name messages you already have on pages with a `deltaCursor` too. See [Chat history](/gateway/protocol/rpc-session-control#chat-history).                                                                       |
| `chat-cursor-commands-on-demand`     | You fetch cursor commands with `chat.metadata`.                                                                                                                                                                                    |
| `chat-history-silent-reply`          | `sessionInfo.silentReplyRunId` marks a run that ended with a silent reply. Do not infer silence from `done`.                                                                                                                       |
| `chat-history-unclipped-run`         | A bounded `chat.history` page can return `inFlightRunUnclipped: true` when the full live run and history fit. If absent, do not assume the run is complete.                                                                        |
| `chat-history-queue-observation`     | Adds the [pending inputs](/gateway/protocol/rpc-session-control#chat-input-reconciliation) of the whole queue to history.                                                                                                          |
| `long-operation-receipts-v1`         | You keep waiting for the final response after a [long-operation receipt](/gateway/protocol/transport#long-operation-receipts).                                                                                                     |
| `session-editor-attachment-warnings` | `sessions.fork` and `sessions.rewind` can return `editorAttachmentsIncomplete: true`. Tell the user that some attachments were not restored.                                                                                       |
| `model-run-output`                   | For `agent` with `modelRun: true`. If `hello-ok.features.events` also lists it, each `model-run-output` event (`{ requestId }`) means the run is alive, so restart your idle timer.                                                |
| `model-catalog-snapshot`             | Sends the model list after hello. See below.                                                                                                                                                                                       |
| `model-listing-expiry`               | You hide account-only models at `listingValidUntil` (Unix milliseconds). Without either listing capability, you receive only non-expiring rows.                                                                                    |
| `model-listing-ttl`                  | You receive `listingValidForMs` instead of an absolute deadline. Count from the start of the request (or connect), including transit time. Discard expired rows and reread the same catalog scope.                                 |
| `model-catalog-refresh-wait`         | `models.list` with `refresh: true` answers only after discovery finishes, or returns an error. Set a long request timeout. Without this capability, the reply can come sooner and list unfinished providers in `pendingProviders`. |

Tools that need a client capability, such as `screen`, stay in the tool list on every turn. A call fails when the current client lacks the capability or has disconnected.

#### Model list after hello

Send `modelCatalog` with the `model-catalog-snapshot` capability to receive a `models.snapshot` event after hello. It has the same content and permissions as `models.list`, with `target`, `scope`, `catalog` and optional `revision`.

If `connect.challenge.payload.capabilities` includes `model-catalog-revision`, you can send `connect.params.knownModelCatalogRevision`: an empty string to get a revision, or the revision you hold for the same target and scope. If nothing changed, the event has `unchanged: true` and no `catalog`. If you no longer have that list, call `models.list`.

### Node connect example

```json
{
  "type": "req",
  "id": "…",
  "method": "connect",
  "params": {
    "minProtocol": 4,
    "maxProtocol": 4,
    "client": {
      "id": "ios-node",
      "version": "1.2.3",
      "platform": "ios",
      "mode": "node"
    },
    "role": "node",
    "scopes": [],
    "caps": ["camera", "canvas", "screen", "location", "voice"],
    "commands": ["camera.snap", "canvas.navigate", "screen.record", "location.get"],
    "permissions": { "camera.capture": true, "screen.record": false },
    "auth": { "token": "…" },
    "locale": "en-US",
    "userAgent": "openclaw-ios/1.2.3",
    "device": {
      "id": "device_fingerprint",
      "publicKey": "…",
      "signature": "…",
      "signedAt": 1737264000000,
      "nonce": "…"
    }
  }
}
```

## Roles and scopes

| Role       | Client                                                                 |
| ---------- | ---------------------------------------------------------------------- |
| `operator` | CLI, UI or automation                                                  |
| `node`     | A device that offers camera, screen, canvas or commands                |
| `worker`   | A cloud worker on its [own protocol](#worker-role-and-closed-protocol) |

Request only the scopes you need. See the [scope table](/gateway/operator-scopes#scope-levels) and the [scope for each method](/gateway/operator-scopes#method-scope-is-only-the-first-gate).

- To use a Talk secret, read `talk.resolved.config.apiKey`, not `talk.providers.<id>.apiKey`.
- `config.*`, `exec.approvals.*`, `wizard.*` and `update.*` need `operator.admin`. So do `/config set` and `/config unset` sent with `chat.send`.
- Pass paths from `fs.listDir` back unchanged, whitespace included.

### Caps/commands/permissions (node)

A node declares these when it connects:

| Field         | Meaning                                                                         |
| ------------- | ------------------------------------------------------------------------------- |
| `caps`        | Categories such as `camera`, `canvas`, `screen`, `location`, `voice` and `talk` |
| `commands`    | Commands the Gateway may invoke                                                 |
| `permissions` | OS permission states, such as `screen.record` and `camera.capture`              |

The Gateway still applies its own allowlists and [node pairing approval](/gateway/operator-scopes#node-pairing-approvals).

After connecting, a node can publish more for agents to use. Both kinds disappear when the node disconnects.

| Method                    | Publishes                                                                                                                                                                         | Turn off with                              |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `node.pluginTools.update` | Plugin or MCP tools. Each needs a `name` and a `command` from the node's approved commands, and cannot use the plugin ID `core`. A name that is already taken gets a node prefix. | `gateway.nodes.pluginTools.enabled: false` |
| `node.skills.update`      | The node's full skill list, each with a name, description and `SKILL.md` content                                                                                                  | `gateway.nodes.allowSkills: false`         |

A headless node host must restart to publish changes to its MCP configuration.
