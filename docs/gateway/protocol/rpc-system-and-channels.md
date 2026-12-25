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

RPC methods for Gateway status, models, usage, memory, channels, plugins, sending messages, logs, and the operator terminal.

## System and identity

| Method                                             | Use                                                                                                                                                   |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `health`                                           | Gateway health.                                                                                                                                       |
| `status`                                           | The same summary as `/status`. Sensitive fields need `operator.admin`.                                                                                |
| `diagnostics.stability` (`operator.read`)          | Recent event counts, sizes, memory, and queue state. Contains session ids but no message text or secrets.                                             |
| `gateway.identity.get`                             | The Gateway's device identity.                                                                                                                        |
| `system-presence`                                  | Connected operators and nodes. See [Presence](/gateway/protocol/presence).                                                                            |
| `system-event`                                     | Add a system event.                                                                                                                                   |
| `last-heartbeat`                                   | The latest heartbeat.                                                                                                                                 |
| `set-heartbeats`                                   | Turn the default proactive jobs on or off. Other automations are not affected.                                                                        |
| `gateway.restart.request`                          | Restart the Gateway. `gateway.restart.preflight` is deprecated.                                                                                       |
| `gateway.suspend.prepare`                          | Pause new work, for example before the host sleeps. Returns `busy` while work is running. `drain: true` waits only for writes, not for running turns. |
| `gateway.suspend.status`, `gateway.suspend.resume` | Check the suspension, and end it. New work stays blocked until you call `resume`.                                                                     |

## Models and usage

| Method                      | Use                                                                                                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `models.list`               | List models. See [`models.list` views](/gateway/protocol/operator-methods#models-list-views). `family` names the developer, such as `anthropic`, when known. |
| `usage.status`              | Provider usage and remaining quota. If you advertise `usage-refreshing`, you can get `refreshing: true` first; ask again later.                              |
| `usage.cost`                | Total cost for a date range.                                                                                                                                 |
| `sessions.usage`            | Usage for each session.                                                                                                                                      |
| `sessions.usage.timeseries` | Usage of one session over time.                                                                                                                              |
| `sessions.usage.logs`       | Usage log of one session. `limit` defaults to 200, at most 1000.                                                                                             |
| `doctor.memory.status`      | Memory provider health. Accepts `agentId`. `probe: true` or `deep: true` contacts a legacy embedding provider.                                               |

- `usage.cost` and `sessions.usage` accept `agentId`, or `agentScope: "all"` for all configured agents.
- For calendar days in a time zone, send `mode: "specific"` and an IANA `timeZone`. Older clients can use `utcOffset`.
- `sessions.usage` stops after 15 seconds. With `projection: "overview"`, it then returns partial results marked `time-budget`. Unfinished rows are marked `computing`.
- Detail reports cover at most 20,000 sessions. Choose a shorter date range if you exceed that.
- For one session, send `key`, and also `agentId` for keys such as `global`.

## Memory

These methods require operator read access:

| Method          | Use                                                                                                                                                |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memory.search` | Search memory. Send `version: 2`. Without it, the request works only with legacy providers; other providers return an error that names the plugin. |
| `memory.get`    | Read one reference from a search result.                                                                                                           |
| `memory.status` | Provider health.                                                                                                                                   |

## Channels and login helpers

| Method                              | Use                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `channels.status`                   | Status of all channels.                                                                                                                                                                                                                                                                                                                |
| `channels.start` (`operator.admin`) | Start `{ channel, accountId? }` without signing in again. Returns `{ channel, accountId, started, outcome }`. `outcome.status` is `handed-off`, `retry`, or `skipped`; the last two have a `reason`. Without `accountId`, it uses the default account. See [Per-account recovery](/cli/channels#per-account-recovery-non-destructive). |
| `channels.stop` (`operator.admin`)  | Stop an account and keep its credentials. Same parameters. Returns `{ channel, accountId, stopped }`.                                                                                                                                                                                                                                  |
| `channels.logout`                   | Sign out, where the channel supports it.                                                                                                                                                                                                                                                                                               |
| `web.login.start`                   | Start a QR or web sign-in: `{ channel, accountId, force, timeoutMs, verbose }`, all optional. `accountId` is required when the channel has several accounts.                                                                                                                                                                           |
| `web.login.wait`                    | Wait for the sign-in and start the channel: `{ channel, accountId, sessionKey, timeoutMs, currentQrDataUrl }`. Send the same `channel` and `accountId`, and the `sessionKey` from `web.login.start`.                                                                                                                                   |
| `push.test`                         | Send a test push to an iOS node.                                                                                                                                                                                                                                                                                                       |
| `voicewake.get`, `voicewake.set`    | Read or change the wake words.                                                                                                                                                                                                                                                                                                         |

`started` in `channels.start` means the channel is running, not that it is connected. If the
channel configuration changes during a sign-in, start again.

After `channels remove --delete` saves, it sends `channels.stop` with `removalConfigPath`, the config
file it changed. That stops nothing. If an earlier call stopped the account, it ties that stop to the
deletion. After setup saves the account again, `channels.start` with `removalConfigPath` lifts only
such a stop: once the saved config is live, the usual automatic start rules apply. A Gateway that
uses another config file rejects both. The result is `{ channel, accountId }`.

### Channel DM pairing

These methods manage channel DM access requests. They are separate from
[device bootstrap](/gateway/protocol/rpc-devices-nodes-and-approvals#device-pairing-and-device-tokens).

| Method                     | Request                                                                         | Result                                                                                                                                      |
| -------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `channels.pairing.list`    | optional `channel`, `accountId`                                                 | `accounts`, `requests`, `commandOwnerConfigured`, `limits`. Rows contain a `requestId` and sender/account metadata, never the pairing code. |
| `channels.pairing.approve` | `channel`, `accountId`, `requestId`; optional `notify`, `bootstrapCommandOwner` | `requestId`, `senderId`, `notification`, `commandOwnerBootstrap`                                                                            |
| `channels.pairing.dismiss` | `channel`, `accountId`, `requestId`                                             | `requestId`, `senderId`                                                                                                                     |

The local CLI uses this form (`operator.admin`, with the matching
[owner capability](/gateway/protocol/versioning#local-state-owner-routing)):

| Method                     | Request                                                             | Result                                                                                              |
| -------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `channels.pairing.list`    | `format: "cli"`, `channel`, `expectedOwnerId`; optional `accountId` | Raw request array containing `id`, `code`, `createdAt`, `lastSeenAt`, and optional `meta`.          |
| `channels.pairing.approve` | `channel`, `code`, `expectedOwnerId`; optional `accountId`          | `{ id, entry }`, where `entry` is the raw approved request, or `null` when no pending code matches. |

Send `code` or `requestId`, not both. Without `accountId`, the CLI form covers all accounts.

## Plugin management

Methods that read require `operator.read`. Methods that change plugins require
`operator.admin`.

| Method                   | Parameters                                                                                   | Use                                                                                                                                                                                                          |
| ------------------------ | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `plugins.list`           | `projection?`, `runtimeVersion?`                                                             | Installed plugins and official picks, with state, `catalogId`, `generation`, and whether changes are allowed.                                                                                                |
| `plugins.recipes`        | `{ kind }`                                                                                   | [Recipes](/plugins/manifest#recipes) of one kind. Check the version and `spec` before you use one.                                                                                                           |
| `plugins.inspect`        | `{ pluginId }`, `{ source: "clawhub", packageName, version? }`, or `{ catalogId, version? }` | Capabilities of a plugin. Only installed and staged plugins return a `reviewToken`. If `declaredSurfaceStatus` is `partial` or `unavailable`, an empty group does not mean the plugin lacks that capability. |
| `plugins.search`         | `query`, `limit?` (1–100)                                                                    | Search installable ClawHub plugins.                                                                                                                                                                          |
| `plugins.catalog.browse` | See [ClawHub catalog discovery](#clawhub-catalog-discovery)                                  | Browse ClawHub with local install state.                                                                                                                                                                     |
| `plugins.catalog.get`    | `{ id, version? }`                                                                           | Details of one listing. Check `detail.selectedRelease`, `detail.metadata`, and `remoteError`.                                                                                                                |
| `plugins.install`        | See below                                                                                    | Install or update a plugin.                                                                                                                                                                                  |
| `plugins.setEnabled`     | `{ pluginId, enabled, acknowledgeCapabilities? }`                                            | Turn a plugin on or off.                                                                                                                                                                                     |
| `plugins.reload`         | `{ plugins: [{ pluginId, installHash?, sourceDigests? }], acknowledgeCapabilities? }`        | Reload 1–64 plugins.                                                                                                                                                                                         |
| `plugins.refresh`        | `{}`                                                                                         | Read plugin metadata again and apply it.                                                                                                                                                                     |
| `plugins.uninstall`      | `{ pluginId, keepFiles? }`                                                                   | Remove an installed plugin with its config and files. Bundled plugins can only be turned off.                                                                                                                |

With the `skill-plugin-catalog-names` capability, `plugins.list` and `skills.status` accept
`projection: "names"` and return only names.

With `plugin-runtime-version`, send `runtimeVersion: true` to `plugins.list` for each loaded
plugin's `runtime.version`. It can differ from the installed version after a failed reload.
Omit `runtimeVersion` on older Gateways.

When the Control UI searches the catalog, ClawHub records the search text and result counts,
without identities. Set `CLAWHUB_DISABLE_TELEMETRY` on the Gateway to turn this and install
labels off.

### Install sources

`plugins.install` takes a `source` and its fields:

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

- Every source accepts `mode` (`"install"` by default, or `"update"`), `acknowledgeInstallPolicyWarning`, and `acknowledgeCapabilities: { reviewToken }`.
- Local paths, archives, marketplaces, and local Git sources need a local connection. Paths are on the Gateway host.
- To let the agent continue in a chat after the install, send that chat's `sessionKey` and optional `agentId`.
- If your install policy warns, the error `details` contain `installPolicyCode: "install_policy_warning_acknowledgement_required"`, the reason, and any findings. Review them, then retry with `acknowledgeInstallPolicyWarning: true`. You cannot override a policy `block`.

### Catalog detail and client confirmation

`detail.downloadability` has one of these shapes:

| Status                                         | Meaning                                                            |
| ---------------------------------------------- | ------------------------------------------------------------------ |
| `{ "status": "downloadable" }`                 | The release can be downloaded.                                     |
| `{ "status": "unavailable", "reason": "..." }` | The release is missing or may not be downloaded.                   |
| `{ "status": "unknown", "reason": "..." }`     | Not known. ClawHub releases always report this; you can still try. |

To install from your own client, ask the user to confirm. Then call `plugins.install` with
`source: "clawhub"`, the exact `packageName` you received, and `selectedRelease.version` when
present. If the Gateway asks for capability consent or a policy acknowledgment, show it and
retry.

### Mutation results and recovery

A successful change returns `restartRequired` and a `runtime` receipt with `operationId`,
`generation`, `pluginIds`, and optional `sourceDigests`. The Gateway then sends `plugins.changed`
with `{ generation }`.

Most changes apply without a restart. If `restartRequired` is `true`, for example after you reload
a bundled plugin, restart the Gateway to load the new code.

| Error                                                     | Action                                                                                                                                        |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Retryable `UNAVAILABLE` with `retryAfterMs`               | Another change is in progress. Nothing changed yet; retry.                                                                                    |
| `details.persistence: { operation: "install", pluginId }` | The plugin was saved but did not load. Fix the problem and call `plugins.reload`. Do not install it again.                                    |
| `details.runtime.committed: true`                         | The change took effect but a later step failed. Refresh your view. `details.runtimeAttempt` describes the failure.                            |
| Capability consent required                               | Show the declared capabilities, then retry with `acknowledgeCapabilities: { reviewToken }`. See [Plugin management](/plugins/manage-plugins). |

`plugins.refresh` also works when the configuration is read-only or managed by Nix.

`plugins.reload` can check that the plugin is the one you expect. `installHash` is the SHA-256
of its saved install record; read it again if consent changed the record. `sourceDigests` maps
plugin IDs to SHA-256 digests of their source. Gateways on Bun do not support `sourceDigests`.

## ClawHub catalog discovery

`catalog.browse` and `catalog.searchKeywords` require `operator.read` and install nothing.
Check `hello-ok.features.methods` before you use them.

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

- Continue while `nextCursor` exists, even if a page is empty. Search has no further pages.
- `remoteError` means ClawHub could not be reached. Retry with the returned cursor.
- `UNAVAILABLE` means the local install state could not be read.
- In `plugins.catalog.browse`, a category can include `previewCursor`. Send it with the same `category` and `intent: "all"` to continue that shelf.
- To look up a plugin for an old connection card, send `{ archivedApp: { pluginId, slug } }` to `plugins.catalog.browse`. `items` is empty, and `archivedApp.installed` is set when known.

Each item has `kind`, `registry`, `id`, `catalog` metadata, and `local` facts. Treat
`(kind, registry, id)` as its identity.

- **Plugins:** `ch_...` IDs work with `plugins.catalog.get`, and `catalog.packageName` is the install name.
- **Skills:** the ID equals `installRef` (`@publisher/slug` or a source-qualified external reference). Pass it unchanged as `slug` to skill lifecycle RPCs. `installOnly` entries have no detail card. Local facts include `agentId`, `installed`, `enabled`, `eligible`, and, when installed, `skillKey`.

### Bulk keyword discovery

`catalog.searchKeywords` searches several terms at once and returns only official listings:

| Field      | Rules                                              |
| ---------- | -------------------------------------------------- |
| `keywords` | Required. 1–100 strings of at most 200 characters. |
| `kinds`    | `plugin`, `skill`, or both (default).              |
| `agentId`  | The skill workspace.                               |
| `pageSize` | 1–100, default 20.                                 |
| `cursor`   | From the previous page.                            |

The response contains `keywords`, `items`, `searchLimit: 100`, `errors` (each with `kind`,
`query`, and `message`), and optional `nextCursor`. Each term returns at most 100 candidates of
each kind. Retry to recover failed terms, and use a longer timeout for many keywords.

<a id="upstream-contracts-and-gaps" />

A listing is official only if ClawHub marks the listing itself as official. A verified
publisher or a featured listing is not enough. Skills from external sources are never official.

## Messaging and logs

| Method      | Use                                                                             |
| ----------- | ------------------------------------------------------------------------------- |
| `send`      | Send a message to a channel, account, or thread without running an agent.       |
| `logs.tail` | Read the end of the Gateway log, with a cursor, a line limit, and a byte limit. |

If a plugin cancels a `send`, it fails with `INVALID_REQUEST` and
`details: { deliveryStatus: "suppressed", suppressionReason: "cancelled_by_message_sending_hook" }`.
Nothing was sent, and a retry gives the same result.

For chat messages, see [Session control](/gateway/protocol/rpc-session-control).

## Operator terminal

All terminal methods require `operator.admin`. `gateway.terminal.enabled` is on by default; set
it to `false` to refuse them. Fully sandboxed agents cannot have terminals.

| Method                              | Use                                                                                                                                                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `terminal.open`                     | Open a shell on the host for `agentId` or the default agent. With `sessionKey`, the terminal belongs to that agent session, and you view it.                                                           |
| `terminal.input`, `terminal.resize` | Type in or resize a terminal that you own or view.                                                                                                                                                     |
| `terminal.close`                    | End your own terminal, or stop viewing an agent's terminal.                                                                                                                                            |
| `terminal.upload`                   | Save one base64 file of up to 16 MiB on the terminal's host for 24 hours. Returns its path.                                                                                                            |
| `terminal.list`                     | List terminals you can attach to.                                                                                                                                                                      |
| `terminal.attach`                   | Show a terminal with its recent output. This takes over a terminal that another connection owns; that connection gets `terminal.exit` with reason `detached`. An agent's terminal gets another viewer. |

`terminal.data` and `terminal.exit` events go to the owner and the viewers. After a disconnect,
you can attach again for `gateway.terminal.detachedSessionTimeoutSeconds` (default 300; `0`
closes the terminal at once). An agent's terminal stays open.

Agents cannot open terminals. An agent can use only terminals opened for its own session. With
the `full` exec policy, its input is sent at once. With `guarded` and `workspace`, you must
approve each input. `read-only` and `deny` block it.
