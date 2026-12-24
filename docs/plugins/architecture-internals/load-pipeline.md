---
summary: "How OpenClaw discovers, gates, loads, and registers plugins, and when it rereads plugin metadata"
read_when:
  - Debugging plugin load order or registry state
  - You need to know when OpenClaw reads manifests instead of loading plugin runtime
  - You need to know when plugin file changes take effect
title: "Plugin load pipeline and registry"
sidebarTitle: "Load pipeline and registry"
---

Part of the [Plugin architecture internals](/plugins/architecture-internals) guide.

## Load pipeline

At startup, OpenClaw does roughly this:

1. discover candidate plugin roots
2. read native or compatible bundle manifests and package metadata
3. reject unsafe candidates
4. normalize plugin config (`plugins.enabled`, `allow`, `deny`, `entries`,
   `slots`, `load.paths`)
5. decide enablement for each candidate
6. load enabled native modules
7. call native `register(api)` hooks and collect registrations into the plugin registry
8. expose the registry to commands/runtime surfaces

Registration runs in manifest order. Third-party local TypeScript source loads
through a Jiti fallback, so ship built JavaScript when you can.

Safety gates run **before** runtime execution. Discovery blocks a candidate
when:

- its resolved entry escapes the plugin root
- its path (or its root directory) is world-writable
- for non-bundled plugins, path ownership does not match the current uid (or root)

On Windows, plugin roots can sit beneath directory junctions, including Node
version-manager prefixes. Files must still stay inside the resolved root.

OpenClaw tries to repair world-writable bundled directories with `chmod` before it
checks again. Bundled plugins skip the ownership check.

A blocked plugin appears in diagnostics with a path-safety warning that names the
unsafe path. Correct the permissions or ownership, then retry.

### Manifest-first behavior

OpenClaw reads the manifest before it runs any plugin code. It uses the manifest to:

- identify the plugin
- discover declared channels/skills/config schema or bundle capabilities
- validate `plugins.entries.<id>.config`
- augment Control UI labels/placeholders
- show install/catalog metadata
- read activation and setup descriptors

The runtime module registers actual behavior such as hooks, tools, commands, or
provider flows. The optional `activation` and `setup` blocks are metadata. They do not
replace `register(...)` or `setupEntry`.

OpenClaw uses that metadata to load only the plugins it needs:

- CLI loading narrows to plugins that own the requested primary command
- channel setup/plugin resolution narrows to plugins that own the requested
  channel id
- explicit provider setup/runtime resolution narrows to plugins that own the
  requested provider id
- agent-runtime planning narrows to plugins that declare the selected embedded
  harness runtime id in `activation.onAgentHarnesses`
- startup plugin selection adds plugins whose `activation.onConfigPaths`
  entries are present and enabled in config
- Gateway startup uses `activation.onStartup` for explicit startup imports; plugins
  without startup metadata load only through narrower activation triggers

Plugin policy still applies to every plugin selected this way.

Setup discovery uses `setup.providers` and `setup.cliBackends` to find candidates. It
falls back to `setup-api` for plugins that need setup-time runtime hooks. Rules for
plugin authors:

- `setup.requiresRuntime: false` means the descriptors are complete and no setup
  runtime is loaded. Omitting it keeps the `setup-api` fallback.
- If more than one plugin claims the same setup provider or CLI backend id, setup
  refuses the ambiguous owner.
- Declare every provider and CLI backend that your setup runtime registers.
  Undeclared registrations are rejected with a diagnostic.

### Plugin cache boundary

OpenClaw reads plugin packages, manifests, and discovery paths once, then reuses that
inventory. The inventory covers every configured agent workspace and includes disabled
plugins. OpenClaw does not poll plugin files for changes.

What this means when you develop or operate plugins:

- A running Gateway uses edited, added, or removed plugin files only after an install,
  update, [plugin reload](/cli/plugins#reload), or Gateway restart. A missing file also
  stays missing until then.
- Repairing files with a standalone registry refresh or `openclaw doctor` does not
  prove that a running Gateway uses them. Reload the plugin to be sure.
- `plugins.refresh` applies a new inventory to the running Gateway and returns
  `restartRequired: false`, even when passive config reload is disabled.
- Node keeps a failed native ESM evaluation for the life of the process. Restarting a
  channel account does not repair it. Fix the module, then restart the Gateway.
- Conflicting plugin IDs from different workspaces are rejected.
- A declared provider that fails to load is not replaced by another plugin's hook alias.
- Enablement, trust, credentials, and account health are checked live. They are not
  part of the inventory.

A session opened in another folder still uses its agent's workspace for plugins and
models. That folder is only the working directory.

## Registry model

Loaded plugins do not change core globals. They register into a central plugin registry
(`PluginRegistry` in `src/plugins/registry-types.ts`), which tracks each plugin's
identity, source, origin, status, and diagnostics. It also holds the registrations:
tools, hooks, channels, providers, Gateway RPC handlers, HTTP routes, CLI registrars,
background services, commands, and typed provider families.

Core features read from the registry instead of importing plugin modules directly.
