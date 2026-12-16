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

Plugins extend OpenClaw with channels, model providers, agent harnesses, tools,
skills, speech, realtime transcription, voice, media understanding, generation,
web fetch, web search, and other runtime capabilities.

Use this page to install a plugin, apply its configuration, verify the runtime
loaded it, and route common setup failures. For command-only examples, see
[Manage plugins](/plugins/manage-plugins). For the generated inventory of
bundled, official external, and source-only plugins, see
[Plugin inventory](/plugins/plugin-inventory).

## Requirements

- an OpenClaw checkout or installation with the `openclaw` CLI available
- network access to the selected source (ClawHub, npm, or a git host)
- any plugin-specific credentials, config keys, or OS tools named by that
  plugin's setup docs
- administrator access to the Gateway that serves your channels

## Quick start

<Steps>
  <Step title="Find the plugin">
    Search [ClawHub](/clawhub) for public plugin packages:

    ```bash
    openclaw plugins search "calendar"
    ```

    ClawHub is the default install source for community plugins. See
    [Choose an install source](#choose-an-install-source) for how a spec picks
    its source.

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

    Treat plugin installs like running code, and pin versions for production.
    ClawHub and OpenClaw's bundled/official catalog are trusted sources. New
    npm, git, local path/archive, `npm-pack:`, or marketplace sources need
    `--force` in noninteractive installs, after you review the source.

  </Step>

  <Step title="Configure and enable it">
    Configure plugin-specific settings under `plugins.entries.<id>.config`.
    Enable the plugin if it is not already enabled:

    ```bash
    openclaw plugins enable <plugin-id>
    ```

    If `plugins.allow` is set, the plugin id must be in it. `openclaw plugins
    install` adds the id to an existing `plugins.allow` list and removes it from
    `plugins.deny`.

  </Step>

  <Step title="Apply the changes">
    <a id="let-the-gateway-reload" />
    Plugin-management commands apply changes to a running local Gateway without
    a restart; a stopped Gateway loads them when it starts. With the default
    hybrid reload mode, plugin config edits also apply automatically by
    replacing the affected plugin instance, unless the plugin's restart policy
    requires a Gateway restart. See
    [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

  </Step>

  <Step title="Verify runtime registration">
    ```bash
    openclaw plugins inspect <plugin-id> --runtime --json
    ```

    `--runtime` loads the plugin in the CLI process and reports its tools,
    hooks, services, Gateway methods, and CLI commands. Plain `inspect` only
    checks the manifest and registry. Neither proves the running Gateway loaded
    the same code, so trigger the hook or tool and check the result.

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

How a spec picks its source:

1. An unscoped bare name uses the local path if it exists.
2. A bare bundled plugin id uses the bundled copy; an official external plugin id
   uses the official package catalog.
3. Every other spec, including scoped names like `@openclaw/discord`, installs
   through ClawHub with no npm fallback.

Use `clawhub:`, `npm:`, `git:`, or `npm-pack:` to pick the source explicitly,
for example `npm:@openclaw/<plugin>@<version>`. See
[Sources and locators](/cli/plugins/install#sources-and-locators).

For npm, unpinned specs and `@latest` install the newest stable version whose
`openclaw.compat.pluginApi` and `openclaw.install.minHostVersion` fit this
build. Exact versions and tags such as `@beta` stay pinned and fail when
incompatible.

### Operator install policy

Configure `security.installPolicy` to run a trusted local command before any
plugin install or update, from the CLI or the Gateway. It receives metadata and
the staged source path and returns allow, warn, or block. See
[Skills config](/tools/skills-config#operator-install-policy-security-installpolicy)
for the schema shared by skills and plugins.

To accept a warning:

- **CLI plugin and skill commands:** type the target name when prompted, or pass
  `--acknowledge-install-policy-warning` in reviewed noninteractive commands.
- **Control UI:** click **Install anyway**, which resends the request with
  `acknowledgeInstallPolicyWarning: true`.
- **Other Gateway-backed and automatic installs:** these stay blocked. Use the
  equivalent direct command, or make the policy return `allow` for the reviewed
  request and retry.

An acknowledgement covers every warning in that one invocation, and the policy is
re-evaluated before installing. It never overrides a block, a policy failure, or
a `before_install` hook block. `--force` and the deprecated
`--dangerously-force-unsafe-install` do not accept policy warnings. Plugin
`before_install` hooks run later and only where plugin hooks are loaded, so use
`security.installPolicy` for operator decisions.

### Configure plugin policy

The common plugin config shape is:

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

Key policy rules:

- `plugins.enabled: false` disables all plugins and skips discovery/load
  work. Stale plugin references stay inert while this is active; re-enable
  plugins before running doctor cleanup if you want stale ids removed.
- `plugins.deny` wins over allow and per-plugin enablement.
- A non-empty `plugins.allow` restricts which plugins can load, with activation
  exceptions for the selected memory plugin, context-engine plugins whose id
  matches the selected engine id, and explicitly enabled bundled chat channels. Plugin-owned tools outside the allowlist stay unavailable even
  when `tools.allow` includes `"*"`; plugin activation and tool availability
  are separate policy decisions.
- `plugins.entries.<id>.enabled: false` disables one plugin while keeping its
  config.
- `plugins.load.paths` adds explicit local plugin files or directories.
  Managed `plugins install` local paths must be plugin directories or
  archives; use `plugins.load.paths` for standalone plugin files.
- Workspace-origin plugins are disabled by default; explicitly enable or
  allowlist them before using local workspace code.
- Bundled plugins follow their built-in default-on/default-off metadata
  unless config explicitly overrides it.
- `plugins.slots.<slot>` (`memory` or `contextEngine`) picks one plugin for an
  exclusive category. Selecting a memory plugin (including the implicit
  `memory-core` when `plugins.slots.memory` is unset) enables it even if
  `plugins.allow` omits it. A context-engine plugin gets the same exception only
  when its id matches the selected engine id. Set `plugins.slots.memory: "none"`
  to turn off memory plugins, or block `memory-core` with
  `plugins.deny: ["memory-core"]` or `plugins.entries.memory-core.enabled: false`.
  Global disable, deny, per-plugin disable, and workspace trust still apply.
- Bundled opt-in plugins can auto-activate when config names one of their
  owned surfaces, such as a provider/model ref, channel config, CLI backend,
  or agent harness runtime.
- The bundled `codex` plugin owns the Codex app-server runtime for `openai/*`
  agent refs, explicit `agentRuntime.id: "codex"`, and legacy `codex/*` refs.
  Doctor repairs legacy Codex model refs.

When `plugins.allow` is unset and non-bundled plugins are discovered in the
workspace or global plugin roots, startup logs
`plugins.allow is empty; discovered non-bundled plugins may auto-load: ...` with
their ids. Remember that a non-empty `plugins.allow` also restricts bundled
plugins, so list the bundled ids you want to keep.

Run [`openclaw plugins list --enabled --verbose`](/cli/plugins#list)
or [`openclaw plugins inspect <id>`](/cli/plugins#inspect) on the listed
plugin id before explicitly enabling trusted plugins in `openclaw.json`.
When diagnostics say a plugin loaded `without install/load-path provenance`,
inspect that plugin id, then pin it in `plugins.allow` or reinstall from a trusted
source so OpenClaw records install provenance.

Run `openclaw doctor --fix` when validation reports stale plugin ids,
allowlist/tool mismatches, or legacy bundled plugin paths. If removing stale ids
would empty a restrictive `plugins.allow`, Doctor keeps enabled channels and
selected plugins in it, and disables plugins only when none remain. Legacy ID
collisions need an explicit choice; see
[config migrations](/gateway/doctor/config-migrations).

## Understand plugin formats

OpenClaw recognizes two plugin formats:

| Format                 | How it loads                                                                                | Use when                                                               |
| ---------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Native OpenClaw plugin | `openclaw.plugin.json` plus a runtime module loaded in process                              | You are installing or building OpenClaw-specific runtime capabilities  |
| Compatible bundle      | Agent Plugins, Codex, Claude, or Cursor plugin layout mapped into OpenClaw plugin inventory | You are reusing compatible skills, commands, hooks, or bundle metadata |

Both formats appear in `openclaw plugins list`, `openclaw plugins inspect`,
`openclaw plugins enable`, and `openclaw plugins disable`. See
[Plugin bundles](/plugins/bundles) for the bundle compatibility boundary and
[Building plugins](/plugins/building-plugins) for native plugin authoring.

## Plugin hooks

Plugins can register hooks at runtime through two different APIs:

- `api.on(...)` typed hooks for runtime lifecycle events. This is the
  preferred surface for middleware, policy, message rewriting, prompt
  shaping, and tool control.
- `api.registerHook(...)` for the internal hook system described in
  [Hooks](/automation/hooks). This is mainly for coarse command/lifecycle side
  effects and compatibility with existing HOOK-style automation.

Quick rule: if the handler needs priority, merge semantics, or
block/cancel behavior, use typed hooks. If it just reacts to `command:new`,
`command:reset`, `message:sent`, or similar coarse events, `api.registerHook`
is fine.

Plugin-managed internal hooks show up in `openclaw hooks list` with
`plugin:<id>`. You cannot enable or disable them through `openclaw hooks`;
enable or disable the plugin instead.

For a hook-only plugin, declare `activation.onCapabilities: ["hook"]` in
`openclaw.plugin.json` so the Gateway loads it at startup, then enable it and add
it to `plugins.allow` if you use one. An explicit hook policy such as
`plugins.entries.<id>.hooks.allowConversationAccess: true` also selects the
plugin for startup and authorizes non-bundled conversation hooks. Neither bypasses
disable, deny, or enablement policy.

With hybrid reload, hook policy changes hot-reload the plugin. Run
`openclaw plugins reload <id>` after manifest or source changes, check
`openclaw plugins inspect <id> --runtime --json`, then trigger an event. See
[Plugin hooks](/plugins/hooks#quick-start) for a full example.

## Verify the active Gateway

`openclaw plugins list` and plain `openclaw plugins inspect` read cold config,
manifest, and registry state. They do not prove that an already-running
Gateway has imported the same plugin code.

When a plugin appears installed but live chat traffic does not use it:

```bash
openclaw gateway status --deep --require-rpc
openclaw plugins inspect <plugin-id> --runtime --json
openclaw plugins reload <plugin-id>
```

`plugins reload` refreshes the plugin in the running Gateway after source or
manifest edits or a failed activation. Install, update, enable, disable, and
uninstall already apply their changes. See [Reload](/cli/plugins#reload) for
limits.

## Troubleshooting

| Symptom                                                        | Check                                                                                                                                      | Fix                                                                                                                              |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| Plugin appears in `plugins list` but runtime hooks do not run  | Use `openclaw plugins inspect <id> --runtime --json` and confirm the active Gateway with `gateway status --deep --require-rpc`             | Check activation errors; reload after source edits or repairs. For config changes, check reload mode and plugin restart prefixes |
| Duplicate channel or tool ownership diagnostics appear         | Run `openclaw plugins list --enabled --verbose`, inspect each suspected plugin with `--runtime --json`, and compare channel/tool ownership | Disable one owner, remove stale installs, or use manifest `preferOver` for intentional replacement                               |
| Config says a plugin is missing                                | Check [Plugin inventory](/plugins/plugin-inventory) for whether it is bundled, official external, or source-only                           | Install the external package, enable the bundled plugin, or remove stale config                                                  |
| Config is invalid during install                               | Read the validation message and run `openclaw doctor --fix` if it points to stale plugin state                                             | Doctor can quarantine invalid plugin config by disabling the entry and removing the invalid payload                              |
| Plugin path is blocked for suspicious ownership or permissions | Inspect the diagnostic before the config error                                                                                             | Fix filesystem ownership/permissions, then run `openclaw plugins registry --refresh`                                             |
| `OPENCLAW_NIX_MODE=1` blocks lifecycle commands                | Confirm the install is managed by Nix                                                                                                      | Change plugin selection in the Nix source instead of using plugin mutator commands                                               |
| Dependency import fails at runtime                             | Check whether the plugin was installed through npm/git/ClawHub or loaded from a local path                                                 | Run `openclaw plugins update <id>`, reinstall the source, or install local plugin dependencies yourself                          |

- **Payload verification fails at startup:** OpenClaw quarantines that plugin
  for the boot and serves the others. `openclaw status --all`,
  `openclaw health`, and `openclaw doctor` report it as `configured-unavailable`.
  Fix or reinstall it, then restart the Gateway. A healthy `plugins.load.paths`
  override with the same id is not quarantined.
- **Config names a channel whose plugin is gone:** validation warns instead of
  failing, so other channels keep working. Run `openclaw doctor --fix` to remove
  the stale entries. Unknown channel keys with no stale-plugin evidence still
  fail validation.
- **Intentional channel replacement:** the preferred plugin declares
  `channelConfigs.<channel-id>.preferOver` with the other plugin id. If both are
  explicitly enabled, OpenClaw reports duplicate diagnostics instead of choosing.
- **`requires compiled runtime output for TypeScript entry ...`:** the package
  was published without its JavaScript. Update or reinstall once the publisher
  ships it, or disable the plugin until then.

<a id="trusted-plugin-state-refused" />

### Plugin runtime trust refused

Every loaded plugin, including local paths and linked installs, can use its own
state and channel ingress queues. Hook agent turns and Gateway scope elevation
need a trusted plugin.

If a plugin fails with `dispatchHookAgentTurn is only available for trusted plugins`,
compare the error's `registryPath` with `plugin.trust.registryPath` from:

```bash
openclaw plugins inspect <plugin-id> --runtime --json
openclaw doctor
```

Both report the trust decision from plugin loading, with `reason`, `origin`,
`installSource`, and `installSpec`. Matching versions and config files do not
mean matching registry databases, so compare both paths. Doctor also checks the
installed service environment when the local Gateway is unreachable. `--link`
and `--force` do not grant trust. Use the remedy for the reported reason:

| Reason                  | Remedy                                                                                                                                                                                                               |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `record-missing`        | Align CLI and Gateway state paths if they differ; otherwise reinstall through `openclaw plugins install` so the install is recorded.                                                                                 |
| `provenance-missing`    | Run `openclaw doctor --fix` with the Gateway's state/config paths. Doctor repairs catalog-proven legacy ClawHub records; unverifiable records require reinstalling from the official npm package or ClawHub listing. |
| `origin-path`           | Replace the local path/archive install with the official npm package or ClawHub listing.                                                                                                                             |
| `install-path-mismatch` | Reinstall the intended package and remove load paths that select another copy.                                                                                                                                       |
| `owner-ambiguous`       | Refresh the registry and resolve conflicting package ownership before reinstalling.                                                                                                                                  |
| `provenance-invalid`    | Reinstall from the official source; conflicting or partial provenance is not automatically trusted.                                                                                                                  |
| `third-party-npm`       | The npm install record is consistent, but the plugin is not official. Reinstalling the same package cannot grant trust-gated capabilities; use an official package if you need them.                                 |

`bundled` and `trusted-official` are accepted sources. Doctor repairs provenance
in the install ledger; package-authored metadata never grants trust.

### Blocked plugin path ownership

If diagnostics say
`blocked plugin candidate: suspicious ownership (... uid=1000, expected uid=0 or root)`
and validation follows with `plugin present but blocked`, OpenClaw found
plugin files owned by a different Unix user than the process loading them.
Keep the plugin config in place; fix the filesystem ownership or run OpenClaw
as the same user that owns the state directory.

For Docker installs, the official image runs as `node` (uid `1000`), so the
host bind-mounted OpenClaw config and workspace directories should normally be
owned by uid `1000`:

```bash
sudo chown -R 1000:1000 /path/to/openclaw-config /path/to/openclaw-workspace
```

If you intentionally run OpenClaw as root, repair the managed plugin root to
root ownership instead:

```bash
sudo chown -R root:root /path/to/openclaw-config/npm
```

After fixing ownership, rerun `openclaw doctor --fix` or
`openclaw plugins registry --refresh` so the persisted plugin registry
matches the repaired files.

### Slow plugin tool setup

If agent turns appear to stall while preparing tools, enable trace logging
and check for plugin tool factory timing lines:

```bash
openclaw config set logging.level trace
openclaw logs --follow
```

Look for:

```text
[trace:plugin-tools] factory timings ...
```

The summary lists total time and the slowest factories with plugin id, tool
names, result shape, and whether the tool is optional. Lines become warnings when
one factory takes at least 1s or the total reaches 5s. Results are cached per
request context (config, workspace, agent, sandbox, browser settings, delivery
context, requester, and ownership), so high timings usually mean the plugin does
expensive work before returning its tools.

If one plugin dominates the timing, inspect its runtime registrations:

```bash
openclaw plugins inspect <plugin-id> --runtime --json
```

Then update, reinstall, or disable that plugin. Plugin authors should move
expensive dependency loading behind the tool execution path instead of doing
it inside the tool factory.

For dependency roots, package metadata validation, registry records, startup
reload behavior, and legacy cleanup, see
[Plugin dependency resolution](/plugins/dependency-resolution).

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
