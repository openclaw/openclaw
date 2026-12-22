---
summary: "Which pre-runtime metadata lives in package.json, and which duplicate plugin id wins"
read_when:
  - You are unsure whether metadata belongs in the manifest or package.json
  - You are declaring entrypoints, install hints, or channel catalog metadata
  - Two plugin roots share an id and you need to know which one loads
title: "Manifest versus package.json"
sidebarTitle: "Manifest vs package.json"
---

Which metadata belongs in `package.json`, and which copy loads when two plugins share an id. Part of the [Plugin manifest](/plugins/manifest) reference; the [top-level field reference](/plugins/manifest#top-level-field-reference) lists every field.

## Manifest versus package.json

| File                   | Use it for                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `openclaw.plugin.json` | Discovery, config validation, auth-choice metadata, and UI hints that must exist before plugin code runs                         |
| `package.json`         | npm metadata, dependency installation, and the `openclaw` block used for entrypoints, install gating, setup, or catalog metadata |

Required OpenClaw plugins belong in the manifest’s
[`pluginDependencies`](#plugin-requirements), not npm
`dependencies`. The Control UI reviews those exact ClawHub releases together; npm
dependencies remain JavaScript package dependencies.

### Plugin requirements

Use `pluginDependencies` in `openclaw.plugin.json` to make required plugins
installable together in the Control UI:

```json
{
  "pluginDependencies": {
    "storage": { "ref": "@publisher/storage", "version": "1.2.3" }
  }
}
```

Keys are canonical runtime plugin ids, including multi-entry ids such as
`pack/storage`. Each `ref` must be publisher-qualified and each `version` an
exact semantic version, not a range or tag. Skills use the same map under
`metadata.openclaw.pluginDependencies`.

The review card includes transitive plugin and declared CLI requirements,
deduplicates shared requirements, and reuses matching installed packages.
Installation starts only after consent. Disabled plugins, conflicting versions,
cycles, and security warnings need individual attention; they are not
automatically enabled, upgraded, or acknowledged. Plans allow up to 32 plugins
including the selected plugin and 16 dependency levels.

`requiresPlugins` remains supported for runtime diagnostics. Bare ids alone
cannot identify packages to download; add exact references for grouped installation.
This metadata does not change update or removal behavior.

### package.json fields that affect discovery

These fields live in the `openclaw` block. `openclaw.bundle` and `openclaw.bundle.json` are not plugin contracts.

| Field                                                                                      | What it means                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openclaw.extensions`                                                                      | Native plugin entrypoints.                                                                                                                                                      |
| `openclaw.runtimeExtensions`                                                               | Built JavaScript entrypoints for installed packages.                                                                                                                            |
| `openclaw.setupEntry`                                                                      | Lightweight entrypoint for onboarding, channel setup, and read-only channel status or SecretRef discovery.                                                                      |
| `openclaw.runtimeSetupEntry`                                                               | Built JavaScript setup entrypoint for installed packages. Requires `setupEntry` and must exist.                                                                                 |
| `openclaw.channel`                                                                         | Channel catalog metadata such as labels, docs paths, aliases, and selection copy.                                                                                               |
| `openclaw.channel.approvalFlags`                                                           | Approval behavior flags. `native` means the channel owns native approval UI and same-turn resolution.                                                                           |
| `openclaw.channel.commands`                                                                | Static defaults for native commands and native skills.                                                                                                                          |
| `openclaw.channel.cliAddOptions`                                                           | Plugin-owned [`openclaw channels add`](/cli/channels) options. Each entry declares `flags`, `description`, optional `defaultValue`, and optional `valueType` (`int` or `list`). |
| `openclaw.channel.configuredState`                                                         | Checks whether the channel is configured, without loading its runtime. See [State checks](#channel-state-checks).                                                               |
| `openclaw.channel.persistedAuthState`                                                      | Checks whether anything is already signed in, without loading the runtime. See [State checks](#channel-state-checks).                                                           |
| `openclaw.install.clawhubSpec` / `openclaw.install.npmSpec` / `openclaw.install.localPath` | Install and update hints for bundled and external plugins.                                                                                                                      |
| `openclaw.install.defaultChoice`                                                           | Preferred install source, including a local checkout. Default remote installs prefer npm, then ClawHub.                                                                         |
| `openclaw.install.minHostVersion`                                                          | Minimum supported OpenClaw host version, using a semver floor like `>=2026.3.22` or `>=2026.5.1-beta.1`.                                                                        |
| `openclaw.compat.pluginApi`                                                                | Minimum OpenClaw plugin API range required by this package, using a semver floor like `>=2026.5.27`.                                                                            |
| `openclaw.install.expectedIntegrity`                                                       | Expected npm dist integrity string such as `sha512-...`; install and update reject an artifact that does not match.                                                             |
| `openclaw.install.allowInvalidConfigRecovery`                                              | Lets a bundled plugin be reinstalled when the config is invalid only because of that plugin.                                                                                    |
| `openclaw.install.requiredPlatformPackages`                                                | npm package aliases that must be installed when they match the current platform.                                                                                                |

Entrypoints must stay inside the plugin package directory. Do not move install hints into `openclaw.plugin.json`.

**Startup.** Plugin HTTP routes register after the Gateway starts listening. Until then, a request to them returns `503` with `Retry-After: 1`.

**CLI options.** For `openclaw.channel.cliAddOptions`, use Commander's long-option syntax, such as `--initial-sync-limit <n>`. `valueType: "int"` parses a non-negative integer. `valueType: "list"` splits comma-, semicolon-, or newline-delimited input into strings. Omit it to pass the value through unchanged.

**Host version.** `minHostVersion` applies to non-bundled plugins at install and load. Invalid values are rejected, and an older host skips the plugin.

**Plugin API.** `openclaw.compat.pluginApi` is checked when a non-bundled package is installed. Set it to the plugin SDK version you built against. It can be stricter than `minHostVersion`. OpenClaw does not use `peerDependencies.openclaw` for this check.

**Native binaries.** Use `requiredPlatformPackages` when your npm package ships binaries through optional, platform-specific aliases. List the bare npm name of every alias. If the alias for the current platform is missing after npm finishes, OpenClaw retries once and then rolls back the install.

**Install source.** When both registries publish the plugin, declare `npmSpec` as the default and `clawhubSpec` as the second source. ClawHub is tried only when the npm package is unavailable. Explicit sources, exact versions, and tags other than `latest` are always respected. A failed integrity, compatibility, or trust check never switches the source.

**Pinning.** Put an exact version in `npmSpec`, for example `"npmSpec": "@wecom/wecom-openclaw-plugin@1.2.3"`, and pair it with `expectedIntegrity`. Without `expectedIntegrity`, there is no integrity pin.

**Setup entry.** Channel plugins should provide `openclaw.setupEntry` so status, channel list, and SecretRef scans can find configured accounts without the full runtime. Expose channel metadata and setup-safe config, status, and secrets adapters. Keep network clients, listeners, and transports in the main entrypoint.

**Config recovery.** `allowInvalidConfigRecovery` does not make other broken configs installable. Unrelated config errors still block the install; run `openclaw doctor --fix`.

### Channel state checks

`openclaw.channel.persistedAuthState` is package metadata for a tiny checker module:

```json
{
  "openclaw": {
    "channel": {
      "id": "matrix",
      "persistedAuthState": {
        "specifier": "./auth-presence",
        "exportName": "hasAnyMatrixAuth",
        "exportNameAsync": "hasAnyMatrixAuthAsync",
        "backingStore": "plugin-state"
      }
    }
  }
}
```

Use it when setup, doctor, or status needs a cheap yes/no sign-in check. Export a small function that reads persisted state only. Do not use the result to enable plugins or to decide whether the channel should load.

- Database-backed checkers should also declare `exportNameAsync`, naming an awaited checker in the same module. Current hosts prefer it.
- Keep `exportName` for older hosts, and keep it synchronous. They ignore `exportNameAsync`.
- Declare `"backingStore": "plugin-state"` only when all the data comes from the host's plugin-state store. OpenClaw then skips the checker when that database does not exist. Omit it if the checker can find auth in other stores or files.

`openclaw.channel.configuredState` checks whether the channel is configured. Prefer env metadata when environment variables are sufficient:

```json
{
  "openclaw": {
    "channel": {
      "id": "telegram",
      "configuredState": {
        "env": {
          "allOf": ["TELEGRAM_BOT_TOKEN"]
        }
      }
    }
  }
}
```

Use `env.allOf` when every listed variable is required and `env.anyOf` when any one non-empty variable is enough. If you need more, use `specifier` plus `exportName` as shown for `persistedAuthState`. A complete pair takes precedence over `env`.

A negative result is final: OpenClaw does not then check runtime hooks or stored credentials. Channels that do not declare `configuredState` use `config.hasConfiguredState`. For checks that need current stored credentials, use `config.hasConfiguredStateAsync`.

## Discovery precedence (duplicate plugin ids)

OpenClaw finds plugins in `plugins.load.paths`, the workspace (`<workspace>/.openclaw/extensions`), its bundled plugins, and global install locations (`~/.openclaw/extensions` plus tracked install paths).

If two plugin roots share the same `id`, only the one with the **highest precedence** loads. From highest to lowest:

1. **Config-selected** — a path explicitly selected in `plugins.load.paths`
2. **Source-checkout bundled** — a compiled bundled plugin inside the running host's source checkout, or a bundled plugin inside the checkout selected by `OPENCLAW_DEV_SOURCE_ROOT`
3. **Global install matching a tracked install record** — an installed global candidate whose path matches its install record, managed by `openclaw plugins install`/`openclaw plugins update`
4. **Bundled** — other plugins shipped with OpenClaw
5. **Workspace** — plugins discovered relative to the current workspace
6. **Untracked global** — other plugins discovered in the global root

What this means:

- A workspace or untracked global copy never replaces a bundled plugin, even when its id is enabled or allowlisted. `plugins.allow` and `plugins.entries.<id>.enabled` control whether a plugin loads, not which copy.
- To override a bundled plugin, add its path to `plugins.load.paths`. A tracked global install also overrides an ordinary bundled copy, but not a source-checkout one.
- Unexpected duplicates produce a warning that names the discarded copy and the selected source.
