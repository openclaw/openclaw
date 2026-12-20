---
summary: "Setup wizards, setup-entry.ts, config schemas, and package.json metadata"
title: "Plugin setup and config"
sidebarTitle: "Setup and config"
read_when:
  - You are adding a setup wizard to a plugin
  - You need to understand setup-entry.ts vs index.ts
  - You are defining plugin config schemas or package.json openclaw metadata
---

Reference for plugin packaging (`package.json` metadata), manifests (`openclaw.plugin.json`), setup entries, and config schemas.

<Tip>
**Looking for a walkthrough?** The how-to guides cover packaging in context: [Channel plugins](/plugins/sdk-channel-plugins#step-1-package-and-manifest) and [Provider plugins](/plugins/sdk-provider-plugins#step-1-package-and-manifest).
</Tip>

## Package metadata

Your `package.json` needs an `openclaw` field that tells the plugin system what your plugin provides:

<Tabs>
  <Tab title="Channel plugin">
    ```json
    {
      "name": "@myorg/openclaw-my-channel",
      "version": "1.0.0",
      "type": "module",
      "openclaw": {
        "extensions": ["./index.ts"],
        "setupEntry": "./setup-entry.ts",
        "channel": {
          "id": "my-channel",
          "label": "My Channel",
          "blurb": "Short description of the channel."
        }
      }
    }
    ```
  </Tab>
  <Tab title="Provider plugin / ClawHub baseline">
    ```json openclaw-clawhub-package.json
    {
      "name": "@myorg/openclaw-my-plugin",
      "version": "1.0.0",
      "type": "module",
      "dependencies": {
        "typebox": "1.4.3"
      },
      "peerDependencies": {
        "openclaw": ">=2026.3.24-beta.2"
      },
      "openclaw": {
        "extensions": ["./index.ts"],
        "compat": {
          "pluginApi": ">=2026.3.24-beta.2",
          "minGatewayVersion": "2026.3.24-beta.2"
        },
        "build": {
          "openclawVersion": "2026.3.24-beta.2",
          "pluginSdkVersion": "2026.3.24-beta.2"
        }
      }
    }
    ```
  </Tab>
</Tabs>

<Note>
Publishing externally on ClawHub requires `compat` and `build`. Shared publish snippets live in `docs/snippets/plugin-publish/`.
</Note>

### `openclaw` fields

| Field               | Type       | Meaning                                                                                                                          |
| ------------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `extensions`        | `string[]` | Entry point files, relative to the package root.                                                                                 |
| `runtimeExtensions` | `string[]` | Built JavaScript peers for `extensions`, preferred for installed npm packages. See [SDK entry points](/plugins/sdk-entrypoints). |
| `setupEntry`        | `string`   | Optional lightweight [setup entry](#setup-entry).                                                                                |
| `runtimeSetupEntry` | `string`   | Built JavaScript peer for `setupEntry`. Requires `setupEntry`.                                                                   |
| `plugin`            | `object`   | `{ id, label }` fallback identity when there is no channel or provider metadata.                                                 |
| `channel`           | `object`   | [Channel catalog metadata](/plugins/sdk-setup#openclaw-channel).                                                                                   |
| `install`           | `object`   | [Install hints](/plugins/sdk-setup#openclaw-install).                                                                                              |
| `startup`           | `object`   | Startup behavior flags.                                                                                                          |
| `compat`            | `object`   | Supported `pluginApi` version range. Required for external ClawHub publishes.                                                    |

Provider ids (`providers: string[]`) belong in `openclaw.plugin.json`, not here. See [Plugin manifest](/plugins/manifest).

### `openclaw.channel`

Package metadata for channel discovery and setup surfaces before runtime loads.

| Field                                  | Type       | What it means                                                                                         |
| -------------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------- |
| `id`                                   | `string`   | Primary channel id.                                                                                   |
| `label`                                | `string`   | Primary channel label.                                                                                |
| `selectionLabel`                       | `string`   | Picker/setup label when it should differ from `label`.                                                |
| `detailLabel`                          | `string`   | Secondary detail label for channel catalogs and status surfaces.                                      |
| `docsPath`                             | `string`   | Docs path for setup and selection links.                                                              |
| `docsLabel`                            | `string`   | Docs link label when it should differ from the channel id.                                            |
| `blurb`                                | `string`   | Short onboarding/catalog description.                                                                 |
| `order`                                | `number`   | Sort order in channel catalogs.                                                                       |
| `aliases`                              | `string[]` | Extra lookup aliases for channel selection.                                                           |
| `preferOver`                           | `string[]` | Lower-priority plugin/channel ids this channel should outrank.                                        |
| `systemImage`                          | `string`   | Optional icon/system-image name for channel UI catalogs.                                              |
| `selectionDocsPrefix`                  | `string`   | Prefix before docs links; omit for default or use `""` to suppress it.                                |
| `selectionDocsOmitLabel`               | `boolean`  | Show the docs path directly instead of a labeled docs link.                                           |
| `selectionExtras`                      | `string[]` | Extra short strings appended in selection copy.                                                       |
| `markdownCapable`                      | `boolean`  | Marks the channel as markdown-capable for outbound formatting.                                        |
| `exposure`                             | `object`   | Booleans: `configured` (status listings), `setup` (setup pickers), `docs` (docs/navigation surfaces). |
| `quickstartAllowFrom`                  | `boolean`  | Opt into the standard quickstart `allowFrom` setup flow.                                              |
| `forceAccountBinding`                  | `boolean`  | Require explicit account binding even when only one account exists.                                   |
| `preferSessionLookupForAnnounceTarget` | `boolean`  | Prefer session lookup when resolving announce targets.                                                |
| `setup`                                | `object`   | Serializable [setup fields](#channel-owned-setup-fields) for CLI option discovery.                    |

```json
{
  "openclaw": {
    "channel": {
      "id": "my-channel",
      "label": "My Channel",
      "selectionLabel": "My Channel (self-hosted)",
      "docsPath": "/channels/my-channel",
      "blurb": "Webhook-based self-hosted chat integration.",
      "order": 80,
      "aliases": ["mc"],
      "preferOver": ["my-channel-legacy"],
      "selectionDocsPrefix": "Guide:",
      "markdownCapable": true,
      "exposure": { "configured": true, "setup": true, "docs": true },
      "quickstartAllowFrom": true
    }
  }
}
```

### Channel-owned setup fields

Define setup fields once in runtime code with `defineChannelSetupContract(...)` and publish the matching projection under `openclaw.channel.setup.fields`. The metadata lets `openclaw channels add <channel-id> --help` and `openclaw channels add --channel <channel-id> --help` list the channel's options without loading the plugin.

```ts
import { defineChannelSetupContract } from "openclaw/plugin-sdk/channel-setup";

export const setupContract = defineChannelSetupContract({
  fields: {
    endpoint: {
      kind: "string",
      cli: { flags: "--endpoint <url>", description: "Service endpoint" },
    },
    transport: {
      kind: "choice",
      choices: ["native", "container"],
      cli: { flags: "--transport <kind>", description: "Transport owner" },
    },
  },
  adapter: {
    applyAccountConfig: ({ cfg, input }) => ({
      ...cfg,
      channels: { ...cfg.channels, example: input },
    }),
  },
});
```

```json
{
  "openclaw": {
    "channel": {
      "id": "example",
      "setup": {
        "fields": [
          {
            "key": "endpoint",
            "kind": "string",
            "cli": { "flags": "--endpoint <url>", "description": "Service endpoint" }
          },
          {
            "key": "transport",
            "kind": "choice",
            "choices": ["native", "container"],
            "cli": { "flags": "--transport <kind>", "description": "Transport owner" }
          }
        ]
      }
    }
  }
}
```

- Field kinds are `string`, `boolean`, `integer`, `string-list`, and `choice`. Use `sensitive: true` for credentials.
- Each key must equal the camelCased name of its long CLI flag, such as `apiToken` for `--api-token`. Boolean fields may add `cli.negatedFlags` for a `--no-*` form.
- `channel`, `account`, and the account display `name` stay in the shared control envelope.
- For a boolean `useEnv` field, set `envVars` to the environment variable names the runtime requires. Non-interactive setup then rejects `--use-env` before writing config when any is empty. Set `envVarMode: "any"` when one is enough.
- The `setup`/`ChannelSetupInput` adapter stays available for existing external plugins. New plugins should expose `setupContract`, which OpenClaw prefers when both are present.

Use `afterAccountConfigWritten` (or a wizard's `afterConfigWritten`) for connection checks and other work that requires saved configuration. The callbacks run after the write succeeds, with a `cfg` reread from the committed file and `${VAR}` references resolved. Failures are post-setup warnings and do not undo the saved configuration.

### `openclaw.install`

This is package metadata, not manifest metadata.

| Field                        | Type                                | What it means                                                                                                                                                                                          |
| ---------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `clawhubSpec`                | `string`                            | Primary ClawHub spec for install, update, and onboarding; preferred when present.                                                                                                                      |
| `npmSpec`                    | `string`                            | npm spec for fallback flows. Choices from npm require trusted catalog metadata with a registry `npmSpec`.                                                                                              |
| `localPath`                  | `string`                            | Local development or bundled install path.                                                                                                                                                             |
| `defaultChoice`              | `"clawhub"` \| `"npm"` \| `"local"` | Preferred source when several are available.                                                                                                                                                           |
| `minHostVersion`             | `string`                            | Minimum OpenClaw version, `>=x.y.z` or `>=x.y.z-prerelease`. Older hosts skip external plugins; invalid strings are rejected.                                                                          |
| `expectedIntegrity`          | `string`                            | Expected npm dist integrity, usually `sha512-...`, enforced on install and update. Pair it with an exact version in `npmSpec`.                                                                         |
| `allowInvalidConfigRecovery` | `boolean`                           | Bundled plugins only. Lets reinstall repair a missing bundled plugin path or a stale `channels.<id>` entry for the same plugin. Other broken config still stops and points to `openclaw doctor --fix`. |
| `requiredPlatformPackages`   | `string[]`                          | Platform-specific npm aliases verified during npm install.                                                                                                                                             |

Pinned npm install:

```json
{
  "openclaw": {
    "install": {
      "npmSpec": "@wecom/wecom-openclaw-plugin@1.2.3",
      "expectedIntegrity": "sha512-REPLACE_WITH_NPM_DIST_INTEGRITY",
      "defaultChoice": "npm"
    }
  }
}
```

Interactive onboarding uses these hints to offer ClawHub, npm, or local install for plugins that expose provider auth choices or channel metadata before runtime loads. Keep "what to show" in `openclaw.plugin.json` and "how to install it" in `package.json`.

### Setup-time gateway methods

Keep gateway RPC methods on a plugin-specific prefix. Reserved core admin namespaces (`config.*`, `exec.approvals.*`, `wizard.*`, `update.*`) stay core-owned and always normalize to `operator.admin`.

## Plugin manifest

Every native plugin must ship an `openclaw.plugin.json` in the package root, so OpenClaw can validate config without executing plugin code. Even plugins with no config must ship a schema; an empty one is valid. Add `channels` for channel plugins and `providers` for provider plugins.

```json
{
  "id": "my-channel",
  "name": "My Channel",
  "description": "Adds My Channel to OpenClaw",
  "channels": ["my-channel"],
  "configSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "webhookSecret": {
        "type": "string",
        "description": "Webhook verification secret"
      }
    }
  }
}
```

See [Plugin manifest](/plugins/manifest) for the full schema reference.

## Setup entry

`setup-entry.ts` is a lightweight alternative to `index.ts`. OpenClaw loads it for onboarding, config repair, and channels that are disabled or enabled but unconfigured:

```typescript
// setup-entry.ts
import { defineSetupPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { myChannelPlugin } from "./src/channel.js";

export default defineSetupPluginEntry(myChannelPlugin);
```

Register only the channel plugin object and, when needed, setup-time runtime surfaces through `registerSetupRuntime`. Leave out CLI registrations, background services, heavy imports (crypto, SDKs), and gateway methods only needed after startup.

Bundled workspace channels with setup-safe exports in sidecar modules can use `defineBundledChannelSetupEntry(...)` from `openclaw/plugin-sdk/channel-entry-contract`, which also supports an optional `runtime` export.

### Narrow setup helper imports

In setup-only paths, prefer the narrow subpaths over the broader `plugin-sdk/setup`:

| Import path                | Use it for                                   | Key exports                                                                                                                                                                                                                                                                                                           |
| -------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugin-sdk/setup-runtime` | Runtime helpers available in `setupEntry`    | `createSetupTranslator`, `createPatchedAccountSetupAdapter`, `createEnvPatchedAccountSetupAdapter`, `createSetupInputPresenceValidator`, `noteChannelLookupFailure`, `noteChannelLookupSummary`, `promptResolvedAllowFrom`, `splitSetupEntries`, `createAllowlistSetupWizardProxy`, `createDelegatedSetupWizardProxy` |
| `plugin-sdk/setup-tools`   | Setup/install CLI, archive, and docs helpers | `formatCliCommand`, `detectBinary`, `extractArchive`, `resolveBrewExecutable`, `formatDocsLink`, `CONFIG_DIR`                                                                                                                                                                                                         |
| `plugin-sdk/setup`         | The full toolbox                             | Includes config-patch helpers such as `moveSingleAccountChannelSectionToDefaultAccount(...)`                                                                                                                                                                                                                          |

`createSetupTranslator(...)` handles fixed wizard copy. It uses the first nonblank value from `OPENCLAW_LOCALE`, `LC_ALL`, `LC_MESSAGES`, and `LANG`, then falls back to English. Set `OPENCLAW_LOCALE=en` to force English. Keep plugin-specific setup text in plugin-owned code.

### Channel-owned setup input fields

`ChannelSetupInput` is a shared envelope. Its permanently typed fields are
`name`, `token`, `tokenFile`, `useEnv`, `allowFrom`, and `defaultTo`. Declare and
narrow your own setup fields, or validate them with a plugin-owned schema at the
adapter boundary:

```typescript
import type { ChannelSetupAdapter, ChannelSetupInput } from "openclaw/plugin-sdk/channel-setup";

type AcmeSetupInput = ChannelSetupInput & {
  workspaceId?: string;
  webhookUrl?: string;
};

export const acmeSetupAdapter: ChannelSetupAdapter = {
  applyAccountConfig: ({ cfg, input }) => {
    const setupInput = input as AcmeSetupInput;
    return {
      ...cfg,
      channels: {
        ...cfg.channels,
        acme: {
          token: setupInput.token,
          workspaceId: setupInput.workspaceId,
          webhookUrl: setupInput.webhookUrl,
        },
      },
    };
  },
};
```

Other channel-specific fields still typed on `ChannelSetupInput` are deprecated.
Each is deleted as soon as no published plugin reads it, with no version
boundary. New and bundled plugins must not rely on them.

### Channel-owned single-account promotion

When a channel upgrades from a single-account top-level config to `channels.<id>.accounts.*`, OpenClaw moves account-scoped values into `accounts.default`. If exactly one named account already exists, or `defaultAccount` points at an existing custom key, the Matrix plugin promotes into that account instead.

Extend or narrow the promotion through the setup adapter:

| Setting                                    | Effect                                                                                                                          |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `configPromotion: "preserve-root"`         | Keep all root values in place, including common name, policy, and delivery fields.                                              |
| `singleAccountKeysToMove`                  | Extra top-level keys to move. Declare it, even as an empty array, to opt out of legacy key promotion; common fields still move. |
| `namedAccountPromotionKeys`                | When named accounts already exist, move only these keys.                                                                        |
| `resolveSingleAccountPromotionTarget(...)` | Choose which existing account receives promoted values.                                                                         |

Adapters that omit `singleAccountKeysToMove` keep a legacy promotion tier for already-published plugins. Each legacy key is deleted as soon as its published readers migrate, with no version boundary.

Declare `openclaw.setupFeatures.configPromotion` in `package.json` so Doctor can honor the choice for bundled, installed, and disabled plugins:

- `true` loads the declarations from the lightweight setup entry. The setup-only surface and the full channel plugin must expose the same declarations.
- `"preserve-root"` declares a plugin-owned root layout without executing the plugin. Also put the runtime declaration on the adapter passed to `defineChannelSetupContract`. It does not change helpers that explicitly migrate a base name; use a selected-account writer when the root remains an implicit identity.

Omitting it or using `false` does not opt out of promotion. When calling `moveSingleAccountChannelSectionToDefaultAccount(...)` with an already resolved plugin, pass its setup adapter as `setupSurface`.

## Config schema

Plugin config is validated against the JSON Schema in your manifest. Users configure it under `plugins.entries`, and your plugin receives it as `api.pluginConfig` during registration. Channel-specific config goes under `channels.<id>` instead:

```json5
{
  plugins: {
    entries: {
      "my-plugin": {
        config: {
          webhookSecret: "abc123",
        },
      },
    },
  },
  channels: {
    "my-channel": {
      token: "bot-token",
      allowFrom: ["user1", "user2"],
    },
  },
}
```

### Building channel config schemas

`buildChannelConfigSchema` converts a Zod schema into the `ChannelConfigSchema` wrapper:

```typescript
import { buildChannelConfigSchema } from "openclaw/plugin-sdk/channel-config-schema";
import { z } from "zod";

const accountSchema = z.object({
  token: z.string().optional(),
  allowFrom: z.array(z.string()).optional(),
  accounts: z.object({}).catchall(z.any()).optional(),
  defaultAccount: z.string().optional(),
});

const configSchema = buildChannelConfigSchema(accountSchema);
```

If you author the contract as JSON Schema or TypeBox, pass it to `buildJsonChannelConfigSchema` from the same subpath, for example `buildJsonChannelConfigSchema(Type.Object({ token: Type.Optional(Type.String()) }))`.

Third-party plugins must also mirror the generated JSON Schema into `openclaw.plugin.json#channelConfigs`, so config, setup, and UI surfaces can inspect `channels.<id>` without loading runtime code.

## Setup wizards

Channel plugins can provide interactive setup wizards for `openclaw onboard` through a `ChannelSetupWizard` object on the `ChannelPlugin`:

```typescript
import type { ChannelSetupWizard } from "openclaw/plugin-sdk/channel-setup";

const setupWizard: ChannelSetupWizard = {
  channel: "my-channel",
  status: {
    configuredLabel: "Connected",
    unconfiguredLabel: "Not configured",
    resolveConfigured: ({ cfg }) => Boolean((cfg.channels as any)?.["my-channel"]?.token),
  },
  credentials: [
    {
      inputKey: "token",
      providerHint: "my-channel",
      credentialLabel: "Bot token",
      preferredEnvVar: "MY_CHANNEL_BOT_TOKEN",
      envPrompt: "Use MY_CHANNEL_BOT_TOKEN from environment?",
      keepPrompt: "Keep current token?",
      inputPrompt: "Enter your bot token:",
      inspect: ({ cfg, accountId }) => {
        const token = (cfg.channels as any)?.["my-channel"]?.token;
        return {
          accountConfigured: Boolean(token),
          hasConfiguredValue: Boolean(token),
        };
      },
    },
  ],
};
```

`ChannelSetupWizard` also supports `textInputs`, `dmPolicy`, `allowFrom`, `groupAccess`, `prepare`, `finalize`, and more. See the Discord plugin's `src/setup-core.ts` for a full bundled example.

Before a durable setup effect, await `options.beforePersistentEffect?.()` to run
host preparation. Hosted wizards also supply
`options.assertPersistentEffectCurrent`, a synchronous check of the live wizard
owner; call it at the final storage write. Detached QR login callbacks must stop
after their wizard is disposed, replaced, or completed.

Shared helpers:

| Helper                                                                                          | Subpath                    | Use                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `createPromptParsedAllowFromForAccount(...)`, `createTopLevelChannelParsedAllowFromPrompt(...)` | `plugin-sdk/setup`         | Standard DM allowlist prompts                                                                                                                                                                                                                          |
| `createStandardChannelSetupStatus(...)`                                                         | `plugin-sdk/setup`         | Status blocks that vary only by labels, scores, and extra lines                                                                                                                                                                                        |
| `createOptionalChannelSetupSurface({ channel, label, npmSpec, docsPath })`                      | `plugin-sdk/channel-setup` | Returns `{ setupAdapter, setupWizard }` for a channel that is not installed yet. Both reject real config writes with an install-required message. `createOptionalChannelSetupAdapter(...)` and `createOptionalChannelSetupWizard(...)` build one half. |
| `createDetectedBinaryStatus(...)`                                                               | `plugin-sdk/setup`         | Status blocks backed by binary detection                                                                                                                                                                                                               |
| `createCliPathTextInput(...)`                                                                   | `plugin-sdk/setup-runtime` | Path-backed text inputs                                                                                                                                                                                                                                |
| `createDelegatedSetupWizardProxy(...)`                                                          | `plugin-sdk/setup-runtime` | Forward status, prepare, or finalize from `setupEntry` to a heavier wizard                                                                                                                                                                             |
| `createDelegatedTextInputShouldPrompt(...)`                                                     | `plugin-sdk/setup-runtime` | Delegate only a `textInputs[*].shouldPrompt` decision                                                                                                                                                                                                  |

## Publishing and installing

Publish external plugins to [ClawHub](/clawhub), then install:

```bash
openclaw plugins install @myorg/openclaw-my-plugin            # ClawHub by default
openclaw plugins install clawhub:@myorg/openclaw-my-plugin    # ClawHub only
openclaw plugins install npm:@myorg/openclaw-my-plugin        # npm directly
```

Only bare plugin ids without a version or tag can select a bundled copy or official catalog entry. Use `clawhub:`, `npm:`, `git:`, or `npm-pack:` to select the source explicitly; see [Manage plugins](/plugins/manage-plugins). Place in-repo plugins under the bundled plugin workspace tree; the build discovers them.

<Info>
npm-sourced installs go into a per-plugin project under `~/.openclaw/npm/projects` with lifecycle scripts disabled (`--ignore-scripts`). Keep dependency trees pure JS/TS and avoid packages that require `postinstall` builds.
</Info>

<Note>
Gateway startup does not install or repair plugin dependencies; the install flows do. Local plugins must already have their dependencies installed. Declare runtime dependencies in the plugin package that owns them.
</Note>

### ClawHub publishing

Use the package-specific command for plugins:

```bash
clawhub package publish your-org/your-plugin --dry-run
clawhub package publish your-org/your-plugin
```

`clawhub skill publish <path>` publishes a skill folder, not a plugin package. See [Publishing on ClawHub](/clawhub/publishing).

## Related

- [Building plugins](/plugins/building-plugins) - step-by-step getting started guide
- [Plugin manifest](/plugins/manifest) - full manifest schema reference
- [SDK entry points](/plugins/sdk-entrypoints) - `definePluginEntry` and `defineChannelPluginEntry`
- [Plugin SDK overview](/plugins/sdk-overview) - import map and registration API reference
- [Plugin SDK subpaths](/plugins/sdk-subpaths) - the public entry point catalog
- [Plugin architecture internals](/plugins/architecture-internals) - load pipeline and registry model
