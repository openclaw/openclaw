---
summary: "How plugin APIs are deprecated, which ones are pending removal, and what to use instead"
title: "Plugin compatibility"
read_when:
  - You maintain an OpenClaw plugin
  - You see a plugin compatibility warning
  - You are planning a plugin SDK or manifest migration
---

OpenClaw keeps older plugin APIs working for a period before it removes them. This
page lists the APIs that are pending removal and what to use instead.

All plugin APIs are [experimental](/plugins/sdk-overview#api-stability). Pin and
test the OpenClaw host versions you support. The deprecation windows on this page
still apply.

<a id="observed-sdk-usage" />

## Find deprecated APIs in your plugin

OpenClaw records deprecated SDK subpaths when a plugin imports them and deprecated
members when the plugin calls them. The Control UI plugin list shows the retirement
date, when one is set, and a link to the
[migration guide](/plugins/sdk-migration/how-to-migrate). Plugin details list each
API and its replacement. `openclaw plugins inspect`, `openclaw status`, and
`openclaw doctor` also report compatibility notices. A notice does not stop the
plugin from running.

Imports and calls that have not run are not reported. After you update a plugin,
restart the Gateway to clear old notices.

<a id="plugin-inspector-package" />

To check a plugin directory without a Gateway, run the plugin inspector:

```sh
npm exec --yes @openclaw/plugin-inspector@0.1.0 -- ./my-plugin --json
```

## Deprecation policy

- OpenClaw does not remove a documented plugin API in the same release that adds
  its replacement.
- A deprecated API keeps working through its announced window, which is normally no
  more than three months.
- Removal ships in a later ordinary stable release. Beta releases do not count
  toward the window.

<a id="compatibility-registry" />

Each compatibility record has a stable code and one of these statuses:

| Status            | Meaning                                                                              |
| ----------------- | ------------------------------------------------------------------------------------ |
| `active`          | Supported. No migration is required.                                                 |
| `deprecated`      | Still works. Migrate before the `removeAfter` date or the announced removal release. |
| `removal-pending` | Still works. `removeAfter` is the earliest review date, not a removal date.          |
| `removed`         | No longer available.                                                                 |

Deprecated synchronous SQLite-backed Plugin SDK members are `removal-pending`. They
still work after their **December 31, 2026** review date, until a check of published
plugins confirms that they have migrated. Migrate now. See the
[async migration guide](/plugins/sdk-migration/sqlite-async). For all other dates,
see the [removal timeline](/plugins/sdk-migration/removal-timeline).

## Current compatibility areas

The [synchronous SQLite records](/plugins/sdk-migration/sqlite-async) and these
records are `removal-pending`:

| Compatibility code                            | What to do                                                                                                        | `removeAfter` |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------- |
| `plugin-sdk-channel-setup-input-fields`       | Declare your channel's setup fields in your plugin instead of reading them from `ChannelSetupInput`.              | 2026-10-01    |
| `plugin-sdk-broad-runtime-barrels`            | Import from focused SDK subpaths instead of the broad `*-runtime` modules.                                        | 2026-10-01    |
| `plugin-sdk-provider-owned-helper-shims`      | Use the provider-local auth, model, replay, OAuth, and stream helpers.                                            | 2026-10-01    |
| `message-presentation-legacy-bridges`         | Send `MessagePresentation` values instead of `interactive` replies.                                               | 2026-10-01    |
| `plugin-sdk-focused-compat-aliases`           | Use the replacement named in each `@deprecated` annotation.                                                       | 2026-10-01    |
| `agent-harness-terminal-result-aliases`       | Return `terminal` and `visibleReplies` from harnesses.                                                            | 2026-10-01    |
| `official-plugin-export-aliases`              | Stop importing the Discord and Slack interactive builders and Discord timeout helpers. Use `MessagePresentation`. | 2026-10-01    |
| `memory-host-compatibility-aliases`           | Use the standard memory cache and FTS tables, without `ensureMemoryIndexSchema` table overrides.                  | 2026-10-01    |
| `plugin-runtime-api-compat-aliases`           | Call the namespaced plugin API and focused runtime methods.                                                       | 2026-10-01    |
| `plugin-provider-manifest-compat-aliases`     | Declare kind and setup in the manifest, and register model catalogs.                                              | 2026-10-01    |
| `plugin-sdk-session-agent-resolution-aliases` | Use the [strict session-agent resolvers](/plugins/compatibility#session-agent-resolution-aliases).                | 2026-11-29    |
| `agent-list-runtime-projection`               | Read `agents.entries` instead of the runtime-only `agents.list`.                                                  | 2027-01-02    |
| `plugin-sdk-session-header-link`              | Render your own `session-header` accessory instead of `createSessionHeaderLink`.                                  | 2027-01-12    |
| `plugin-sdk-private-runtime-shipped-exports`  | Import the helper from a typed public SDK subpath, or keep a plugin-local copy.                                   | 2027-01-15    |

The deprecated `sourceVisibleReplies` harness field stays supported because July
2026 releases of `@openclaw/codex` still produce it. Use
[`deliveryDefaults.visibleReplies`](/plugins/sdk-agent-harness/sessions-and-results#harness-delivery-defaults)
in new plugins.

### Session-store bridge retirement

The whole-session-store and transcript-path bridge
(`deprecated-session-store-beta5-api`) was removed on September 30, 2026. Plugin
releases that still import it do not work, including `v2026.7.1-beta.5`. Upgrade
those plugins before you upgrade the host.

`@openclaw/codex@2026.9.7` and `@openclaw/feishu@2026.9.7` do not use the removed
imports. Their `2026.7.1-beta.5` packages do.

`openclaw/plugin-sdk/session-store-runtime` and `resolveStorePath(...)` stay
supported. The [session API migration guide](/plugins/sdk-migration/removed-surfaces#removed-session-and-transcript-file-apis)
lists the removed exports and their replacements.

### Synchronous plugin state

`plugin-state-sync-keyed-store` covers the synchronous keyed-store API and the V1
`update` and `deleteIf` callbacks. It is deprecated since September 11, 2026 and
still works after its December 31, 2026 review date while removal is pending.

Move to `openKeyedStoreV2`. Replace `update` and `deleteIf` with `observe` and
`compareAndApply`. See the
[state-store migration guide](/plugins/sdk-runtime/state-and-system#synchronous-keyed-store-migration).

### Session agent resolution aliases

New plugins should use `resolveSessionAgentIdsStrict` or
`resolveSessionAgentIdStrict` and supply an explicit agent, an agent-scoped
session key, a prepared fallback agent, or a persisted fixed-store owner.

The older `resolveSessionAgentIds` and `resolveSessionAgentId` exports fall back to
the system agent when no owner was supplied. They treat empty or whitespace-only
agent IDs as omitted; the strict resolvers reject them. They were deprecated on
August 29, 2026, and their review date was November 29, 2026. They stay available
until published plugins have migrated.

### Auth profile cooldown classifications

`AuthProfileStore.usageStats[*].cooldownReason` is a closed
`AuthProfileFailureReason` union. An HTTP 401 from the ChatGPT usage endpoint is
recorded as `auth` and an HTTP 403 as `auth_permanent`.

`cooldownClassification` is optional and for display only. Its values are
`wham_token_expired` and `wham_account_dead`. Keep a fallback for values added
later, and never use it as authorization.

### Channel prompt-context identifier aliases

New channel plugins should use `MsgContext.ChannelPromptContext`,
`MsgContext.ChannelStructuredContext`, `ChannelStructuredContextEntry`, and
`SupplementalContextFacts.channelStructuredContext`. The older
`UntrustedContext`, `UntrustedStructuredContext`,
`UntrustedStructuredContextEntry`, and supplemental `untrustedContext` names are
deprecated aliases (`sdk-untrusted-context-identifier-aliases`,
`removal-pending`, review date 2026-09-08). OpenClaw copies them into the
channel-named fields and removes the old keys from the runtime context, so read only
the new names.

Use `buildChannelMetadata` from the security runtime instead of the deprecated
`buildUntrustedChannelMetadata` alias.

<a id="whatsapp-inbound-callback-retirement" />

### WhatsApp inbound callbacks

Callbacks accept only `WebInboundCallbackMessage`: nested `event`, `payload`,
`quote`, `group`, and `platform` contexts plus the required `admission` envelope.
Flat callback fields and top-level admission aliases are not accepted.

`payload.channelStructuredContext` is extracted from inbound provider payloads.
Plugins should inspect `label`, `source`, and `type` before treating its
`payload` as authoritative.

## Related

<CardGroup cols={3}>
  <Card title="SDK migration" href="/plugins/sdk-migration" icon="arrow-right-arrow-left">
    Removed surfaces, their replacements, and the removal timeline.
  </Card>
  <Card title="Plugin manifest" href="/plugins/manifest" icon="file-code">
    The manifest fields a compatibility record can deprecate.
  </Card>
  <Card title="Manage plugins" href="/plugins/manage-plugins" icon="wrench">
    Installing, updating, and inspecting installed plugins.
  </Card>
</CardGroup>
