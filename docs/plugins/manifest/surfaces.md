---
summary: "Manifest fields for icons, themes, CLI, MCP, Control UI, dashboard, QA, channel, and backup surfaces"
read_when:
  - You are adding plugin branding or compact tool activity artwork
  - Your plugin contributes a CLI command, MCP server, or dashboard widget
  - You are shipping native Control UI or a QA runner
  - Your plugin contributes a theme to the shared appearance catalog
  - You need backups or transcripts to know about plugin-owned data
title: "Manifest host surface fields"
sidebarTitle: "Host surface fields"
---

Manifest fields that add something a user can see or run: an icon, a theme, a command, a server, a widget, a QA runner, a channel, or a backup resource. Part of the [Plugin manifest](/plugins/manifest) reference; the [top-level field reference](/plugins/manifest#top-level-field-reference) lists every field.

Paths in this page are relative to the plugin root. Include every declared or conventional asset in the published package's `files` list.

## Plugin icon

Ship a square PNG at `assets/icon.png`. No manifest field is needed. 512×512 is recommended, and it must stay recognizable at 16 px. A missing, unreadable, or invalid icon is ignored; the plugin still loads.

Catalogs, settings, channel setup, and installation cards use this icon. For an MCP tool from an installed, non-bundled plugin, chat can also use it when no [activity icon](#inline-activity-icons) applies.

The optional `hasToolBrandIcon` field in `plugins.list` is true only when an icon exists, the plugin is not bundled, and its registry record resolves to a known ClawHub publisher other than OpenClaw. Package names and npm scopes do not establish the publisher.

The path follows proposal [agent-plugins-spec#66](https://github.com/agentplugins/agent-plugins-spec/pull/66). OpenClaw implements Agent Plugins 1.0.0, so other consumers may not find the icon until that proposal is adopted. Top-level icon URLs are not loaded.

## Inline activity icons

Ship a monochrome SVG at `assets/activity.svg` for the compact icon beside the plugin's tool calls. No manifest field is needed. Design it for 16 px with a transparent background; the Control UI draws its shape in the row's text color and ignores source colors.

Add `assets/activity/<tool-name>.svg` only when one tool needs a different shape. The filename must exactly match the tool's `id` from `tools.effective`, including case:

```text
assets/
  icon.png
  activity.svg
  activity/
    calendar_search.svg
```

`assets/activity.svg` covers every other tool ID, including names that gain a routing prefix.

| Limit               | Value                                                                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Tool ID             | At most 128 ASCII characters; starts with a letter, digit, or underscore; then letters, digits, underscores, hyphens, or periods |
| Override directory  | 128 entries; a larger directory is ignored as a whole                                                                            |
| File size           | 32 KiB                                                                                                                           |
| Elements            | 4, including the root                                                                                                            |
| Path and point data | 8 KiB combined, 1,024 path commands                                                                                              |
| Root dimensions     | `viewBox`, or numeric `width` and `height`; positive, at most 4,096 each                                                         |
| Allowed elements    | `path`, `circle`, `ellipse`, `line`, `polygon`, `polyline`, `rect`, optionally inside `g`                                        |
| Not supported       | Scripts, stylesheets, event handlers, external references, embedded images, filters                                              |

```xml
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
  <path d="M5 5h14v14H5zM8 2v6m8-6v6M5 10h14"/>
</svg>
```

Missing or invalid artwork falls back to the standard tool glyph. After changing artwork, restart the Gateway or reload the plugin.

## Doctor contract

`doctorContract` tells Doctor what the plugin's `doctor-contract-api` module exports, so it can plan repairs without loading other plugin code.

| Field                                          | Declares                                                                                                                         |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `sessionRouteStateOwners` (top level)          | Static ownership of session route state. Preferred form.                                                                         |
| `doctorContract.sessionRouteStateOwners: true` | Deprecated. The module exports `sessionRouteStateOwners`. Ignored when the top-level field is present. Removal: OpenClaw 2027.1. |
| `doctorContract.configRepair: true`            | The module exports a non-empty `legacyConfigRules`, a `normalizeCompatibilityConfig` function, or `providerRenames`.             |
| `doctorContract.stateMigrations`               | Array of state migrations in execution order. `true` declares them without listing them.                                         |
| `doctorContract.recoveryCli`                   | [Recovery command paths](#explicit-recovery-cli-subtrees).                                                                       |
| `doctorHealthChecks: true` (top level)         | The plugin's public API exports health-check registration. A declared but missing or broken API is an error.                     |

**Provider renames.** `providerRenames` entries are `{ from, to, baseUrl }`, typed as `PluginDoctorProviderRename` from `openclaw/plugin-sdk/runtime-doctor-migrations`. Both provider IDs must belong to the plugin. Doctor matches the source provider's URL origin, moves its catalog, and rewrites model, cron, and session references. It does not rename auth profiles or migrate credentials. An interrupted run can be repeated.

**Credential renames.** When Doctor renames a saved credential, it updates exact `authProfileId` and `defaultAuthProfileId` references in plugin and channel config. Your compatibility callback does not need to.

**Retired webhook defaults.** The config-repair module can export `historicalWebhookListener` to describe a retired default endpoint. See [webhook migration contracts](/plugins/sdk-overview/infrastructure#webhook-body-rejection).

**State migrations.** Bundled plugins list each migration:

```json
{
  "doctorContract": {
    "stateMigrations": [
      { "id": "legacy-cache-to-state" },
      { "id": "session-owner-repair", "doctorOnly": true, "phase": "after-session-repair" }
    ]
  }
}
```

The array must match the module's migration IDs, order, `doctorOnly` flags, and phases. The list may differ between package versions, but each version's manifest and module must agree. Doctor refuses to plan state migrations from an installed external plugin's manifest and records the refusal.

A migration returns `changes` and `warnings`, with optional `notices`. Warnings stop later Doctor repairs by default. Return `warningDisposition: "recoverable"` only when every warning is advisory and required state is safe. Detection errors and thrown failures always stop the step.

For `definePluginDoctorMigrationFromPlans`, a `plugin-state-import` plan may set `cleanupWarningDisposition: "recoverable"` when its retired source is unused and rebuildable. It covers only cleanup failures after a successful import. Every plan that consumes a shared source must opt in.

Channel plugins in the OpenClaw source tree also expose their config exports through a pure `config-doctor-api.ts` entrypoint, so `doctor --fix` can migrate older config before the plugin is installed. An installed plugin's own contract takes precedence.

### Explicit recovery CLI subtrees

A plugin can offer recovery commands that stay available when a pending state migration blocks its normal entrypoints. Declare the paths beneath a root already listed in `cliCommands`:

```json
{
  "doctorContract": {
    "recoveryCli": [["matrix", "doctor"]]
  }
}
```

Each path is nonempty and holds plain command names: letters, digits, underscores, or hyphens, starting with a letter or digit. Whitespace, flags, and wildcards are rejected. Omit the field or use an empty array for no recovery CLI.

Export one `registerRecoveryCli` function from `doctor-contract-api`, typed as `PluginDoctorRecoveryCliRegistrar` from `openclaw/plugin-sdk/runtime-doctor-migrations`. It runs once per declared path and receives:

- `program`, already mounted at that path. Add child commands; do not create the path again.
- `parentPath`, `config`, `env`, and `stateDir`.
- `context.openPluginStateKeyedStore`, bound to this plugin.

It does not receive the full plugin API or Gateway runtime. Registration must only install command metadata and handlers. Open stores, migrate, or recover only inside the command action, with your own account selection, consent, and validation. Doctor and update repair flags never run these commands.

The route applies only to an enabled plugin blocked by a pending state migration. Disabled, denied, quarantined, missing, or otherwise failed plugins do not get it, and a working normal root takes precedence.

## Themes

Declare themes in `openclaw.plugin.json` to add them to Settings → Appearance and the agent's [theme tool](/tools/theme). Themes are static JSON: no plugin code runs, and the native UI opt-out does not affect them. Only enabled plugins contribute themes.

```json
{
  "id": "starship",
  "configSchema": { "type": "object", "additionalProperties": false },
  "themes": [
    {
      "id": "xenovessel",
      "name": "Xenovessel",
      "description": "Near-black indigo, acid lime, and alien cyan with monospace text.",
      "source": "themes/xenovessel.json",
      "icons": { "rocket": "assets/theme-art/rocket.svg" },
      "hats": { "beret": "assets/theme-art/beret.svg" },
      "critters": {
        "ferris": {
          "source": "assets/theme-art/ferris.svg",
          "title": "a crab, allegedly",
          "crossMs": 12000
        }
      },
      "backgrounds": {
        "light": "assets/theme-art/hull-light.webp",
        "dark": "assets/theme-art/hull-dark.webp"
      }
    }
  ]
}
```

The catalog ID is `<plugin-id>/<theme-id>`, here `starship/xenovessel`. It keeps the plugin ID's case and scope, such as `@scope/starship/xenovessel` or `pack/one/xenovessel`. The `user/` namespace belongs to personally imported themes.

### Theme limits

| Item              | Rule                                                                                                                                     |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Themes per plugin | 32                                                                                                                                       |
| Catalog ID        | 256 characters                                                                                                                           |
| Theme ID          | 64 characters; starts with a lowercase letter or digit, then lowercase letters, digits, underscores, hyphens                             |
| `source`          | Relative `.json` path; at most 16 KiB on disk and 4096 UTF-8 bytes normalized                                                            |
| `icons`, `hats`   | Maps of artwork ID to relative `.svg` path; 8 entries each                                                                               |
| `critters`        | Map of artwork ID to `source` plus optional `title` and `crossMs`; 8 entries                                                             |
| Artwork ID        | `^[a-z0-9][a-z0-9_-]{0,31}$`; must not repeat or match a built-in brand icon (`claw`, `mark`), hat, or critter                           |
| `title`           | Untranslated hover text, at most 60 printable characters                                                                                 |
| `crossMs`         | Integer from 5000 through 90000; default 12000                                                                                           |
| Artwork SVG       | Self-contained, 32 KiB, and the [activity icon](#inline-activity-icons) element and geometry limits; `title` and `desc` are also allowed |
| `backgrounds`     | `light` and/or `dark`: relative PNG, JPEG, or WebP path; 512 KiB each                                                                    |

Absolute paths, traversal, and symlinks that leave the plugin root are rejected. Artwork is drawn on a 256 × 256 pixel canvas. Hats overlay the whole avatar square, so place the hat near the top of the `viewBox` and leave the lower area transparent.

A background appears when the theme is selected and **Appearance → Background** uses theme artwork. It is dimmed under a theme-colored overlay to keep text readable; quiet, low-contrast artwork keeps the most detail, and **Image visibility** thins the overlay. A mode without an image keeps the neutral plugin artwork.

### Theme definition file

The `source` JSON holds `name`, `description`, and at least one of `light` or `dark`. The name (80 characters) and description (320 characters) must match the manifest. Each mode supplies every semantic color in the [theme definition example](/tools/theme#create-and-apply-a-personal-theme), plus optional `font-sans` and `font-mono` lists. Each value is limited to 120 characters.

Supported colors: hex, `rgb()`, `rgba()`, `hsl()`, `hsla()`, `lab()`, `lch()`, `oklab()`, `oklch()`, `color()`, `black`, `white`, and `transparent`. CSS declarations, URLs, and CSS variable references are not accepted.

Optional presentation fields go in the same file and count toward the 4096-byte limit:

| Field                          | Values                                                                                                                       | Default                                     |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `mascot`                       | `"claw"` or `"none"`; `"none"` uses neutral branding and hides the resident and visiting lobsters                            | `"claw"`                                    |
| `brandName`                    | 1–80 printable characters                                                                                                    | “OpenClaw”                                  |
| `brandIcon`                    | `"claw"`, `"mark"`, or an ID from this theme's `icons`                                                                       | Claw for the claw mascot, mark for `"none"` |
| `workingIndicator`             | `"claw"`, `"dots"`, `"brand"` (the selected brand icon), or `"none"`                                                         | Claw for the claw mascot, dots otherwise    |
| `lobsterdex`, `communityLinks` | Boolean; shows that navigation entry                                                                                         | `true`                                      |
| `workingPhrases`               | Up to 24 unique, untranslated long-wait phrases of 1–24 characters; `[]` hides them                                          | Default vocabulary                          |
| `critters`                     | Up to 8 unique IDs from `"penguin"`, `"fedora"`, or this theme's `critters`; they visit only while Lobster visits is enabled | None                                        |
| `avatarHat`                    | `"fedora"`, `"crown"`, `"santa"`, `"party"`, `"pumpkin"`, or an ID from this theme's `hats`                                  | None                                        |

These fields change presentation only; hiding a navigation entry does not delete data or restrict access. Personal themes imported through the `theme` tool can use built-in artwork IDs only.

An invalid definition or an unreadable artwork file removes the whole theme from the catalog and reports a plugin warning. Other plugin capabilities still work.

After editing a definition, artwork, or the manifest, run `openclaw plugins reload starship` or choose **Reload** in the plugin's Lifecycle settings. Connected clients refresh without a Gateway restart. If the plugin is disabled or removed, the selected theme falls back as described in [Plugin themes and hot reload](/tools/theme#plugin-themes-and-hot-reload).

## Transcript sources reference

`transcriptSources` maps provider IDs to setup descriptors. Each key must also appear in `contracts.transcriptSourceProviders`; other IDs are ignored.

```json
{
  "contracts": { "transcriptSourceProviders": ["captions"] },
  "transcriptSources": {
    "captions": {
      "name": "Captions",
      "autoStart": { "accountId": "optional", "meetingUrl": "required" }
    }
  }
}
```

| Field       | What it means                                                                                                                                                        |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`      | Optional display name.                                                                                                                                               |
| `autoStart` | Setup controls shown to Gateway clients through `transcripts.status`. Keys: `accountId`, `guildId`, `channelId`, `meetingUrl`. Values: `"required"` or `"optional"`. |

Use an empty `autoStart` object for setup without locator controls. Omit it for sources that only attach to an active meeting bot. A malformed object, unknown key, or invalid value advertises no setup at all. Title and custom session ID are config fields, not descriptor keys.

Setup needs an enabled plugin. A runtime `canStart: false` prevents new setup; an absent `canStart` does not. The descriptor does not change how `transcripts.autoStart` config is accepted.

## backupResources reference

`backupResources` names plugin data that backups must include, or generated data they can omit and rebuild. It is read without running plugin code. Only active, loadable plugins contribute, except that declared databases stay included for retained accounts even when the plugin is disabled.

```json
{
  "backupResources": [
    {
      "disposition": "include",
      "scope": "state",
      "relativePath": "example-plugin/durable-state"
    },
    {
      "disposition": "regenerable",
      "scope": "agent",
      "relativePath": "example-plugin/generated-cache"
    }
  ]
}
```

Each entry has exactly these fields:

| Field            | Required | Type                         | What it means                                                                                                                                        |
| ---------------- | -------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `disposition`    | Yes      | `"include" \| "regenerable"` | Protect durable data, or mark data that can be omitted and rebuilt.                                                                                  |
| `scope`          | Yes      | `"state" \| "agent"`         | Resolve under the state directory or each configured agent directory.                                                                                |
| `relativePath`   | Yes      | `string`                     | Strict relative POSIX path inside that directory.                                                                                                    |
| `profile`        | No       | `"local-companion"`          | `regenerable` only. Exclude the data from `backup create --local-companion`; full archives still include it.                                         |
| `databaseFamily` | No       | `"state"`                    | Needs `disposition: "include"` and `scope: "state"`. Port, backup, update, and Doctor treat databases inside the resource as shared-state databases. |

`relativePath` must not be empty or absolute, or contain backslashes, NULs, empty segments, `.`, `..`, Windows drive or UNC prefixes, or URI-like values. Invalid entries are rejected.

**SQLite.** Files at or below an `include` path get verified online snapshots and compaction, with committed WAL content included and sidecars omitted. Backup creation fails when a declared database needs a SQLite capability that is unavailable, or when a declared database link cannot be captured safely. Declare every hardlink alias of a database.

Undeclared plugin SQLite files are copied as plain bytes with their sidecars and listed in `warnings`; they are not validated or compacted. Putting a database under the state or agent directory does not opt it in. Undeclared symbolic links that exceed the link limit (`ELOOP`) are skipped with a warning.

Use `databaseFamily: "state"` for extra shared-state roots, such as account or token-hash directories, and declare every retained root, not only those of active accounts. It does not add support for an unsupported schema; those operations still refuse.

**Overlaps.** A narrower `regenerable` entry wins over a configured state or agent root. Only an explicit nested `include` protects data inside a `regenerable` path. Config, credentials, workspace, and nested agent paths stay protected. Mark only data the plugin can recreate.

`openclaw backup create --only-config` ignores plugin backup metadata.

## MCP server reference

`mcpServers` ships an MCP server, including an MCP App, with the plugin, so operators do not repeat its definition in `openclaw.json`:

```json
{
  "mcpServers": {
    "example": {
      "transport": "stdio",
      "command": "node",
      "args": ["./mcp-server.js"]
    }
  }
}
```

The server runs only while the plugin is enabled. Relative `command`, `args`, `cwd`, and `workingDirectory` paths resolve from the plugin root.

| Goal                                   | Setting                                                                                                   |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Advertise a server without starting it | `enabled: false` in the declaration                                                                       |
| Tie a server to plugin config          | `enabledByConfig: ["hub", "enabled"]`: runs only when that path in this plugin's config is exactly `true` |
| Replace a plugin default               | Define `mcp.servers.<name>` in user config                                                                |
| Turn off a plugin default              | `mcp.servers.<name>` with `enabled: false`                                                                |
| Turn on a disabled default             | The complete definition under `mcp.servers.<name>` with `enabled: true`                                   |

User configuration always wins. MCP App rendering and tool calls still need the MCP Apps setting and tool policy.

## UI capabilities

`uiCapabilities` lists the kinds of UI the plugin adds. The plugin detail page shows them under **Capabilities**, before installation and whether or not the plugin is enabled.

```json
{
  "uiCapabilities": ["page", "navigation", "accessory", "widget"]
}
```

| Value         | Contribution                                                   |
| ------------- | -------------------------------------------------------------- |
| `page`        | A dedicated plugin page.                                       |
| `navigation`  | A navigation entry that opens a plugin page.                   |
| `panel`       | A panel within an existing view.                               |
| `action`      | A user-facing action in an existing view.                      |
| `accessory`   | A small addition such as a session-header accessory.           |
| `widget`      | A dashboard widget.                                            |
| `inline`      | A native view populated by tool-result data in a conversation. |
| `replacement` | A replacement for a supported host UI surface.                 |
| `link-reader` | A reader or preview for supported links.                       |

The field is display metadata: it does not activate anything, grant permissions, or show that a capability is healthy. It is independent of `controlUi.entry`.

- Omit it to leave the kinds unspecified; use `[]` to declare none.
- Declare kinds, not counts. Conditional registrations may be absent in a session.
- An unknown value or a non-array is ignored with a plugin warning; the plugin still loads.
- When an observed kind is missing from an explicit declaration, OpenClaw emits a diagnostic but does not block the plugin.
- Publish the same metadata with a catalog listing. If the catalog omits it, the kinds show as unspecified.

## controlUi reference

`controlUi` declares a trusted native browser entry and optional stylesheets for the Control UI:

```json
{
  "controlUi": {
    "entry": "dist/control-ui/<content-hash>/index.js",
    "styles": ["dist/control-ui/<content-hash>/index.css"],
    "panelIcon": "assets/panel-icon.svg",
    "navigationIcon": "assets/navigation-icon.svg"
  }
}
```

Entries and stylesheets must be compiled JavaScript and CSS. Set `package.json.openclaw.controlUi` to the source entry and let `openclaw plugins build` generate this block. Assets follow the Gateway's authentication policy and refresh only through an explicit UI reload.

<Warning>
Native UI runs with the browser application's trust. It is not sandboxed like the [dashboard bindings](#dashboard-reference).
</Warning>

Native UI is on by default for enabled plugins. `gateway.controlUi.experimental.customPlugins: false` turns it off for user-installed plugins; bundled views, plugin backend APIs, and dashboard bindings keep working. See [Enable custom plugin UI](/plugins/feature-plugins#enable-custom-plugin-ui).

Hardlinked assets load only from bundled plugins and Nix-store plugins in Nix mode. Other external plugin roots and CLI packing reject hardlinks.

| Field                      | Used for                                                                                                                                                         | Fallback                                |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `controlUi.panelIcon`      | Every side-chat panel registered with `host.ui.registerPanel`: picker, panel list, and tabs. Takes precedence over the panel's registered `icon`.                | The registered `icon` name, then `plug` |
| `controlUi.navigationIcon` | Sidebar entries registered with `host.ui.registerNavigation` that omit `icon`. An entry's own icon or emoji, or a built-in name inherited from its parent, wins. | `plug`                                  |

Both icons are simple monochrome SVG files with a `viewBox`, clear at 16 px, drawn in the surrounding text color. Each must be a self-contained `.svg` of at most 16 KiB inside the package, with `/` separators and no scripts, embedded documents, or external references. URLs, absolute paths, `..` segments, and symlinks are rejected. Invalid artwork uses the fallback without disabling the panel or entry. After a change, rebuild and reload the plugin UI.

`controlUi.settingsViews` places a packaged view on a host Settings page:

- `{ "section": "memory", "panel": "overview" | "memories" }`
- `{ "section": "channels", "panel": "detail", "channelId": "<owned channel>" }`

Each view declares `settings`, an object that maps every setting ID it draws to `{ "label": "<English row title>" }`. The host refuses undeclared row IDs, and a view without `settings` has no linkable rows. IDs continue `channels.<owned channel>.`, `plugins.entries.<plugin id>.`, or the UI-only `plugin.<plugin id>.`. A key may end in `.*` for one row per item. See [Setting IDs](/plugins/feature-plugins#setting-ids).

See [Feature plugins](/plugins/feature-plugins) for authoring, replacements, and reload.

## dashboard reference

`dashboard` exposes the plugin's Gateway RPCs to granted dashboard widgets. Each data binding must name a method this plugin registers with `operator.read`, and each action verb one it registers with `operator.write`. A mismatch rejects the plugin at registration.

```json
{
  "dashboard": {
    "dataBindings": [
      {
        "id": "items.list",
        "method": "example.items.list",
        "description": "List example items."
      }
    ],
    "actionVerbs": [
      {
        "id": "refresh",
        "method": "example.items.refresh",
        "description": "Refresh example items.",
        "paramShape": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "force": { "type": "boolean" }
          }
        }
      }
    ]
  }
}
```

IDs are plugin-local. Widget grants use `<plugin-id>.<id>`, such as `example.items.list` and `example.refresh`; `%` and `.` in the plugin ID become `%25` and `%2E`. `paramShape` is an optional JSON Schema checked against the action params before the RPC runs.

## catalog reference

`catalog` gives plugin browsers optional display hints. Hosts may ignore them. They never install or enable the plugin or change its trust level.

```json
{
  "catalog": {
    "featured": true,
    "order": 10,
    "sidebar": true
  }
}
```

| Field      | Type      | What it means                                                                                |
| ---------- | --------- | -------------------------------------------------------------------------------------------- |
| `featured` | `boolean` | Whether catalogs should feature this plugin.                                                 |
| `order`    | `number`  | Position among curated plugins; lower values appear earlier.                                 |
| `sidebar`  | `boolean` | Compatibility hint. The Control UI Customize sidebar lists all installed plugins regardless. |

## cliCommands reference

Declare every root command the plugin owns, so root help and routing work without loading it:

```json
{
  "cliCommands": [
    {
      "name": "example",
      "description": "Manage the example integration",
      "hasSubcommands": true
    }
  ]
}
```

Help text comes from the manifest. Register the same command at runtime with `api.registerCli(..., { descriptors: [...] })`; runtime descriptors may add `machineOutput`. Nested commands such as `openclaw nodes <feature>` do not belong here.

## commandAliases reference

Use `commandAliases` for a runtime command name that users may put in `plugins.allow` or run as a root CLI command by mistake. OpenClaw uses it for diagnostics only; it does not make a command executable.

```json
{
  "commandAliases": [
    {
      "name": "notes",
      "kind": "runtime-slash",
      "cliCommand": "notes"
    }
  ]
}
```

| Field        | Required | Type              | What it means                                                           |
| ------------ | -------- | ----------------- | ----------------------------------------------------------------------- |
| `name`       | Yes      | `string`          | Command name that belongs to this plugin.                               |
| `kind`       | No       | `"runtime-slash"` | Marks the alias as a chat slash command rather than a root CLI command. |
| `cliCommand` | No       | `string`          | Related root CLI command to suggest for CLI operations, if one exists.  |

If the plugin fails to load, its declared `runtime-slash` command returns the plugin name, a short reason, and recovery guidance (`openclaw doctor` and Gateway logs). Unknown commands and those of disabled plugins behave as usual.

## qaRunners reference

Use `qaRunners` when a plugin adds transport runners beneath `openclaw qa`:

```json
{
  "qaRunners": [
    {
      "commandName": "matrix",
      "description": "Run the Docker-backed Matrix live QA lane against a disposable homeserver"
    }
  ]
}
```

| Field         | Required | Type     | What it means                                                      |
| ------------- | -------- | -------- | ------------------------------------------------------------------ |
| `commandName` | Yes      | `string` | Subcommand mounted beneath `openclaw qa`, for example `matrix`.    |
| `description` | No       | `string` | Fallback help text used when the shared host needs a stub command. |

Export matching `qaRunnerCliRegistrations` from a lightweight `qa-runner-api.ts`; `runtime-api.ts` is no longer read for runners. Do not export registrations for commands absent from the manifest.

An optional `adapterFactory` exposes the transport to shared QA scenarios. Its id must match `commandName`. Set `adapterFactory.supportsModuleFlows` to `true` only when every adapter it creates implements `prepareFlow`; otherwise QA planning skips module flows.

## channelAccountKeyPolicies reference

`channelAccountKeyPolicies` sets how stored account keys match for channels in the plugin's `channels` array. Operators still keep accounts under `channels.<id>.accounts`.

```json
{
  "channels": ["signal"],
  "channelAccountKeyPolicies": {
    "signal": { "canonicalAliasesRequireOwnField": "account" }
  }
}
```

| Policy                             | Effect                                                                                                                                                                                                                                                            |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `canonicalAliasesRequireOwnField`  | Names a string field in the account entry. A key that matches only after account-ID normalization counts when the entry itself has a nonempty value there. Root values do not count. Exact and case-only keys take precedence.                                    |
| `{ "canonicalAliases": "always" }` | Every configured account matches, including those that inherit credentials or hold only group settings. Lookup order: exact requested key, canonical key, then the first stored key that normalizes to that ID. An explicit caller normalizer keeps its own rule. |

For Signal, `Work Phone` resolves as `work-phone` when it has its own `account` number, even if the channel root also has one. Without its own number the entry is ignored and the route keeps its inherited settings; Doctor keeps the key and reports the manual change. Doctor also reports two keys that normalize to the same ID and keeps both; the exact `work-phone` key wins.

## channelConfigs reference

`channelConfigs` describes a channel's config before the plugin runtime loads. It is manifest metadata, not a user config section: users still configure `channels.<channel-id>`.

- `configSchema` validates `plugins.entries.<plugin-id>.config`
- `channelConfigs.<channel-id>.schema` validates `channels.<channel-id>`

Non-bundled plugins that declare `channels[]` should declare matching `channelConfigs`. Without them the plugin loads, but config schema, setup, and Control UI cannot show the channel's options until its runtime runs. Read-only setup and status can use this metadata when there is no setup entry, or when `setup.requiresRuntime: false`.

```json
{
  "channelConfigs": {
    "matrix": {
      "schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "homeserverUrl": { "type": "string" }
        }
      },
      "uiHints": {
        "homeserverUrl": {
          "label": "Homeserver URL",
          "placeholder": "https://matrix.example.com"
        }
      },
      "label": "Matrix",
      "description": "Matrix homeserver connection",
      "commands": {
        "nativeCommandsAutoEnabled": true,
        "nativeSkillsAutoEnabled": true
      },
      "preferOver": ["matrix-legacy"]
    }
  }
}
```

| Field                   | Type                     | What it means                                                                                                    |
| ----------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `schema`                | `object`                 | JSON Schema for `channels.<id>`. Required for each declared channel config entry.                                |
| `uiHints`               | `Record<string, object>` | Optional labels, placeholders, sensitivity, and display-only presentation hints for that channel config section. |
| `label`                 | `string`                 | Channel label merged into picker and inspect surfaces when runtime metadata is not ready.                        |
| `description`           | `string`                 | Short channel description for inspect and catalog surfaces.                                                      |
| `commands`              | `object`                 | Static native command and native skill auto-defaults for pre-runtime config checks.                              |
| `preferOver`            | `string[]`               | Legacy or lower-priority plugin ids this channel should outrank in selection surfaces.                           |
| `gatewayMessageActions` | `string[]`               | Message actions that the runtime `actions.resolveExecutionMode` sends to the Gateway.                            |

`gatewayMessageActions` mirrors the runtime plugin's execution modes. The runtime adapter still owns the decision. When the channel plugin is neither bundled nor loaded in the current process, `openclaw message <action> --channel <id>` uses this list to route a declared action to the Gateway without loading plugin code. Undeclared actions, dry-runs, and broadcasts keep local plugin preparation. Unknown action names are ignored.

`commands.nativeCommandsAutoEnabled` and `commands.nativeSkillsAutoEnabled` set the static `auto` defaults. Bundled channels can also publish them through `package.json#openclaw.channel.commands`.

### Replacing another channel plugin

Use `preferOver` when your plugin should own a channel ID that another plugin also provides, such as a renamed plugin, a standalone replacement for a bundled plugin, or a fork:

```json
{
  "id": "acme-chat",
  "channels": ["chat"],
  "channelConfigs": {
    "chat": {
      "schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "webhookUrl": { "type": "string" }
        }
      },
      "preferOver": ["chat"]
    }
  }
}
```

When `channels.chat` is configured, OpenClaw disables the lower-priority plugin if it was selected only because it is bundled or enabled by default. If the user explicitly enables both (`plugins.allow` or a material `plugins.entries` config), both stay enabled and OpenClaw reports duplicate channel and tool diagnostics.

List only plugin IDs that can provide the same channel. `preferOver` is not a general priority field and does not rename config keys.
