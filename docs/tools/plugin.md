---
summary: "Install, configure, and manage OpenClaw plugins"
read_when:
  - Installing or configuring plugins
  - Understanding plugin discovery and load rules
  - Working with Agent Plugins, Codex, Claude, or Cursor-compatible plugin bundles
title: "Plugins"
sidebarTitle: "Getting Started"
doc-schema-version: 1
---

Plugins extend OpenClaw with channels, model providers, agent harnesses, tools, skills,
speech, media generation, web search, and more.

This page shows how to install a plugin, configure it, check that it loaded, and fix
common problems. See also [Manage plugins](/plugins/manage-plugins) for commands and the
[Plugin inventory](/plugins/plugin-inventory) for the plugins you can get.

## Requirements

- the `openclaw` CLI
- network access to the plugin source (ClawHub, npm, or a git host)
- the credentials, config keys, or OS tools that the plugin's setup docs name
- administrator access to the Gateway

## Quick start

<Steps>
  <Step title="Find the plugin">
    Search [ClawHub](/clawhub) for public plugin packages:

    ```bash
    openclaw plugins search "calendar"
    ```

    ClawHub is the default install source. See
    [Choose an install source](#choose-an-install-source).

  </Step>

  <Step title="Install the plugin">
    ```bash
    # From ClawHub.
    openclaw plugins install <package>

    # From npm.
    openclaw plugins install npm:<package>

    # From git.
    openclaw plugins install git:github.com/<owner>/<repo>@<ref>

    # From a local development checkout.
    openclaw plugins install ./my-plugin
    openclaw plugins install --link ./my-plugin
    ```

    A plugin runs code on your Gateway, so review it first and pin versions in
    production. ClawHub and OpenClaw's official catalog are trusted sources. Installs
    from other sources need `--force` in noninteractive use.

  </Step>

  <Step title="Configure and enable it">
    Configure plugin-specific settings under `plugins.entries.<id>.config`.
    Enable the plugin if it is not already enabled:

    ```bash
    openclaw plugins enable <plugin-id>
    ```

    Installing a plugin adds its id to an existing `plugins.allow` list and removes it
    from `plugins.deny`.

  </Step>

  <Step title="Apply the changes">
    <a id="let-the-gateway-reload" />
    Plugin commands apply changes to a running local Gateway without a restart. Plugin
    config edits also apply automatically with the default reload mode, unless the plugin
    requires a restart. See
    [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

  </Step>

  <Step title="Verify runtime registration">
    ```bash
    openclaw plugins inspect <plugin-id> --runtime --json
    ```

    This lists the plugin's tools, hooks, services, and commands. It does not prove that
    the running Gateway uses the plugin, so also trigger a tool or hook and check the
    result.

  </Step>
</Steps>

## Configuration

### Choose an install source

| Source      | Use when                                                                       | Example                                                        |
| ----------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| ClawHub     | You want OpenClaw-native discovery, scans, version metadata, and install hints | `openclaw plugins install <package>`                           |
| npm         | You need direct npm registry or dist-tag workflows                             | `openclaw plugins install npm:<package>`                       |
| git         | You need a branch, tag, or commit from a repository                            | `openclaw plugins install git:github.com/<owner>/<repo>@<ref>` |
| local path  | You are developing or testing a plugin on the same machine                     | `openclaw plugins install --link ./my-plugin`                  |
| marketplace | You are installing a Claude-compatible marketplace plugin                      | `openclaw plugins install <plugin> --marketplace <source>`     |

A bare name such as `calendar` uses a local path if one exists, then a bundled plugin, then
an official plugin, then ClawHub. Scoped names such as `@openclaw/discord` install from
ClawHub. Neither falls back to npm. To pick a source, add the prefix `clawhub:`,
`npm:`, `git:`, or `npm-pack:`. See
[Sources and locators](/cli/plugins/install#sources-and-locators).

An npm package without a version, or with `@latest`, installs the newest stable version
that works with your OpenClaw version. Exact versions and tags such as `@beta` fail if they
are incompatible.

### Operator install policy

Set `security.installPolicy` to run your own check before any plugin install or update. The
check can allow, warn, or block.

To accept a warning:

- CLI: type the target name when prompted, or pass
  `--acknowledge-install-policy-warning` in reviewed non-interactive commands.
- Control UI: choose **Install anyway**.

This accepts every warning for that install. Other Gateway and automatic installs stay
blocked on a warning, so use the CLI for them. `--force` does not accept a warning, and
nothing overrides a block or a policy failure.

See [Skills config](/tools/skills-config#operator-install-policy-security-installpolicy)
for the settings.

### Configure plugin policy

The common plugin settings are:

```json5
{
  plugins: {
    enabled: true,
    allow: ["voice-call"],
    deny: ["untrusted-plugin"],
    load: { paths: ["~/path/to/oss/voice-call-plugin"] },
    slots: { memory: "memory-core" },
    entries: {
      "voice-call": { enabled: true, config: { provider: "twilio" } },
    },
  },
}
```

| Key                            | Effect                                                                                                                                                                                                                                                                                  |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugins.enabled`              | `false` disables all plugins and skips discovery. Re-enable before running Doctor cleanup of stale ids.                                                                                                                                                                                 |
| `plugins.deny`                 | Wins over allow and per-plugin enablement.                                                                                                                                                                                                                                              |
| `plugins.allow`                | When non-empty, only these plugins load, including bundled ones. Exceptions: the selected memory plugin, a context-engine plugin whose id matches the selected engine, and bundled chat channels you enabled. Tools from other plugins stay unavailable even with `tools.allow: ["*"]`. |
| `plugins.entries.<id>.enabled` | `false` disables one plugin and keeps its config.                                                                                                                                                                                                                                       |
| `plugins.load.paths`           | Extra local plugin files or directories. `plugins install` local paths must be directories or archives; use this for standalone files.                                                                                                                                                  |
| `plugins.slots.<slot>`         | `memory` or `contextEngine`: picks one plugin for an exclusive category (see below).                                                                                                                                                                                                    |

- Plugins in a workspace are disabled by default. Enable or allowlist them.
- A bundled plugin that is off by default turns on when config uses it, for example in a
  model ref or channel config.
- `memory-core` is the default memory plugin, even if `plugins.allow` omits it. To turn off
  memory plugins, set `plugins.slots.memory: "none"`.
- The bundled `codex` plugin runs `openai/*` agent models that use the Codex runtime.

If `plugins.allow` is not set, installed plugins can load automatically, and startup logs
`plugins.allow is empty; discovered non-bundled plugins may auto-load: ...`. Check the
listed ids with [`openclaw plugins inspect <id>`](/cli/plugins#inspect), then list the
plugins you trust, including the bundled ones you use.

If a plugin loaded `without install/load-path provenance`, add it to `plugins.allow` or
reinstall it from a trusted source.

If validation reports stale plugin ids, allowlist mismatches, or old bundled plugin paths,
run `openclaw doctor --fix`. For id collisions, see
[config migrations](/gateway/doctor/config-migrations).

## Understand plugin formats

| Format                 | What it is                                                     | Use when                                                   |
| ---------------------- | -------------------------------------------------------------- | ---------------------------------------------------------- |
| Native OpenClaw plugin | `openclaw.plugin.json` plus code that runs in the Gateway      | You need OpenClaw-specific capabilities                    |
| Compatible bundle      | A plugin in the Agent Plugins, Codex, Claude, or Cursor layout | You want to reuse its skills, commands, hooks, or metadata |

The same `openclaw plugins` commands work for both. See
[Plugin bundles](/plugins/bundles) for what a bundle can do and
[Building plugins](/plugins/building-plugins) to write a native plugin.

## Plugin hooks

A plugin can register hooks in two ways:

- `api.on(...)` for lifecycle events. Use it when the hook needs priority, or must block or
  change something.
- `api.registerHook(...)` for simple reactions to events such as `command:new` or
  `message:sent`. See [Hooks](/automation/hooks).

`openclaw hooks list` shows plugin hooks as `plugin:<id>`. To turn one off, disable the
plugin.

A plugin that only has hooks must declare `activation.onCapabilities: ["hook"]` in
`openclaw.plugin.json`. See [Plugin hooks](/plugins/hooks#quick-start).

`api.on()` returns `void` even when registration is blocked. Check `Blocked hooks`
in `openclaw plugins inspect <id> --runtime` for a fresh evaluation of the current
files and config, or `Blocked plugin hooks` in `/status plugins` for the running Gateway.

Non-bundled plugins need `plugins.entries.<id>.hooks.allowConversationAccess: true`
or an approved `contracts.conversationAccess` capability for hooks that require
conversation access, such as `before_agent_reply`. Missing both produces an error.
An explicit `false` blocks those registrations with a warning, even for a bundled
plugin. Hooks such as `session_end`, `before_compaction`, and `before_reset` can
still register without access to conversation content.

For `before_model_request`, the Gateway checks `allowModelRequest` first. It is off
by default. For that hook, `agent_turn_prepare` and `before_prompt_build`, it checks
`allowPromptModification` before conversation access. A refusal at either earlier
check produces a warning instead of a missing-access error.
`heartbeat_prompt_contribution` needs prompt modification, not conversation access.

## Verify the active Gateway

If a plugin is installed but live chats do not use it:

```bash
openclaw gateway status --deep --require-rpc
openclaw plugins inspect <plugin-id> --runtime --json
openclaw plugins reload <plugin-id>
```

Also run `plugins reload` after you edit plugin source or its manifest. Install, update,
enable, disable, and uninstall apply their own changes. See [Reload](/cli/plugins#reload).

## Troubleshooting

| Symptom                                                        | Check                                                                                                                                      | Fix                                                                                                                              |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| Plugin appears in `plugins list` but runtime hooks do not run  | Use `openclaw plugins inspect <id> --runtime --json` and confirm the active Gateway with `gateway status --deep --require-rpc`             | Check activation errors; reload after source edits or repairs. For config changes, check reload mode and plugin restart prefixes |
| A typed hook never fires                                       | Read `Blocked hooks` in `openclaw plugins inspect <id> --runtime` or `Blocked plugin hooks` in `/status plugins`                           | Review the named policy key or approve the declared conversation access if you trust the plugin                                  |
| Duplicate channel or tool ownership diagnostics appear         | Run `openclaw plugins list --enabled --verbose`, inspect each suspected plugin with `--runtime --json`, and compare channel/tool ownership | Disable one owner, remove stale installs, or use manifest `preferOver` for intentional replacement                               |
| Config says a plugin is missing                                | Check [Plugin inventory](/plugins/plugin-inventory) for whether it is bundled, official external, or source-only                           | Install the external package, enable the bundled plugin, or remove stale config                                                  |
| Config is invalid during install                               | Read the validation message and run `openclaw doctor --fix` if it points to stale plugin state                                             | Doctor can quarantine invalid plugin config by disabling the entry and removing the invalid payload                              |
| Plugin path is blocked for suspicious ownership or permissions | Inspect the diagnostic before the config error                                                                                             | Fix filesystem ownership/permissions, then run `openclaw plugins registry --refresh`                                             |
| `OPENCLAW_NIX_MODE=1` blocks lifecycle commands                | Confirm the install is managed by Nix                                                                                                      | Change plugin selection in the Nix source instead of using plugin mutator commands                                               |
| Dependency import fails at runtime                             | Check whether the plugin was installed through npm/git/ClawHub or loaded from a local path                                                 | Stop the Gateway, run `openclaw plugins update <id>`, then start it again; or reinstall the source or install local dependencies |

If a plugin's files fail verification at startup, the Gateway skips it and reports
`configured-unavailable` in `openclaw doctor`. Reinstall it, then restart the Gateway.

Config for a channel whose plugin is not installed causes a warning, and other channels
still start. `openclaw doctor --fix` removes it.

To replace a channel plugin on purpose, declare `channelConfigs.<channel-id>.preferOver`
with the other plugin id, and enable only one of them.

If a package `requires compiled runtime output for TypeScript entry ...`, its publisher left
out the JavaScript files. Disable the plugin until a fixed version is available.

<a id="trusted-plugin-state-refused" />

### Plugin runtime trust refused

Some features, such as hook agent turns and Gateway scope elevation, work only for trusted
plugins. If a plugin fails with
`dispatchHookAgentTurn is only available for trusted plugins`, run:

```bash
openclaw plugins inspect <plugin-id> --runtime --json
openclaw doctor
```

Find the `reason` in the output. If the error's `registryPath` differs from
`plugin.trust.registryPath`, the CLI and Gateway use different state directories.
`--link` and `--force` do not make a plugin trusted.

| Reason                  | Remedy                                                                                                                                                    |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `record-missing`        | If the CLI and Gateway use different state paths, make them match. Otherwise reinstall with `openclaw plugins install`.                                   |
| `provenance-missing`    | Run `openclaw doctor --fix` with the Gateway's state and config paths. If that does not help, reinstall from the official npm package or ClawHub listing. |
| `origin-path`           | Replace the local path or archive install with the official npm package or ClawHub listing.                                                               |
| `install-path-mismatch` | Reinstall the package and remove load paths that select another copy.                                                                                     |
| `owner-ambiguous`       | Run `openclaw plugins registry --refresh` and remove the conflicting package before you reinstall.                                                        |
| `provenance-invalid`    | Reinstall from the official source.                                                                                                                       |
| `third-party-npm`       | The plugin is not official, so it cannot use these features. Use an official package if you need them.                                                    |
| `community-clawhub`     | The community listing matches the install record but is not official. Reinstalling it cannot grant official privileges.                                   |

### Blocked plugin path ownership

If diagnostics say
`blocked plugin candidate: suspicious ownership (... uid=1000, expected uid=0 or root)`
and `plugin present but blocked`, another Unix user owns the plugin files. Keep the config.
Fix the ownership, or run OpenClaw as the owner of the state directory.

The official Docker image runs as uid `1000`, so that user must own the bind-mounted
directories:

```bash
sudo chown -R 1000:1000 /path/to/openclaw-config /path/to/openclaw-workspace
```

If you run OpenClaw as root:

```bash
sudo chown -R root:root /path/to/openclaw-config/npm
```

Then run `openclaw doctor --fix` or `openclaw plugins registry --refresh`.

### Slow plugin tool setup

If agent turns stall while preparing tools, enable trace logging:

```bash
openclaw config set logging.level trace
openclaw logs --follow
```

Look for:

```text
[trace:plugin-tools] factory timings ...
```

This shows how long each plugin took to prepare its tools. It becomes a warning when one
plugin takes at least 1s, or all take at least 5s. Update, reinstall, or disable the slow
plugin. Plugin authors should load heavy dependencies when the tool runs, not before.

## Related

- [Manage plugins](/plugins/manage-plugins) - command examples for list, install, update, uninstall, and publish
- [`openclaw plugins`](/cli/plugins) - full CLI reference
- [Plugin inventory](/plugins/plugin-inventory) - generated bundled and external plugin list
- [Plugin reference](/plugins/reference) - generated per-plugin reference pages
- [Community plugins](/plugins/community) - ClawHub discovery and docs PR policy
- [Plugin dependency resolution](/plugins/dependency-resolution) - install roots, registry records, and runtime boundaries
- [Building plugins](/plugins/building-plugins) - native plugin authoring guide
- [Plugin SDK overview](/plugins/sdk-overview) - runtime registration, hooks, and API fields
- [Plugin manifest](/plugins/manifest) - manifest and package metadata
- [Context engines](/concepts/context-engine) - pluggable context assembly plugins
- [Diffs](/tools/diffs) - read-only diff viewer and file renderer (optional plugin tool)
- [ACP agents — setup](/tools/acp-agents-setup) - configuring a plugin-provided ACP agent
