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

    ClawHub is the default install source and primary discovery surface for
    community plugins. Ordinary package specs install from ClawHub unless they
    are bare bundled or official plugin ids without a version or tag. Scoped
    package names, including `@openclaw/*`, always select ClawHub by default.
    Use an explicit source prefix
    when you need one source specifically.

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

    Treat plugin installs like running code. Prefer pinned versions for
    reproducible production installs. ClawHub packages and OpenClaw's
    bundled/official catalog are trusted sources. New arbitrary npm, git,
    local path/archive, `npm-pack:`, or marketplace sources require
    `--force` in noninteractive installs after you
    review and trust the source.

  </Step>

  <Step title="Configure and enable it">
    Configure plugin-specific settings under `plugins.entries.<id>.config`.
    Enable the plugin if it is not already enabled:

    ```bash
    openclaw plugins enable <plugin-id>
    ```

    If `plugins.allow` is set, the installed plugin id must be in that list
    before the plugin can load. `openclaw plugins install` adds the installed
    id to an existing `plugins.allow` list and removes the same id from
    `plugins.deny` so the explicit install can load.

  </Step>

  <Step title="Apply the changes">
    <a id="let-the-gateway-reload" />
    Plugin-management commands apply changes to a running local Gateway without
    restarting it. If the Gateway is stopped, start it to load the saved changes.
    See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

    With the default hybrid reload mode, ordinary plugin config edits also
    apply automatically. By default, the Gateway replaces the affected plugin instance;
    a plugin's explicit restart policy can still require a Gateway restart.
    Inspect registration next, then verify the running Gateway with an actual
    hook event or tool call.

  </Step>

  <Step title="Verify runtime registration">
    ```bash
    openclaw plugins inspect <plugin-id> --runtime --json
    ```

    `--runtime` loads the plugin in the inspecting CLI process and reports
    registered tools, hooks, services, Gateway methods, and plugin-owned CLI
    commands. Plain `inspect` is a cold manifest and registry check only.
    Neither proves an already-running Gateway has loaded the same code. Trigger
    the hook or capability and verify its actual effect.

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

Bare plugin ids without a version or tag are shortcuts: an id that matches a
bundled plugin uses that bundled source, and an official external plugin id uses
the official package catalog. All package names, including `@openclaw/*`, and
versioned or tagged specs install through ClawHub, with no automatic npm fallback.
Use `npm:@openclaw/<plugin>@<version>` to install directly from npm. Use `clawhub:`, `npm:`,
`git:`, or `npm-pack:` to select the source explicitly. See
[`openclaw plugins`](/cli/plugins#install) for the full command contract.

For npm installs, unpinned specs and `@latest` choose the newest stable
package that advertises compatibility with this OpenClaw build. If npm's
current latest release declares a newer `openclaw.compat.pluginApi` or
`openclaw.install.minHostVersion` than this build supports, OpenClaw scans
older stable versions and installs the newest one that fits. Exact versions
and explicit channel tags such as `@beta` stay pinned to the selected package
and fail when incompatible.

### Operator install policy

Configure `security.installPolicy` to run a trusted local policy command
before a plugin install or update proceeds. The policy receives metadata plus
the staged source path and can allow, warn, or block the install. It covers both CLI
and Gateway-backed install/update paths. CLI plugin and skill commands can
acknowledge a warning interactively by typing the target name with the same
copy as suspicious ClawHub releases; policy is then re-evaluated. Reviewed
non-interactive direct CLI commands can use `--acknowledge-install-policy-warning`.
That flag approves every warning for the command invocation; each warning is
still re-evaluated before the install continues.
The Control UI shows the structured warning and offers **Install anyway**. That
action resends the same plugin request with `acknowledgeInstallPolicyWarning:
true`, approving every warning encountered during that install invocation;
each warning is still re-evaluated before installation continues. Other
Gateway-backed and automatic installs remain blocked when they have no
operator-confirmation flow. When an equivalent direct plugin or skill command
exists, use that command to review and approve the warning. Otherwise, change
`security.installPolicy` to return `allow` for the reviewed request, then retry
the managed flow. Neither `--force` nor the deprecated plugin
install/update flag `--dangerously-force-unsafe-install` approves a policy
warning. Plugin
`before_install` hooks run later, and only in OpenClaw processes where plugin
hooks are loaded, so use `security.installPolicy` for operator-owned install
decisions instead. The flag does not override a block or policy failure.
It also does not bypass `before_install` hook blocks.

See [Skills config](/tools/skills-config#operator-install-policy-security-installpolicy)
for the shared `security.installPolicy` exec schema used by both skills and
plugins.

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
  exclusive category. Selecting a memory plugin counts as explicit activation
  and enables it even when `plugins.allow` omits it or it would otherwise be
  opt-in. Context-engine selection has the same allowlist exception only when
  the plugin id matches the selected engine id; a differently named owner must
  be independently enabled or allowlisted and included in any non-empty
  `plugins.allow` list. The memory exception includes the implicit `memory-core`
  selection when `plugins.slots.memory` is unset. To turn off
  memory plugins, set `plugins.slots.memory: "none"`; to block `memory-core`
  specifically, use `plugins.deny: ["memory-core"]` or
  `plugins.entries.memory-core.enabled: false`. Global disable, deny, explicit
  per-plugin disable, and workspace-origin trust checks still apply.
- Bundled opt-in plugins can auto-activate when config names one of their
  owned surfaces, such as a provider/model ref, channel config, CLI backend,
  or agent harness runtime.
- OpenAI-family Codex routing keeps provider and runtime plugin boundaries
  separate: legacy Codex model refs are legacy config that doctor repairs,
  while the bundled `codex` plugin owns Codex app-server runtime for
  current `openai/*` agent refs, explicit `agentRuntime.id: "codex"`, and
  legacy `codex/*` refs.

When `plugins.allow` is unset and non-bundled plugins are auto-discovered from
the workspace or global plugin roots, startup logs
`plugins.allow is empty; discovered non-bundled plugins may auto-load: ...`
with the discovered plugin ids and, for short lists, a minimal `plugins.allow`
snippet. Run [`openclaw plugins list --enabled --verbose`](/cli/plugins#list)
or [`openclaw plugins inspect <id>`](/cli/plugins#inspect) on the listed
plugin id before copying trusted plugins into `openclaw.json`. The same
trust-pinning applies when diagnostics say a plugin loaded
`without install/load-path provenance`: inspect that plugin id, then pin it in
`plugins.allow` or reinstall from a trusted source so OpenClaw records install
provenance.

Run `openclaw doctor` or `openclaw doctor --fix` when config validation
reports stale plugin ids, allowlist/tool mismatches, or legacy bundled plugin
paths. If removing stale ids empties a restrictive `plugins.allow` list, Doctor
retains already enabled channels and selected plugins as explicit allowed IDs.
It disables plugins only when none remain. Review the retained list when changing
channels or plugin slots. Legacy ID collisions require an explicit policy choice;
see [config migrations](/gateway/doctor/config-migrations).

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

Hook registration also depends on Gateway startup selection. For a hook-only
plugin, declare `activation.onCapabilities: ["hook"]` in
`openclaw.plugin.json`, then enable the plugin and include it in
`plugins.allow` when that allowlist is configured. The manifest hint does not
bypass global disable, deny, or per-plugin enablement policy.

An explicit hook policy is also startup intent. For example,
`plugins.entries.<id>.hooks.allowConversationAccess: true` both authorizes
non-bundled conversation hooks and selects that configured plugin for Gateway
startup; normal plugin policy still applies. Run `openclaw plugins reload <id>`
after changing the plugin manifest or source. With the default hybrid reload
mode, hook policy changes hot-reload the plugin runtime. Inspect registration with
`openclaw plugins inspect <id> --runtime --json`, then trigger an event to verify
the running process. See [Plugin hooks](/plugins/hooks#quick-start) for a complete
example.

`api.on()` returns `void`, so a plugin cannot tell that the host refused one of
its hook registrations. Refusals are recorded instead: they appear as
`Blocked hooks` in `openclaw plugins inspect <id> --runtime` and as
`Blocked plugin hooks` in `/status plugins`. The CLI command performs a fresh,
non-activating evaluation of the current files and config; `/status plugins`
reports the refusals retained by the running Gateway for its lifetime. A refusal the operator
never asked for — a non-bundled plugin registering a conversation hook with no
`allowConversationAccess` setting and no approved conversation-access capability —
is logged at `error`, because it silently disables a handler nobody chose to disable. Refusals that follow an
explicit `false` are logged at `warn`. An installed plugin with approved
`contracts.conversationAccess` needs no additional config grant; explicit `false`
still denies access. The separate `before_model_request` opt-in remains off by
default and reports a warning before the other gates are evaluated.

`allowPromptModification` is evaluated before `allowConversationAccess`, and
`agent_turn_prepare`, `before_prompt_build`, and `before_model_request` are both
prompt-injection and conversation hooks. Once the model-request opt-in is satisfied,
with `allowPromptModification: false`, a refused
registration of one of those hooks is reported against
`plugins.entries.<id>.hooks.allowPromptModification` at `warn` — not as an
unset-`allowConversationAccess` `error` — because the operator did ask for that
refusal. `heartbeat_prompt_contribution` is a prompt-injection hook only, so it
is never subject to the conversation-access rule.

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

Plugin Reload refreshes the selected plugin in the running Gateway. Use it after
source or manifest edits, or after correcting a failed activation. Successful
install, update, enable, disable, and uninstall commands already apply their
changes; they do not need an extra reload. See [Reload](/cli/plugins#reload) for
compiled bundled code and cleanup limitations.

## Troubleshooting

| Symptom                                                         | Check                                                                                                                                      | Fix                                                                                                                                                                           |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plugin appears in `plugins list` but runtime hooks do not run   | Use `openclaw plugins inspect <id> --runtime --json` and confirm the active Gateway with `gateway status --deep --require-rpc`             | Check activation errors; reload after source edits or repairs. For config changes, check reload mode and plugin restart prefixes                                              |
| A registered typed hook never fires and the plugin logs nothing | Read the `Blocked hooks` section of `openclaw plugins inspect <id> --runtime`, or `Blocked plugin hooks` in `/status plugins`              | Approve the declared conversation-access capability, or set the named key; hybrid reload applies config changes live, or run `openclaw plugins reload <id>` if reload is off |
| Duplicate channel or tool ownership diagnostics appear          | Run `openclaw plugins list --enabled --verbose`, inspect each suspected plugin with `--runtime --json`, and compare channel/tool ownership | Disable one owner, remove stale installs, or use manifest `preferOver` for intentional replacement                                                                            |
| Config says a plugin is missing                                 | Check [Plugin inventory](/plugins/plugin-inventory) for whether it is bundled, official external, or source-only                           | Install the external package, enable the bundled plugin, or remove stale config                                                                                               |
| Config is invalid during install                                | Read the validation message and run `openclaw doctor --fix` if it points to stale plugin state                                             | Doctor can quarantine invalid plugin config by disabling the entry and removing the invalid payload                                                                           |
| Plugin path is blocked for suspicious ownership or permissions  | Inspect the diagnostic before the config error                                                                                             | Fix filesystem ownership/permissions, then run `openclaw plugins registry --refresh`                                                                                          |
| `OPENCLAW_NIX_MODE=1` blocks lifecycle commands                 | Confirm the install is managed by Nix                                                                                                      | Change plugin selection in the Nix source instead of using plugin mutator commands                                                                                            |
| Dependency import fails at runtime                              | Check whether the plugin was installed through npm/git/ClawHub or loaded from a local path                                                 | Run `openclaw plugins update <id>`, reinstall the source, or install local plugin dependencies yourself                                                                       |

When an enabled managed plugin fails payload verification during Gateway
startup, OpenClaw quarantines that exact installed plugin root for the boot and
continues serving other plugins. `openclaw status --all`, `openclaw health`,
and `openclaw doctor` report it as `configured-unavailable`. Fix or reinstall
the plugin, then restart the Gateway. A healthy explicit `plugins.load.paths`
override with the same plugin id is not quarantined by a stale broken install.

When stale plugin config still names a no-longer-discoverable channel plugin,
config validation downgrades that channel key to a warning instead of a hard
failure, so Gateway startup can still serve every other channel. Run
`openclaw doctor --fix` to remove stale plugin and channel entries. Unknown
channel keys without stale-plugin evidence still fail validation so typos
stay visible.

For intentional channel replacement, the preferred plugin should declare
`channelConfigs.<channel-id>.preferOver` with the legacy or lower-priority
plugin id. If both plugins are explicitly enabled, OpenClaw keeps that request
and reports duplicate channel/tool diagnostics instead of silently choosing
one owner.

If an installed package reports that it `requires compiled runtime output for
TypeScript entry ...`, the package was published without the JavaScript files
OpenClaw needs at runtime. Update or reinstall after the publisher ships
compiled JavaScript, or disable/uninstall the plugin until then.

<a id="trusted-plugin-state-refused" />

### Plugin runtime trust refused

Every loaded plugin can use its own keyed and blob state and channel ingress
queues, including local paths and linked installs. Trust remains required for
hook agent turns and Gateway scope elevation.
Provenance warnings and `plugins inspect` still report unverified sources;
they do not block plugin-scoped storage or queues.

If a plugin fails with `dispatchHookAgentTurn is only available for trusted plugins`,
compare the error's `registryPath` with `plugin.trust.registryPath` from:

```bash
openclaw plugins inspect <plugin-id> --runtime --json
openclaw doctor
```

Inspection and the Gateway report the trust decision recorded during plugin
loading, including `reason`, `origin`, `installSource`, and `installSpec`.
Matching executable versions and config files does not establish matching
registry databases. Inspection loads into the CLI process, so compare both paths.
Doctor also checks the installed service environment when a local Gateway is
unreachable; if that environment cannot be verified, it says so.

If the plugin needs a trust-gated capability, use the applicable remedy below.
`--link` and `--force` do not grant trust for those capabilities.

| Reason                  | Remedy                                                                                                                                                                                                               |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `record-missing`        | Align CLI and Gateway state paths if they differ; otherwise reinstall through `openclaw plugins install` so the install is recorded.                                                                                 |
| `provenance-missing`    | Run `openclaw doctor --fix` with the Gateway's state/config paths. Doctor repairs catalog-proven legacy ClawHub records; unverifiable records require reinstalling from the official npm package or ClawHub listing. |
| `origin-path`           | Replace the local path/archive install with the official npm package or ClawHub listing.                                                                                                                             |
| `install-path-mismatch` | Reinstall the intended package and remove load paths that select another copy.                                                                                                                                       |
| `owner-ambiguous`       | Refresh the registry and resolve conflicting package ownership before reinstalling.                                                                                                                                  |
| `provenance-invalid`    | Reinstall from the official source; conflicting or partial provenance is not automatically trusted.                                                                                                                  |
| `third-party-npm`       | The npm install record is consistent, but the plugin is not official. Reinstalling the same package cannot grant trust-gated capabilities; use an official package if you need them.                                 |

`bundled` and `trusted-official` identify accepted sources. Legacy npm records
with a consistent official package spec remain valid without extra resolution
fields. Doctor repairs provenance in the existing install ledger; the runtime
does not fall back to trusting package-authored metadata.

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

The summary lists total factory time and the slowest plugin tool factories,
including plugin id, declared tool names, result shape, and whether the tool
is optional. Slow lines are promoted to warnings when a single factory takes
at least 1s or total plugin tool factory prep takes at least 5s.

OpenClaw caches successful plugin tool factory results for repeated
resolutions with the same effective request context. The cache key includes
the effective runtime config, workspace and agent id, sandbox policy, browser
settings, delivery context, requester identity, and ownership state, so
factories that depend on those trusted fields re-run when the context
changes. If timings stay high, the plugin may be doing expensive work before
returning its tool definitions.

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
