---
summary: "Which plugin SDK subpath to import from, and how to lay out a plugin's own barrels"
title: "Plugin SDK imports and module layout"
sidebarTitle: "Imports and module layout"
read_when:
  - You need to know which SDK subpath to import from
  - You are looking up a specific SDK export
  - You are deciding how to structure your plugin's internal imports
---

Part of the [Plugin SDK overview](/plugins/sdk-overview).

## Import convention

For features with native Control UI, use [Feature plugins](/plugins/feature-plugins):
`feature-contract` defines shared operations, `feature-plugin` registers their
backend implementations, and `control-ui` exposes browser contribution and
replacement contracts.

Always import from a specific subpath:

```typescript
import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
```

For channel entry and build helpers, prefer `openclaw/plugin-sdk/channel-core`. Use
`openclaw/plugin-sdk/core` for broader shared helpers such as
`buildChannelConfigSchema`.

For channel config, publish your JSON Schema through
`openclaw.plugin.json#channelConfigs`. `plugin-sdk/channel-config-schema` has shared
schema primitives and the generic builder. For example,
`buildChannelAccountSchemaParts` includes a shared `groupDmShape`; write your own
when your channel needs a different group identifier. Do not use
`plugin-sdk/bundled-channel-config-schema` in new plugins.

<Warning>
  Do not import provider- or channel-branded subpaths (for example
  `openclaw/plugin-sdk/slack`, `.../signal`, `.../whatsapp`). Those that still exist
  are for bundled plugins only. Use generic SDK subpaths and injected runtime
  helpers.

`openclaw/plugin-sdk/discord` and `openclaw/plugin-sdk/telegram-account` are
removed. See the
[migration mappings](/plugins/sdk-migration/import-paths#removed-command-and-channel-facades).
</Warning>

For provider discovery that only needs credential values, use
`openclaw/plugin-sdk/secret-input` (`readProviderEnvValue`,
`resolveNonEnvSecretRefApiKeyMarker`, and SecretRef normalization). To read
plugin-owned web-search config, use `provider-web-search-config-contract`. Import
full auth and search runtimes only where you execute requests.

## Subpath reference

See [Plugin SDK subpaths](/plugins/sdk-subpaths) for the full catalog, grouped by
area. For serving the Control UI remotely, see
[Remote Control UI ingress](/plugins/sdk-gateway-ingress).

## Internal module convention

Within your plugin, use local barrel files for internal imports:

```text
my-plugin/
  api.ts            # Public exports for external consumers
  runtime-api.ts    # Internal-only runtime exports
  index.ts          # Plugin entry point
  setup-entry.ts    # Lightweight setup-only entry (optional)
```

<Warning>
  Never import your own plugin through `openclaw/plugin-sdk/<your-plugin>`
  from production code. Route internal imports through `./api.ts` or
  `./runtime-api.ts`. The SDK path is the external contract only.
</Warning>

Load packaged bundled plugins through OpenClaw's plugin facade loaders. Direct
imports from `dist/extensions/...` skip the manifest and runtime checks.

A provider-specific helper that does not belong in a generic SDK subpath can live
in your plugin's own `api.ts` or `contract-api.ts`. For example,
`@openclaw/openai-provider` and `@openclaw/openrouter-provider` export their
provider builders from `api.ts`.

<Warning>
  Do not import `openclaw/plugin-sdk/<other-plugin>` either. Move a truly shared
  helper to a neutral SDK subpath such as `openclaw/plugin-sdk/speech` or
  `.../provider-model-shared`.
</Warning>
