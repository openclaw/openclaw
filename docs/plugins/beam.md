---
summary: "Publish coding sessions for shared viewing and live Team continuation"
read_when:
  - Sharing a Claude Code or Codex session with trusted Gateway operators
  - Continuing a beamed conversation with a Team agent
  - Configuring an authenticated session-ingest endpoint without connecting a node
  - Auditing what Beam stores and exposes
title: "Beam plugin"
---

The bundled `beam` plugin receives a sanitized coding-session snapshot over authenticated HTTP and shows it in the Control UI sidebar's **Beam** catalog. The source computer sends text out; OpenClaw never connects back to it and receives no filesystem, terminal, tool, or node capability.

## Enable

Beam is disabled by default.

```bash
openclaw plugins enable beam
openclaw plugins disable beam
```

Equivalent config:

```json5
{
  plugins: {
    entries: {
      beam: { enabled: true },
    },
  },
}
```

Enablement applies to a running Gateway automatically. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

Before you configure an outbound [mirror](#mirroring), run `openclaw beam doctor --json`. It exits with status 1 if this machine's cleaner is missing or fails verification. Receiving and viewing do not need the cleaner.

## Authentication

The receiver uses normal Gateway HTTP authentication.

- With `gateway.auth.mode: "trusted-proxy"`, send requests through the configured identity-aware proxy. Beam records the uploader's OpenClaw profile ID when available.
- With token or password auth, send `Authorization: Bearer <gateway-token-or-password>`.
- Do not enable Beam with `gateway.auth.mode: "none"` unless another private ingress fully authenticates every request.

With Cloudflare Access, a local CLI can authenticate like this:

```bash
cloudflared access login https://gateway.example.com
cloudflared access curl https://gateway.example.com/api/v1/beam/sessions \
  -H 'Content-Type: application/json' \
  --data-binary @sanitized-beam.json
```

The `beam` skill in [openclaw/agent-skills](https://github.com/openclaw/agent-skills) handles transcript discovery, redaction, Cloudflare Access login, and upload for Claude Code and Codex.

## Request

```http
POST /api/v1/beam/sessions
Content-Type: application/json
```

```json
{
  "version": 1,
  "beamId": "0123456789abcdef0123456789abcdef",
  "source": "claude",
  "sourceModel": { "provider": "anthropic", "model": "claude-opus-4-1" },
  "title": "Fix the upload flow",
  "updatedAt": "2026-07-20T12:00:00.000Z",
  "completed": false,
  "items": [
    { "type": "userMessage", "text": "Fix the upload flow." },
    { "type": "agentMessage", "text": "Implemented and tested." },
    { "type": "other", "text": "3 read, 2 write, 1 execute; raw tool outputs dropped: 4" }
  ]
}
```

Send `items` oldest first. `sourceModel` is optional. Beam rejects unknown fields, invalid item types, empty text, more than 200 items, item text over 6,000 characters, non-JSON requests, and bodies over 56 KiB.

```json
{
  "ok": true,
  "publicationId": "abcdef0123456789abcdef0123456789",
  "beamId": "0123456789abcdef0123456789abcdef",
  "url": "/beam/fix-the-upload-flow-0123456789ab"
}
```

The URL uses the title slug and a 12-character id prefix. The id is authoritative: bare-id links, longer prefixes, and links with an older title still resolve. A configured Control UI base path prefixes the route. The URL is not public access. Restricted Visitor uploads also return `"canView": true`: that Visitor can open their own snapshot while their invitation is active.

Uploading the same `beamId` with a newer `updatedAt` updates the row. An equal timestamp can refresh it or mark it completed, but not return it to live. Older uploads return `200` and are ignored.

## Read a portable snapshot

Discover the receiver's operations for your credentials with `GET /api/v2/beam/capabilities`. An operator can read the shared snapshots. A Visitor with a current invitation can read their own publications.

For a known full Beam ID, request `GET /api/v2/beam/snapshots/{beamId}/head`. It returns a strong ETag in `revision`, a SHA-256 `digest`, and usually an opaque `publicationId` and relative `apiUrl`. Append `/snapshot` to `apiUrl` to read the chronological v2 packet. The `Beam-Digest` response header covers the exact JSON bytes.

- Resolve links against the exact request URL, because a reverse proxy can mount the Gateway under a path.
- Older rows return `legacy_unbound` and a `snapshotUrl`. Read it with `If-Match` set to the advertised revision.
- A link to a deleted publication cannot read a later one with the same Beam ID.

### Publish a portable packet

Send the reviewed v2 JSON bytes with `PUT /api/v2/beam/snapshots/{beamId}` and a fresh UUID in `Idempotency-Key`. Create with `If-None-Match: *`, or replace the selected revision with `If-Match`. The receipt returns the accepted digest and `applied` or `unchanged`.

Keep the UUID and original bytes when you retry. A changed body or precondition with the same UUID returns a conflict. The receiver keeps up to 10,000 write receipts for seven days, and a restricted Visitor can hold 400. At that limit, wait for the seconds in `Retry-After` and retry with the same UUID. Both API versions share the same per-IP upload limits.

If a precondition fails, inspect the current head; a v1 write may have superseded your revision. Speaker labels in a packet confer no Gateway identity. See the [Beam packet schema and validator](https://github.com/openclaw/beam/tree/a4272c5bde4e52cdf87a1534447a6b98f3fb4a7b/schema).

### Release the reviewed revision

Only the verified original publisher with current write permission sees `canRelease: true`. Send `POST {apiUrl}/release` with the same strong `If-Match`, a fresh UUID in `Idempotency-Key`, and `{"digest":"sha256:…"}` for the accepted bytes. Keep the UUID across timeouts; a retry can recover the receipt after the snapshot expires.

Read `GET {apiUrl}/destination` to inspect the bound conversation. An unbound release can create a destination while the snapshot is retained. A missing or changed destination requires reconciliation.

### Send an instruction to the destination

After release, send `POST {apiUrl}/continue` with a new UUID in both `Idempotency-Key` and `requestId`, a nonempty `instruction` of up to 48 KiB, and an optional `agent` for the initial destination. The whole request must fit the advertised HTTP body limit. Later instructions use the original destination.

After a timeout, read `GET {apiUrl}/requests/{requestId}`:

| Outcome                | Meaning                                                    |
| ---------------------- | ---------------------------------------------------------- |
| `pending`              | A claim exists.                                            |
| `accepted`             | The Gateway accepted the turn.                             |
| `needs_reconciliation` | Inspect the existing conversation. Keep the original UUID. |

Outcome receipts last seven days. Each publication accepts 2,048 distinct request IDs; after that, open the bound Team conversation to continue. Shared Gateway credentials use one replay domain; verified person accounts have their own.

## Continue on the Team Gateway

Publishing shares a read-only snapshot. To move the conversation:

1. Run the Beam skill's `handoff` command with the exact source session. It retires that Beam identity on the sender and releases the publication. Release requires the original verified publisher; shared-token and ownerless snapshots cannot be released.
2. Send a message in the Beam composer, or use the skill's `continue` command with your authenticated remote OpenClaw profile.

The first message creates one ordinary Team conversation for the selected agent, seeded once with the sanitized history. New messages run there with the destination's own account and tools. Copied history is reference only; only new operator messages authorize actions.

- Reopening the original Beam link opens the same conversation, subject to normal read permissions. Retrying does not import history again.
- Released sources reject later uploads with `409`. An expired publication cannot be recreated.
- Beam does not stop the original local harness. Local turns after release are not Team turns.
- The source model is matched to an available destination model under normal policy; otherwise the destination default applies. Source credentials and account selections never transfer.
- Uncertain, pending, deleted, or mismatched destinations require reconciliation; Beam does not create another conversation silently.

## Storage and visibility

Beam stores sanitized payloads in OpenClaw's shared SQLite plugin state.

| Limit                 | Value                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------- |
| Sessions              | 500. Staff uploads evict the oldest entry; restricted Visitor creation is rejected instead. |
| Live rows per Visitor | 20 per verified publisher. Existing owned rows can still be refreshed.                      |
| Retention             | Seven days, refreshed by each accepted update.                                              |

Limit refusals return `429`. Updates to a row the guest does not own return `403`.

| Caller                                                                                                       | Can do                                                                                                            |
| ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| Any client with `operator.read`                                                                              | View every beamed session                                                                                         |
| Staff with `operator.write` or `operator.admin`                                                              | Also upload, update, delete, and continue any row                                                                 |
| Restricted guest with `operator.sessions.write`, a verified profile, and a current Visitor Access invitation | Publish a new row, and refresh, view, and continue only rows they first published. No catalog listing or deletion |

OpenClaw operator scopes are not tenant isolation; use a separate Gateway when sessions must be isolated between teams or machines.

Guest access uses the `beam.owned.list`, `beam.owned.read`, and `beam.owned.continue` methods. Rows without a recorded initial publisher cannot be claimed by a guest.

User turns show the verified publisher of the current snapshot, not individual authors within a multi-user transcript. Shared-token uploads and older snapshots display **User**; upload again through personal authentication to attribute them.

The Team conversation belongs to its authenticated creator and follows ordinary session sharing, sandbox, tool, and model policy. Once bound, the Beam link keeps opening it after the snapshot expires or is deleted. A released snapshot that expires before a destination exists cannot be imported later.

### Delete

Any operator with `operator.write` can delete a Beam from its sidebar row menu. Deletion is permanent. For an unreleased source, a new upload with the same `beamId`, including one from an active mirror, recreates the row. A released source cannot be recreated. Deleting a snapshot never deletes the destination conversation.

## Security boundary

Beam publication is not remote control.

- The official skill removes raw tool results, reasoning, prompts, local paths, credentials, cookies, and auth material before upload.
- The receiver treats every transcript as untrusted text. The first message in the Beam composer is the explicit operator action that copies it into a new session.
- A v2 publisher can also include one reviewed PNG and an optional PDF in the [same publication](#share-a-screenshot).
- Requests are rate-limited and concurrency-limited before the body is read.

## Mirroring

An opt-in mirror continuously publishes this machine's active local coding sessions (including Claude Code and Pi sessions with a verified local source) to a remote Beam receiver, such as a shared team Gateway.

```json5
{
  plugins: {
    entries: {
      beam: {
        enabled: true,
        config: {
          mirror: {
            endpoint: "https://team.example.com/api/v1/beam/sessions",
            token: { source: "env", provider: "default", id: "BEAM_TEAM_TOKEN" },
            catalogs: ["claude", "codex"],
          },
        },
      },
    },
  },
}
```

| Key                   | Default  | Description                                                                                                                                                                                                                      |
| --------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `endpoint`            | required | Final receiver URL. Redirects are not followed. HTTPS is enforced except for `localhost`/`127.0.0.1`/`::1`. A changed v1 endpoint starts fresh delivery; a new v2 endpoint needs its own [enrollment](#enroll-a-v2-publication). |
| `token`               | none     | Gateway credential for the receiver, sent as `Authorization: Bearer`. Plain string or secret reference. An unavailable token disables only mirroring; restore it, then run `openclaw secrets reload`.                            |
| `catalogs`            | required | Session catalog ids to mirror. An empty list mirrors nothing. The local `beam` catalog is always excluded.                                                                                                                       |
| `pollSeconds`         | 30       | Scan interval. Minimum 10.                                                                                                                                                                                                       |
| `activeWindowMinutes` | 180      | Sessions with newer activity stay mirrored. An idle session gets a final `completed` update, retried until accepted or the seven-day retention ends. v1 retries do not survive a Gateway restart; v2 updates do.                 |

The mirror sends visible user and agent messages through the Beam cleaner. Tool calls, tool results, and reasoning contribute counts only. If the cleaner is missing or fails, nothing is uploaded. Source and participant identifiers stay on the sending machine. Uploads over 200 items or 56 KiB drop the oldest items and are marked `truncated`.

Each poll covers the newest 32 active v1 sessions, or up to 32 active and 32 completed v2 enrollments. Ambiguous sources, such as imported copies and rebindable aliases, need explicit selection.

When mirroring or browsing Claude sessions on paired nodes, update those nodes with the Gateway. Older nodes can report an update-required error.

### Enroll a v2 publication

1. For a Codex source, install the official plugin on the source Gateway with `openclaw plugins install codex`. See [Codex harness setup](/plugins/codex-harness). The receiving Gateway needs only Beam.
2. Set the mirror endpoint to the Team Gateway's final `/api/v2/beam` URL and add the source catalog to `mirror.catalogs`. The receiver's capabilities must advertise both `publish` and `release` for the configured publisher; a shared write-only credential cannot enroll.
3. List native sources with the `sessions.catalog.list` Gateway method.
4. As an administrator on the **source Gateway**, enroll the selected row:

```bash
openclaw gateway call beam.mirror.enroll --params '{"source":{"catalogId":"codex","hostId":"gateway:local","threadId":"NATIVE_THREAD","agentId":"main","sourceHomeId":"SOURCE_HOME"}}'
```

The response contains the Beam ID, `head.publicationId`, and `head.revision`. Later polls update only this publication, including after a restart or disable/re-enable.

- **Lost response:** repeat the command to see the unconfirmed Beam ID and expected digest. Inspect the publication on the Team Gateway, then repeat enrollment with its exact `head.publicationId` as `confirmGeneration` next to `source`. The service never retries an initial create.
- **Rotated bearer token:** configure the new token for the same publisher, reload secrets, and repeat `beam.mirror.enroll` with the original `source` and `confirmGeneration`. A different publisher or receiver, or a released publication, leaves the binding unchanged. Cloudflare Access credentials supplied by a gateway-side proxy can rotate at that proxy.

## Share a screenshot

With a Beam CLI that supports screenshot publishing, send a reviewed v2 packet and one PNG through the same link:

```sh
beam bundle create task.beam.json --attach screenshot.png --out task.beam.zip
beam share task.beam.zip --to https://gateway.example
```

The screenshot appears after the conversation; select it to view or download the original. The PNG can be up to 512 KiB and 16,777,216 pixels, and it retains its original metadata. Its visibility and lifetime follow the snapshot. Sharing the packet alone removes the screenshot. The Gateway advertises `publishScreenshot` only to callers with publishing access.

### Include a PDF on the same link

```sh
beam bundle create task.beam.json --attach screenshot.png --attach brief.pdf --out task.beam.zip
beam share task.beam.zip --to https://gateway.example
```

The PNG and PDF can each be up to 512 KiB, with a combined limit of 704 KiB. Review the PDF before sharing: every reader with access to the snapshot can download its original bytes, including embedded content and metadata. The Gateway advertises `publishAttachments` and its byte limits to authorized publishers.

HTTP clients can list the PDF's name, byte count, and digest at `{apiUrl}/attachments`, then download it at `{apiUrl}/attachments/{digest}`. Removing the PDF, archiving the snapshot, or revoking the reader's access prevents further downloads.

## Troubleshooting

| Error                                                       | Cause and fix                                                                                                                                       |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `404 Not Found`                                             | Beam is disabled, failed to apply, or the request reached another Gateway. [Inspect the plugin](/plugins/manage-plugins#apply-changes-and-inspect). |
| `401 Unauthorized`                                          | The request did not satisfy Gateway HTTP auth. Check the bearer credential or trusted-proxy/Access session.                                         |
| `405 Method Not Allowed`                                    | The v1 receiver accepts only `POST`.                                                                                                                |
| `413 Payload Too Large`                                     | The request exceeded 56 KiB. Drop older messages until it fits.                                                                                     |
| `429 Too Many Requests`                                     | You hit the request or concurrency limit. Retry after the current minute.                                                                           |
| `beam mirror upload blocked ... receiver returned redirect` | Set `mirror.endpoint` to the final receiver URL. If you fixed the receiver at the same URL, restart the Gateway.                                    |

## Related

- [Control UI](/web/control-ui)
- [Control UI URLs](/web/urls)
- [Operator scopes](/gateway/operator-scopes)
- [Trusted proxy auth](/gateway/trusted-proxy-auth)
- [Plugin management](/plugins/manage-plugins)
