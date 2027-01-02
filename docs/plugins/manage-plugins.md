---
summary: "Manage OpenClaw plugins from the Control UI or CLI"
read_when:
  - You want to browse, configure, enable, disable, or reload plugins in the Control UI
  - You want quick plugin list, install, update, inspect, or uninstall examples
  - You want to choose a plugin install source
  - You want the right reference for publishing plugin packages
title: "Manage plugins"
sidebarTitle: "Manage plugins"
doc-schema-version: 1
---

Use the Control UI to find, install, configure, enable, reload, and remove plugins. Use
the CLI to update them or install from npm, Git, or local sources. For every flag and
source-selection rule, see [`openclaw plugins`](/cli/plugins).

## Use the Control UI

Open **Plugins** in the Control UI, or `/plugins` under the configured base path, such as
`/openclaw/plugins`.

| Path                                                   | Opens                                                                                                                                          |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `/plugins?category=memory`                             | A category                                                                                                                                     |
| `/plugins?intent=featured`, `/plugins?intent=trending` | A shelf                                                                                                                                        |
| `/plugins/<owner>/<plugin-name>`                       | Catalog details, such as `/plugins/openclaw/linear`                                                                                            |
| `/settings/plugins`                                    | The searchable installed inventory. Its **Advanced** tab has the global loading policy, allow and deny lists, load paths, and capability slots |
| `/settings/plugins/<plugin-id>`                        | One plugin's configuration, effective access, and **Lifecycle** actions (source, version, **Reload**, uninstall)                               |

The filter button beside the settings gear narrows the catalog. Choose one or more capabilities to show plugins that have all of them, or **Official only** for official plugins. The button shows how many filters are active, and **Clear filters** removes them. Featured and Trending are separate shelves, so choosing one turns **Official only** off.

Filters are part of the address, so you can link to them. Use `/plugins?category=web&capabilities=web-fetch` to find web plugins that can fetch pages. Separate capabilities with commas to require all of them, and add `intent=official` for official plugins only. Unknown capabilities are ignored. Results normally continue as you scroll. When a scan pauses with more pages available, choose **Show more** to resume. If the first page times out before returning a cursor, choose **Try again**. If results are incomplete, retry a failed capability check or remove a filter the registry doesn’t support. A card notes when only the published release, not your installed copy, is verified to match.

**Installed plugins** shows up to 12 plugins, starting with those that are enabled or
need attention. Choose **Show all** for the rest.

Bundled plugins need no install and cannot be removed. Some, such as Workboard, are
disabled by default.

Viewing inventory, configuration, and access requires `operator.read`. Configuration,
enable, disable, reload, install, and uninstall require `operator.admin`. Enabling a plugin
adds it to a restrictive `plugins.allow` list if you have one. It does not override
`plugins.deny`; remove that entry first.

Changes apply without a Gateway restart. If an install is saved but the plugin fails to
start, fix the reported problem, then choose **Reload** or run
`openclaw plugins reload <plugin-id>`. Do not reinstall.

**Reload** refreshes the backend plugin and may ask you to review changed capabilities.
**Reload plugin UI** refreshes only browser UI modules. A reload waits up to 20 seconds
for running plugin work. If the work does not finish, the reload fails and the previous
version keeps running.

With externally managed or Nix config you can reload, but not change config or
installations.

The Control UI cannot install from arbitrary npm, git, or local-path sources, or update
packages. Use the CLI for those.

## List and search plugins

```bash
openclaw plugins list
openclaw plugins list --enabled
openclaw plugins list --verbose
openclaw plugins list --json
openclaw plugins search "calendar"
```

```bash
openclaw plugins list --json \
  | jq '.plugins[] | {id, enabled, format, source, dependencyStatus}'
```

`plugins list` does not prove that a running Gateway loaded the plugin. JSON output
includes each plugin's `dependencyStatus` (whether its dependencies resolve on disk).
`plugins search` queries ClawHub and prints an install command for each result.

## Enable and disable plugins

```bash
openclaw plugins enable <plugin-id>
openclaw plugins disable <plugin-id>
```

Bundled model and speech providers and the bundled browser plugin are enabled by default;
others need `enable`.

## Capability consent

Before installing or enabling a third-party plugin, OpenClaw asks you to review its source,
version, artifact integrity, trust information, declared capabilities, dangerous
configuration flags, and the operator grants for hooks, model access, and subagents.

Bundled plugins and verified first-party plugins from OpenClaw's official catalog skip this
review. Local copies, archives, git installs, and custom ClawHub registries still need it.
Skipping the review does not grant OAuth access, operating-system permissions, or tool
approvals.

Interactive CLI commands, onboarding, and setup prompt when consent is needed.
Noninteractive runs cannot approve new capabilities. Review the plugin, then pass the flag:

```bash
openclaw plugins install <package> --accept-capabilities
openclaw plugins update <plugin-id> --accept-capabilities
openclaw plugins enable <plugin-id> --accept-capabilities
```

| Situation                                                                        | Consent                                                                 |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Re-enabling, with capabilities and recorded integrity unchanged                  | Reuses the earlier acceptance                                           |
| Updating an enabled plugin that declares more capabilities                       | Asks again. Declining keeps the previous version enabled                |
| Updating a disabled plugin                                                       | Stays disabled; asks when you enable it                                 |
| Reinstalling after uninstall                                                     | Enables the plugin; asks unless an acceptance can be reused             |
| Installing over a disabled plugin                                                | Stays disabled; run `openclaw plugins enable <plugin-id>`               |
| Source without recorded integrity, such as a local path                          | Asks on every install                                                   |
| Repairing a missing or damaged artifact                                          | Asks again                                                              |
| Third-party plugin already enabled before consent existed                        | Keeps working; disabling and re-enabling it asks                        |
| `openclaw plugins install --link <path>`                                         | Asks, unlike a bare `plugins.load.paths` entry                          |
| Plugin loaded from a workspace or `plugins.load.paths` without an install record | Cannot store an acceptance; the Control UI still shows its capabilities |

`doctor --fix` and `--yes` do not approve capabilities. For noninteractive repair, install
the plugin with `--accept-capabilities`, then rerun doctor.

Linking does not grant trust for hook agent turns or Gateway scope elevation.

### Install from chat

When you ask to install a plugin, the agent shows a [card in Control UI chat](/web/control-ui/chat#clawhub-recommendation-cards).
In Telegram and other channels, it links to the plugin in the Control UI. If there is no public
Control UI address, open **Plugins** and look up the package there. If the Control UI is disabled,
an operator can run `openclaw plugins install clawhub:@scope/name` with the exact package.
Review the source and capabilities before installing. Conversation access is a separate setting.

The optional `/plugins` commands are separate from asking your agent. If enabled and authorized,
review the command's reply before rerunning it with the consent flag:

```text
/plugins install <package> --accept-capabilities
/plugins install npm:<package> --force --accept-capabilities
/plugins enable <plugin-id> --accept-capabilities
```

## Install plugins

```bash
# Search ClawHub for plugin packages.
openclaw plugins search "calendar"

# Install from ClawHub.
openclaw plugins install <package>
openclaw plugins install <package>@1.2.3
openclaw plugins install <package>@beta

# Install from npm.
openclaw plugins install npm:<package>
openclaw plugins install npm:@scope/openclaw-plugin@1.2.3
openclaw plugins install npm:@openclaw/codex

# Install from a local npm-pack artifact.
openclaw plugins install npm-pack:<path.tgz>

# Install from git or a local development checkout.
openclaw plugins install git:github.com/acme/openclaw-plugin@v1.0.0
openclaw plugins install ./my-plugin
openclaw plugins install --link ./my-plugin
```

Package specs, including `@openclaw/*`, install from ClawHub by default. Only a bare plugin
id without a version or tag can select a bundled copy or official catalog entry. Use
`clawhub:`, `npm:`, `git:`, or `npm-pack:` to choose the source.

ClawHub packages and OpenClaw's bundled and official catalog packages are trusted. Other npm,
git, local, `npm-pack:`, and marketplace sources need `--force` in noninteractive installs,
after you review and trust the source.

`--force` also overwrites an existing install target. For routine upgrades, use
`openclaw plugins update`. With `--link`, `--force` only confirms the source; the linked
directory is not copied or overwritten.

If a new plugin needs configuration, OpenClaw installs it disabled. Set
`plugins.entries.<id>.config`, then run `openclaw plugins enable <id>`. If an existing config
entry is invalid, the install fails without rewriting it.

A plugin that is ready to use becomes the default for the tools it serves when you install it
from the Control UI, or with `openclaw plugins install` while the Gateway is running: web
search, the `web_fetch` fallback, image, video, and music generation, and text-to-speech. The
install result names what it replaced and how to switch back, or why a default was left
alone. For these installs outside chat, a default that several agents share changes only if
the provider is ready for all of them; an install from a chat card checks only that
conversation's agent. The `/plugins install` chat command and installs made while the Gateway
is stopped leave defaults unchanged.

A package can contain several plugins. It is installed once, each ready child is enabled, and
children you disabled stay disabled. Control each child through `plugins.entries.<child-id>`,
allow/deny lists, channel config, load paths, and the `memory` and `contextEngine` slots.

<a id="restart-and-inspect" />

## Apply changes and inspect

| Change                                                                              | When it applies                                                                                                                                              |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Control UI actions and Gateway plugin RPCs                                          | Immediately, without a Gateway restart                                                                                                                       |
| CLI install, enable, disable, uninstall, update                                     | Immediately if a local Gateway is running, otherwise at its next start                                                                                       |
| Plugin configuration saved in the Control UI, `openclaw config`, or `openclaw.json` | Automatically in the default `hybrid` reload mode. Some plugins declare that they need a restart; see [Config hot reload](/gateway/configuration/hot-reload) |
| Source or manifest edits                                                            | After `openclaw plugins reload <plugin-id>`                                                                                                                  |

To check what a plugin registered:

```bash
openclaw plugins inspect <plugin-id> --runtime --json
```

Plain `inspect` and `list` read only the manifest, config, and registry.

For API clients, `plugins.reload` takes `plugins: [{ pluginId }]` with one or more targets, and
`plugins.refresh` refreshes the inventory. See [Plugin management RPCs](/gateway/protocol).

To load updated code of a bundled plugin, rebuild it and restart the Gateway; the reload reports
`restartRequired: true`. See
[Development: reload edited bundled code](/cli/plugins/uninstall-and-update#development-reload-edited-bundled-code).

Disabling a plugin removes its capabilities and stops its services. If the result includes cleanup
warnings and leftovers cause problems, restart the Gateway.

## Manage plugins from an agent conversation

The owner-only `plugins` tool can list, inspect, search, enable, disable, uninstall, and reload
plugins. Its `reviewOfficialSource` action identifies the source of an official plugin for you
to review. It does not install the plugin. Replace saved `plugins` tool `install` calls with a
[request in chat](#install-from-chat).
For a pinned ClawHub release, run `openclaw plugins install clawhub:@scope/name@1.2.3` yourself,
using the exact reviewed package and version. Local, npm, Git, and archive sources also need the CLI.

- After editing an installed local TypeScript plugin, use `reload` with its plugin ID. When the
  current turn uses that plugin, use `reloadAndResume`, which resumes the same conversation after
  the reload.
- The tool does not enable a workspace plugin (`<workspace>/.openclaw/extensions`) when
  [delegated changes](/gateway/permission-modes#delegated-setup-and-repair) are refused for a
  `guarded`, `workspace`, or `read-only` mode or a restricted exec policy. Run
  `openclaw plugins enable <plugin-id>` yourself.
- If activation fails after an install is saved, retry activation instead of reinstalling.

| Runtime                                                    | When changed tools become available                                                            |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Embedded                                                   | Before the next model request, once running code programs finish                               |
| Managed Codex                                              | In the same conversation, on a new native thread. Background terminals of the stopped turn end |
| Imported or supervised native sessions, and other runtimes | In a new managed conversation                                                                  |

## Update plugins

```bash
openclaw plugins update <plugin-id>
openclaw plugins update <npm-package-or-spec>
openclaw plugins update --all
openclaw plugins update <plugin-id> --dry-run
```

Run `openclaw plugins update --all --dry-run` to preview which versions OpenClaw would install.
For a multi-plugin package, any child ID updates the whole package.

If OpenClaw cannot identify one package owner, update and uninstall stop without changing anything.
Run `openclaw plugins registry --refresh`, check `openclaw plugins doctor`, and use
`openclaw doctor --fix` for repairable index state. If that does not help, reinstall the package.

When you update by plugin ID or with `--all`, OpenClaw can return official plugins to automatic updates.
On the stable channel, this includes official `@openclaw/` npm plugins tagged `@beta` or pinned to
an OpenClaw release version at or below your installed OpenClaw version.

Third-party plugins keep their saved version or tag. When a newer default release is available,
OpenClaw shows the command to replace the pin.

To return an exact-pinned ClawHub plugin to the default release line:

```bash
openclaw plugins install clawhub:<package> --force --no-enable
```

For npm installs, pass a package spec to switch the tracked version. Without a tag, it returns to the
registry's default release line:

```bash
openclaw plugins update @scope/openclaw-plugin@beta
openclaw plugins update @scope/openclaw-plugin
```

An install or update that is killed partway can leave a hidden `.openclaw-install-stage-*` folder
next to your plugins or hooks. A running Gateway removes it once it is more than 24 hours old.

See [Which version an update installs](/cli/plugins/uninstall-and-update#resolving-plugin-id-vs-npm-spec) for channel and pinning rules.

## Uninstall plugins

```bash
openclaw plugins uninstall <plugin-id> --dry-run
openclaw plugins uninstall <plugin-id>
openclaw plugins uninstall <plugin-id> --keep-files
```

Uninstall removes the install record and the settings of every plugin in the package: config, allow/deny
lists, memory/context slots, linked `plugins.load.paths`, and channel config. It also removes the managed
install directory unless you pass `--keep-files`. The preview lists every sibling that will be removed.

OpenClaw keeps an `enabled: false` marker for each removed plugin so startup repair does not reinstall it.
Enabling the plugin again replaces the marker.

Before uninstalling:

- Check which agents use the plugin. Plugins installed by Template Add are shared; deleting an agent does
  not remove them, and removing the plugin can break other agents.
- If the plugin provides your default model, the Control UI warns you. Choose **Choose another model** to
  keep the plugin and open **Models**, or **Remove** to uninstall it. Your saved model selection does not
  change, and no replacement is chosen.

In Nix mode (`OPENCLAW_NIX_MODE=1`), plugin install, update, uninstall, enable, and disable are unavailable.
Manage plugins in the Nix source.

## Choose a source

| Source      | Use when                                                                    | Example                                                        |
| ----------- | --------------------------------------------------------------------------- | -------------------------------------------------------------- |
| ClawHub     | You want OpenClaw-native discovery, scan summaries, versions, and hints     | `openclaw plugins install <package>`                           |
| git         | You want a branch, tag, or commit from a repository                         | `openclaw plugins install git:github.com/<owner>/<repo>@<ref>` |
| local path  | You are developing or testing a plugin on the same machine                  | `openclaw plugins install --link ./my-plugin`                  |
| marketplace | You are installing a Claude-compatible marketplace plugin                   | `openclaw plugins install <plugin> --marketplace <source>`     |
| npm pack    | You are proving a local package artifact through npm install semantics      | `openclaw plugins install npm-pack:<path.tgz>`                 |
| npmjs.com   | You already ship JavaScript packages or need npm dist-tags/private registry | `openclaw plugins install npm:@acme/openclaw-plugin`           |

A managed local install must be a plugin directory or archive. Put standalone plugin files in
`plugins.load.paths`.

## Publish plugins

Publish to ClawHub so users can find your plugin's metadata, versions, and scan results:

```bash
npm i -g clawhub
clawhub login
clawhub package publish your-org/your-plugin --dry-run
clawhub package publish your-org/your-plugin
clawhub package publish your-org/your-plugin@v1.0.0
```

Native npm plugins must ship `openclaw.plugin.json` and `package.json` metadata:

```json package.json
{
  "name": "@acme/openclaw-plugin",
  "version": "1.0.0",
  "type": "module",
  "openclaw": {
    "extensions": ["./dist/index.js"]
  }
}
```

```bash
npm publish --access public
openclaw plugins install npm:@acme/openclaw-plugin
openclaw plugins install npm:@acme/openclaw-plugin@beta
openclaw plugins install npm:@acme/openclaw-plugin@1.0.0
```

For the full contract, see [ClawHub publishing](/clawhub/publishing),
[Building plugins](/plugins/building-plugins), and [Plugin manifest](/plugins/manifest).

## Related

- [Plugins](/tools/plugin) - install, configure, reload, and troubleshoot
- [Install plugins](/cli/plugins/install) - source selection and flags
- [Community plugins](/plugins/community) - public discovery and ClawHub publishing
- [ClawHub](/clawhub/cli) - registry CLI operations
