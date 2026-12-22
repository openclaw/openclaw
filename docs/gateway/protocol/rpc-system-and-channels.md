---
summary: "Gateway RPC families for system status, memory, models, channels, plugins, messaging, and the operator terminal"
read_when:
  - Looking up a system, memory, model, channel, or plugin RPC
  - Wiring operator terminal or messaging methods
  - Checking the scope a gateway method requires
title: "Gateway protocol system and channel methods"
sidebarTitle: "System and channels"
doc-schema-version: 1
---

RPC method families for gateway status and identity, models and usage, channels and login, plugin management, messaging and logs, and the operator terminal.

## System and identity

- `health` returns the cached or freshly checked gateway health snapshot.
- `diagnostics.stability` (`operator.read`) returns the recent bounded stability recorder: event names, counts, byte sizes, memory readings, queue/session state, channel/plugin names, session ids. It contains no chat text, webhook bodies, tool outputs, raw request/response bodies, tokens, cookies, or secrets.
- `status` returns the `/status`-style gateway summary; sensitive fields only for admin-scoped operator clients.
- `gateway.identity.get` returns the gateway device identity used by relay and pairing flows.
- `system-presence` returns the current presence snapshot for connected operator/node devices.
- `system-event` appends a system event and can update/broadcast presence context.
- `last-heartbeat` returns the latest persisted heartbeat event.
- `set-heartbeats` enables or disables only the converted/default proactive jobs recorded by Doctor or setup. It does not affect other automations or recreate deleted jobs.
- `gateway.restart.preflight` is a deprecated, read-only preview of active work. It does not block new work; use `gateway.restart.request` in new restart flows.
- `gateway.suspend.prepare` returns `busy` for tracked activity by default. With `drain: true`, the lease can be ready once protected writes settle, even while agent turns run. While prepared, WebSocket connects still work, but new work is refused except `gateway.suspend.*` and an exact targeted non-safe `gateway.restart.request`. `gateway.suspend.status` checks the lease, and `gateway.suspend.resume` releases it after thaw or an aborted host operation.

## Models and usage

- `models.list` returns the runtime-allowed model catalog. See [`models.list` views](/gateway/protocol/operator-methods#models-list-views). A row may carry `family`, the model's developer lineage (for example `anthropic`); it is absent when unknown. See [model family](/plugins/manifest/models#model-family).
- `usage.status` returns provider usage windows/remaining quota summaries. Clients advertising `usage-refreshing` receive an immediate `refreshing: true` placeholder on a cold cache and must refetch on a bounded schedule; other callers wait for the provider read.
- `usage.cost` returns aggregated cost usage summaries for a date range. Pass `agentId` for one agent, or `agentScope: "all"` to aggregate configured agents.
- `doctor.memory.status` returns provider health for a native memory provider, or vector-memory / cached embedding readiness for a legacy provider. Pass `{ "probe": true }` or `{ "deep": true }` only for an explicit legacy embedding provider ping, and `{ "agentId": "agent-id" }` for a specific agent.
- `sessions.usage` returns per-session usage summaries, with the same `agentId` and `agentScope: "all"` options.
  - Token counts are exact; cost addition can differ at floating-point precision. Rows still being computed are marked `computing` in a partial snapshot.
  - Every request has a 15-second deadline. An overview (`projection: "overview"`) that reaches it returns partial usage (`time-budget`).
  - Detail reports permit at most 20,000 session instances after creator filtering. Narrow the date range or open a session if you exceed that.
- `sessions.usage` and `usage.cost` accept `mode: "specific"` with an IANA `timeZone` for DST-aware calendar-day buckets. `utcOffset` remains supported for older clients and as a fallback for unrecognized zones.
- `sessions.usage.timeseries` returns timeseries usage for one session.
- `sessions.usage.logs` returns usage log entries for one session. `limit` defaults to 200 and is capped at 1000; non-positive or fractional limits return an empty list.
- Both detail methods accept the selected row's `key` and optional `agentId`. Pass both for an unqualified key such as `global`.

## Memory

- `memory.search` with `version: 2` searches the selected provider and returns provider-scoped references. Omitting `version`, or sending `version: 1`, uses the legacy file-shaped contract only for legacy providers. A native provider returns an error naming the plugin; retry with `version: 2`.
- `memory.get` resolves a provider-scoped reference through the selected provider.
- `memory.status` reports selected-provider health.

These methods require operator read authority.

## Channels and login helpers

- `channels.status` returns built-in + bundled channel/plugin status summaries.
- `channels.start` (`operator.admin`) starts one channel account without re-authenticating. Params `{ channel, accountId? }`; omitted `accountId` selects the default account. Responds `{ channel, accountId, started, outcome }`. `started` is true only when the runtime reports `running: true`; it is not a connectivity check. `outcome` is `{ status: "handed-off" }`, `{ status: "retry", reason }`, or `{ status: "skipped", reason }`. It overrides automatic-start suppression. See [Per-account recovery](/cli/channels#per-account-recovery-non-destructive).
- `channels.stop` (`operator.admin`) stops one channel account and keeps its credentials. Same params. Responds `{ channel, accountId, stopped }`.
- `channels.logout` logs out a specific channel/account where the channel supports it.
- `web.login.start` starts a QR/web login flow. Optional params `{ channel, accountId, force, timeoutMs, verbose }`.
  - Omitting `channel` selects the first loaded QR-capable provider (legacy behavior).
  - `accountId` is required when the channel has more than one configured account; otherwise the error lists the valid IDs.
  - The response may include an opaque `sessionKey`. Start a new login if channel configuration changes during pairing.
- `web.login.wait` waits for that flow and starts the channel on success. Optional params `{ channel, accountId, sessionKey, timeoutMs, currentQrDataUrl }`. Use the same `channel` and `accountId` as `web.login.start` and pass its `sessionKey` unchanged.
- `push.test` sends a test APNs push to a registered iOS node.
- `voicewake.get` returns the stored wake-word triggers.
- `voicewake.set` updates wake-word triggers and broadcasts the change.

### Channel DM pairing

These methods manage channel DM access requests. They are separate from
[device bootstrap](/gateway/protocol/rpc-devices-nodes-and-approvals#device-pairing-and-device-tokens).

| Method                     | Request                                                                         | Result                                                                                                                                      |
| -------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `channels.pairing.list`    | optional `channel`, `accountId`                                                 | `accounts`, `requests`, `commandOwnerConfigured`, `limits`. Rows contain a `requestId` and sender/account metadata, never the pairing code. |
| `channels.pairing.approve` | `channel`, `accountId`, `requestId`; optional `notify`, `bootstrapCommandOwner` | `requestId`, `senderId`, `notification`, `commandOwnerBootstrap`                                                                            |
| `channels.pairing.dismiss` | `channel`, `accountId`, `requestId`                                             | `requestId`, `senderId`                                                                                                                     |

The local CLI uses two `operator.admin` branches after negotiating the corresponding
[owner capability](/gateway/protocol/versioning#local-state-owner-routing):

| Method                     | Request                                                             | Result                                                                                                                                    |
| -------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `channels.pairing.list`    | `format: "cli"`, `channel`, `expectedOwnerId`; optional `accountId` | Raw request array containing `id`, `code`, `createdAt`, `lastSeenAt`, and optional `meta`. Expired or excess pending requests are pruned. |
| `channels.pairing.approve` | `channel`, `code`, `expectedOwnerId`; optional `accountId`          | `{ id, entry }`, where `entry` is the raw approved request, or `null` when no pending code matches.                                       |

`code` and `requestId` are mutually exclusive. Omitting `accountId` in the CLI branch
covers all accounts.

## Plugin management

- `plugins.list` (`operator.read`) returns the installed plugin inventory, curated official picks, diagnostics, the runtime `generation`, and whether the install mode allows mutations. Each plugin has its runtime state, configured enablement, and `catalogId` discovery identity.
  When `hello-ok.features.capabilities` includes `skill-plugin-catalog-names`, `plugins.list` and `skills.status` accept `projection: "names"` and return only an array of `{ name }` entries.
- `plugins.recipes` (`operator.read`) accepts `{ kind }` and returns `{ recipes }` with matching [recipes](/plugins/manifest#recipes) including `pluginId` and `pluginName`.
  - `kind` contains at least two dot-separated parts starting with lowercase letters. `id` starts with a lowercase letter or digit. Both allow lowercase letters, digits and dashes, up to 64 characters each.
  - Consumers validate supported versions and `spec`, a JSON object limited to 16,384 serialized characters with finite numbers. An invalid declaration discards the plugin's recipe list with a warning.
- `plugins.inspect` (`operator.read`) accepts `{ pluginId }` for installed, staged, or official candidates; `{ source: "clawhub", packageName, version? }` for ClawHub plugins; or `{ catalogId, version? }`. Installed and staged inspections include a `reviewToken` for capability consent. Remote inspections cannot issue one: their `declaredSurfaceStatus` is `partial` or `unavailable`, so an empty group does not mean the package declares no such capability.
- `plugins.search` (`operator.read`) searches installable ClawHub code-plugin and bundle-plugin families. Pass non-empty `query` and optional `limit` from 1 to 100.
- `plugins.catalog.browse` (`operator.read`) returns ClawHub discovery results with local installed and bundled state.
  - The Control UI sends `searchSource: "openclaw-control-ui"` for typed searches of at least two characters, so ClawHub records the query, source, and remote result counts. Installed inventory and operator, device, and session identities are not included. Set `CLAWHUB_DISABLE_TELEMETRY` to opt out.
  - For a historical app-connection card, send `{ archivedApp: { pluginId, slug } }` instead of a query. The response has `items: []` and, when known, `archivedApp.installed`. A missing `archivedApp` means unknown, not uninstalled. `catalogId` and `packageName` appear only when an exact official match can be reinstalled by this viewer. `iconUrl` and `pluginIconUrl` are keys for the authenticated Gateway catalog-icon endpoint, not browser URLs.
- `plugins.catalog.get` (`operator.read`) accepts `{ id, version? }` with an ID from `plugins.catalog.browse`. It returns publisher metadata, README, topics, tags, release notes, capabilities, configuration, verification, and security when ClawHub supplies them. `detail.selectedRelease` names the actual release, or null. `detail.metadata` reports missing data. `remoteError` explains a registry failure. Local-only identities do not support version selection.
- `plugins.install` (`operator.admin`) accepts these source-specific request fields:

  | `source`      | Fields                                                                     |
  | ------------- | -------------------------------------------------------------------------- |
  | `bundled`     | `pluginId`, optional `spec`                                                |
  | `clawhub`     | `packageName`, optional `version`, `expectedPluginId`, `expectedIntegrity` |
  | `git`         | `spec`                                                                     |
  | `local`       | `path`, optional `link`                                                    |
  | `marketplace` | `marketplace`, `plugin`                                                    |
  | `npm`         | `spec`, optional `pin`, `expectedPluginId`, `expectedIntegrity`            |
  | `npm-pack`    | `archivePath`                                                              |
  | `official`    | `pluginId`, optional `version: "latest"`, `pin`                            |

  Rules for every source:

  - Each request can include `mode: "install" | "update"` (default install), `acknowledgeInstallPolicyWarning: true`, and `acknowledgeCapabilities: { reviewToken }`.
  - A successful response includes the installed catalog entry, with the same `catalogId` as `plugins.list`.
  - Local paths, npm-pack archives, marketplace sources, and local Git sources require a local connection; paths refer to the Gateway host. Use an npm spec for a specific official package version.
  - A chat card can pass its `sessionKey` and optional `agentId`, as in `chat.send`. After the new plugin loads, the Gateway prompts the agent to continue in that chat. If a shared MCP connection needs sign-in, the card offers **Sign in** instead.
  - When an install downloads its package from ClawHub, the Gateway adds an `installSource` label to that download request so ClawHub can count installs by where they started. The Gateway chooses the label; clients do not send it. A chat card or the agent's `plugins` tool sends `openclaw-welcome` in the first-run welcome chat and `openclaw-chat` in any other conversation. The Control UI Plugins page sends `openclaw-control-ui`, and `openclaw plugins install` sends `openclaw-cli`. Updates, other callers, and installs that do not download from ClawHub send no label. The label adds no operator, device, session, or conversation identifier. `CLAWHUB_DISABLE_TELEMETRY` omits the label; the package still downloads.
  - When install policy returns `warn`, the error `details` include `installPolicyCode: "install_policy_warning_acknowledgement_required"`, the target, reason, and optional findings. After review, retry with `acknowledgeInstallPolicyWarning: true` to approve every warning in that install. `block` and policy failures are terminal.

- `plugins.setEnabled` (`operator.admin`) changes one plugin's enabled policy with `{ pluginId, enabled, acknowledgeCapabilities? }`. The response includes the updated catalog entry and any slot-selection warnings.
- `plugins.reload` (`operator.admin`) reloads 1–64 plugins with `{ plugins: [{ pluginId, installHash?, sourceDigests? }], acknowledgeCapabilities? }`, preserving enablement. The response contains `pluginIds`, `restartRequired`, and a `runtime` receipt.
- `plugins.refresh` (`operator.admin`) refreshes plugin metadata and applies the resulting registry with `{}`.
- `plugins.uninstall` (`operator.admin`) removes one externally installed plugin with `{ pluginId, keepFiles? }`: config references, the install record, and managed files. Bundled plugins can only be disabled. The response lists the removal actions.

### Catalog detail and client confirmation

`detail.downloadability` has one of these shapes:

| Status                                         | Meaning                                                                |
| ---------------------------------------------- | ---------------------------------------------------------------------- |
| `{ "status": "downloadable" }`                 | The source has confirmed selected-release artifact availability.       |
| `{ "status": "unavailable", "reason": "..." }` | A missing release or source download policy prevents download.         |
| `{ "status": "unknown", "reason": "..." }`     | The source cannot establish availability, or the registry read failed. |

ClawHub does not confirm stored artifacts, so a permitted ClawHub release reports
`unknown`, never `downloadable`.

A native client collects its own confirmation, then calls `plugins.install` with
`source: "clawhub"`, the exact returned `packageName`, and `selectedRelease.version`
when present. Do not rebuild the package name from a runtime plugin ID. If the install
needs capability consent or a policy acknowledgment, show that review and retry.
Catalog inspection does not grant consent.

### Mutation results and recovery

Plugin mutations apply without restarting the Gateway. Successful responses include
`restartRequired` and a `runtime` receipt with `operationId`, `generation`,
`pluginIds`, and optional `sourceDigests`. The Gateway then broadcasts
`plugins.changed` with `{ generation }`.

- `plugins.refresh` and runtime-only changes work with read-only, Nix-managed, and root `$include` configurations.
- Reloading a loaded, enabled bundled plugin refreshes its registrations and returns `restartRequired: true`. Restart the Gateway to load updated bundled code. With the development-only `OPENCLAW_DEV_RELOAD_BUNDLED_PLUGINS=1`, the code is recaptured and `restartRequired` is `false` with a warning. Replacing external plugin code returns `restartRequired: false`.
- If another plugin or config operation is applying, requests return retryable `UNAVAILABLE` with `retryAfterMs` before anything changes. Failures after a mutation starts are not automatically retryable.
- Runtime replacement errors include `details.runtime.phase` and `details.runtime.committed`. If a later step fails after publication, `details.runtime` keeps `committed: true` and `details.runtimeAttempt` reports the failed attempt. Refresh your runtime view after any committed change.
- An install error with `details.persistence: { operation: "install", pluginId }` means the installation was saved. Fix the reported problem and reload the plugin instead of repeating the install, even if `details.runtime.committed` is `false`.

Install, enable, and reload may require capability consent. Review the declared
capabilities and pass `acknowledgeCapabilities: { reviewToken }`. This is separate from
install-policy approval. See [Plugin management](/plugins/manage-plugins).

Reload preconditions are optional:

- `installHash` is the lowercase SHA-256 of the normalized saved install record and requires a tracked package. Consent can update the record; reload then fails without publishing, and the caller must refresh its expected hash.
- `sourceDigests` maps resolved runtime plugin IDs to lowercase SHA-256 source digests. It requires Node's synchronous module hooks. Runtimes without them, including Bun 1.4.3, omit these digests and reject requests that supply them. See [runtime instance and source lifetime](/plugins/architecture#runtime-instance-and-source-lifetime).

## ClawHub catalog discovery

`catalog.browse` and `catalog.searchKeywords` require `operator.read` and install
nothing. Check `hello-ok.features.methods` before using them. Registry requests run on
the Gateway.

### Browse and search

Call `catalog.browse` with these fields:

| Field          | Contract                                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------------------------ |
| `kind`         | Required: `plugin` or `skill`.                                                                                     |
| `query`        | Optional text, at most 200 characters. Whitespace-only text means browse.                                          |
| `feed`         | `catalog` (default) or `trending`. Search cannot select `trending`.                                                |
| `officialOnly` | Optional boolean, default `false`. Excludes any listing without an explicit official flag.                         |
| `pageSize`     | Integer from 1 to 100, default 20.                                                                                 |
| `cursor`       | Opaque continuation from the same kind, feed, and filter request. Search does not accept a cursor.                 |
| `agentId`      | Selects the skill workspace. Omit only when the Gateway can select an agent unambiguously. Not needed for plugins. |

For example:

```json
{
  "kind": "skill",
  "officialOnly": true,
  "pageSize": 20,
  "agentId": "main"
}
```

The response contains `items` and `mode` (`catalog`, `trending`, or `search`).

- Catalog and trending pages can return `nextCursor`. Filtering can produce an empty page with a cursor; continue while it exists. Trending is a ranking feed, not the complete catalog.
- Search returns at most `searchLimit` candidates, equal to the page size, with no continuation.
- `remoteError` means registry discovery failed; any returned cursor repeats the input so you can retry the page. An installation-status failure returns `UNAVAILABLE`.
- In `plugins.catalog.browse`, a category can include an opaque `previewCursor`. Pass it back with the same `category` and `intent: "all"` to continue that shelf; omit it for the full category.

Each item has `kind`, `registry`, `id`, `catalog` metadata, and `local` facts. Treat
`(kind, registry, id)` as its identity.

- **Plugins:** `ch_...` IDs work with `plugins.catalog.get`, and `catalog.packageName` is the install name.
- **Skills:** the ID equals `installRef` (`@publisher/slug` or a source-qualified external reference). Pass it unchanged as `slug` to skill lifecycle RPCs. `installOnly` entries have no detail card. Local facts include `agentId`, `installed`, `enabled`, `eligible`, and, when installed, `skillKey`.

### Bulk keyword discovery

Call `catalog.searchKeywords` with `keywords` (1–100 nonblank strings, each at most 200
characters), optional `kinds` (`plugin`, `skill`, or both; default both), `agentId`,
`pageSize` (1–100, default 20), and an optional returned `cursor`. The Gateway
normalizes and deduplicates the terms, searches each separately for each kind, and
returns only official listings.

The response contains the normalized `keywords`, `items`, `searchLimit: 100`, `errors`
(each with `kind`, `query`, and `message`), and optional `nextCursor`. The
100-candidate limit applies per term and kind, so this is not exhaustive. Retry a
request with errors to recover failed terms.

Each page repeats the searches. A listing may repeat or be skipped if the registry
changes; restart discovery for a fresh traversal. Allow a longer RPC timeout for large
keyword sets.

### Upstream contracts and gaps

Official filtering uses the listing's own official flag. Publisher status, featured
status, and verification tiers do not qualify a listing. External-source skills can
appear in trending but have no such flag, so they never qualify. `skills.search` keeps
its cross-source search and omitted-query trending behavior, with an optional
`official` field.

## Messaging and logs

- `chat.history`, `chat.startup`, and live `session.message` payloads are display projections. They omit provider replay bookkeeping.
- `send` is the direct outbound-delivery RPC for channel/account/thread-targeted sends outside the chat runner. When a `message_sending` plugin hook cancels the send, it fails with non-retryable `INVALID_REQUEST` and `details: { deliveryStatus: "suppressed", suppressionReason: "cancelled_by_message_sending_hook" }`. Nothing was delivered; retrying with the same idempotency key returns the same error.
- `logs.tail` returns the configured gateway file-log tail with cursor/limit and max-byte controls.

## Operator terminal

Every terminal method requires `operator.admin`. `gateway.terminal.enabled` is on by
default; `false` refuses every method. Fully sandboxed agents are refused, and an agent
policy change closes existing PTYs, detached ones included.

- `terminal.open` starts a host PTY for an explicit `agentId` or the default agent and returns the resolved agent, working directory, shell, and confinement state. Passing `sessionKey` binds the PTY to that agent session with the caller as first viewer; omitting it creates a connection-owned terminal.
- `terminal.input` and `terminal.resize` work on terminals the connection owns or views. `terminal.close` kills a connection-owned session but only detaches a viewer from an established agent-owned one. A new session-bound terminal is discarded if its initiating viewer leaves before the browser or agent first uses it.
- `terminal.upload` accepts one base64 file up to 16 MiB, stages it in a private 24-hour temporary directory on the session's host, and returns the absolute path. It never writes terminal input or executes a command.
- `terminal.list` returns attachable sessions. `terminal.attach` returns the replay buffer and either takes over a connection-owned session (the previous owner receives `terminal.exit` with reason `detached`) or adds a viewer to an agent-owned one.
- `terminal.data` and `terminal.exit` events stream to the owner and attached viewers.
- A connection-owned session whose connection drops stays reattachable for `gateway.terminal.detachedSessionTimeoutSeconds` (default 300; `0` kills it on disconnect). Agent-owned sessions survive viewer disconnect.

The agent-facing `terminal` tool can list, read, resize, or close only terminals an
operator opened for its exact session; it cannot open terminals. Under `full` exec
policy (YOLO) its input is sent immediately, `guarded` and `workspace` require one-time
approval of that exact input, and `read-only` or `deny` blocks it.
