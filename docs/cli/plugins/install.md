---
summary: "Install plugins from ClawHub, npm, git, local paths, archives, and marketplaces, and enable them"
title: "Install plugins"
read_when:
  - You want to install a plugin from ClawHub, npm, git, a local path, or a marketplace
  - You need the rules behind `--force`, `--pin`, or an install-policy warning
---

Install a plugin with `openclaw plugins install`, and turn it on or off.

## Install

```bash
openclaw plugins search "calendar"                           # search ClawHub
openclaw plugins install <package>                           # from ClawHub
openclaw plugins install discord                             # official plugin id
```

When you install a new version on a running Gateway, a busy plugin keeps serving until its work
finishes. **Waiting** means the update is saved. Check the installed and running versions on the
Plugins page or with `openclaw plugins inspect <id> --runtime`. The newest saved update applies
automatically. Disabling the plugin cancels activation. A Gateway restart loads the saved version.
With automatic reload off, **Manual** means the update is saved but will not activate on its own.
After active work finishes, run `openclaw plugins reload <id> --wait` or restart the Gateway.

If activation fails, the Gateway tries to restart the previous version. It can be briefly unavailable
and repeat startup actions. Check its status before retrying with `openclaw plugins reload <id>`.

<Warning>
A plugin runs code on your Gateway host. Install only what you trust, and prefer a fixed version.
</Warning>

| Flag                                   | Effect                                                                                                             |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `--force`                              | Confirm a source other than ClawHub, or replace an installed plugin.                                               |
| `--pin`                                | Save the exact npm version. npm installs only.                                                                     |
| `--no-enable`                          | Install without enabling. An enabled plugin stays enabled. Not for hook packs.                                     |
| `--accept-capabilities`                | Accept the capabilities the plugin declares. See [Capability consent](/plugins/manage-plugins#capability-consent). |
| `--acknowledge-install-policy-warning` | Accept install-policy warnings for this command.                                                                   |
| `--link`, `-l`                         | Use a local directory in place instead of copying it.                                                              |
| `--bundled`                            | Use the copy that ships with OpenClaw.                                                                             |
| `--marketplace <source>`               | Install from this marketplace.                                                                                     |

`plugins search` finds plugins only. Use `openclaw skills search` for skills. `--limit` defaults to 20
(maximum 100).

If a plugin needs configuration, it is installed disabled. Set `plugins.entries.<id>.config`, then run
`openclaw plugins enable <id>`.

Bundled plugins and verified official plugins need no capability consent. Local copies do, even when
they have an official name.

### Sources and locators

| Form                                            | Installs                                                                                                    |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `<plugin-id>`, for example `discord`            | The bundled or official plugin with that id, or else the ClawHub package. A local file with that name wins. |
| `<package>`, `@scope/plugin`, `<package>@1.2.3` | A ClawHub package. A missing package is an error; npm is not tried.                                         |
| `clawhub:<package>`                             | ClawHub, explicitly.                                                                                        |
| `npm:<package>`                                 | npm.                                                                                                        |
| `npm-pack:<path.tgz>`                           | A local tarball made with `npm pack`.                                                                       |
| `git:<repo>[@<ref>]`                            | A git repository.                                                                                           |
| `<path>`                                        | A local directory or archive. Use `./@scope/plugin` or `file:./name` when the name looks like a package.    |
| `<plugin>@<marketplace>`                        | A marketplace plugin.                                                                                       |

Local files must be on the Gateway host.

Without a version, an official plugin gets the release that matches your OpenClaw version and update
channel. If that release needs a newer OpenClaw, upgrade OpenClaw or choose an older plugin version. A
specific version or tag such as `@beta` stays fixed for later updates.

Official packages are also on npm: see the [plugin inventory](/plugins/plugin-inventory). For
setup-time testing, see [Plugin install overrides](/plugins/install-overrides).

A channel that needs an official plugin does not start from a local copy in `plugins.load.paths`.
`openclaw update status` names the problem. Install the official package, remove the path from
`plugins.load.paths`, and restart the channel.

### Config includes and invalid-config repair

Plugin commands can write to a single-file `$include` that owns the `plugins` section or the plugin's
entry. Root includes, include arrays, includes with sibling keys, and nested includes are refused. See
[Config includes](/gateway/configuration).

If your config is invalid, the install stops. Run `openclaw doctor --fix` first.

### --force confirmation and reinstall vs update

ClawHub and OpenClaw's own catalog are trusted sources. For npm, git, a local path, an archive, or a
marketplace, the command asks you to confirm. In a script, pass `--force` after you review the source.

`--force` also replaces an installed plugin, and keeps it disabled if it was disabled. For a normal
upgrade, use [`openclaw plugins update`](/cli/plugins/uninstall-and-update#update) instead.

`--force` does not skip capability consent, `security.installPolicy`, or other safety checks.

If a plugin is reported as **install incomplete**, reinstall it with the command that Doctor prints:
`openclaw plugins install npm:<package-selector> --force`. If a failed install reports a backup or
quarantine path, keep those files until the plugin works again.

### --pin scope

`--pin` works for npm only. For git, put the ref in the source, for example
`git:github.com/acme/plugin@v1.2.3`.

Official plugins pinned to a version no newer than OpenClaw can return to automatic updates. See
[Which version an update installs](/cli/plugins/uninstall-and-update#resolving-plugin-id-vs-npm-spec).

### --acknowledge-install-policy-warning

If your `security.installPolicy` returns `warn`, the command shows the reason and asks you to type the
plugin name. In a script, review the warning and pass `--acknowledge-install-policy-warning`. In the
Control UI, choose **Install anyway**. Gateway API clients send `acknowledgeInstallPolicyWarning: true`.

If the warning text is longer than 4,000 characters, the install stops. Shorten the policy output.
Nothing overrides a `block` result.

`--dangerously-force-unsafe-install` is deprecated and does nothing.

### ClawHub security audit

Before a community plugin downloads, OpenClaw prints its ClawHub audit result and a link. A Review
result does not stop the install. A blocked release cannot be installed. If ClawHub blocked your own
plugin, see [ClawHub publishing](/clawhub/publishing).

### Hook packs and npm specs

`plugins install` also installs hook packs. Manage them with `openclaw hooks`.

```bash
openclaw plugins install npm:openclaw-codex-app-server
openclaw plugins install npm:@openclaw/discord@2026.5.20 --pin
```

- Use a package name with an optional exact version or tag. Version ranges and URLs are rejected.
- Dependency install scripts do not run (`--ignore-scripts`).
- Set your registry in the user or global npm config, or in environment variables. A project `.npmrc` is not used.
- Without a version, you get the newest stable release that works with your OpenClaw version. For a prerelease, ask for one, such as `@beta` or `@1.2.3-beta.4`.

### Git repositories

```bash
openclaw plugins install git:github.com/<owner>/<repo>@<ref>
openclaw plugins install git:./my-plugin --force
```

Accepted forms: `git:github.com/owner/repo`, `git:owner/repo`, `https://`, `ssh://`, `git://`,
`file://`, and `git@host:owner/repo.git`. Add `@<ref>` or `#<ref>` for a branch, tag, or commit. If the
tag contains `@`, use `#`: `'git:./demo#demo@1.2.3'`.

After you install, run `openclaw plugins inspect <id> --runtime --json` to see what the plugin registers.

A Git plugin does not get official-plugin trust, even with a pinned commit. If its link to OpenClaw
breaks after you switch releases, run `openclaw doctor --fix` and restart the Gateway.

### Archives

Supported: `.zip`, `.tgz`, `.tar.gz`, and `.tar`. A native plugin archive must have
`openclaw.plugin.json` at its root. ZIP files with names that differ only by case are rejected.

For a tarball made with `npm pack`, use `npm-pack:<path.tgz>` so that its dependencies are installed.

### Marketplace shorthand

If the marketplace is registered with Claude (`~/.claude/plugins/known_marketplaces.json`), use its name:

```bash
openclaw plugins marketplace list <marketplace-name>
openclaw plugins install <plugin-name>@<marketplace-name>
```

Plugin names are case-sensitive.

<a id="marketplace-sources" />
<a id="remote-marketplace-rules" />

Otherwise pass `--marketplace` with a registered name, a local marketplace directory or
`marketplace.json`, a GitHub `owner/repo` or URL, or a git URL:

```bash
openclaw plugins install <plugin-name> --marketplace <owner/repo>
openclaw plugins install <plugin-name> --marketplace ./my-marketplace
```

A remote marketplace can only offer plugins stored inside its own repository.

### Local paths and bundle formats

OpenClaw detects the format of a local directory or archive:

- native OpenClaw plugins (`openclaw.plugin.json`)
- Agent Plugins bundles (root `plugin.json` declaring the [Agent Plugins](https://agent-plugins.org) `$schema`)
- Codex-compatible bundles (`.codex-plugin/plugin.json`)
- Claude-compatible bundles (`.claude-plugin/plugin.json`, or the default Claude component layout)
- Cursor-compatible bundles (`.cursor-plugin/plugin.json`)

Not every bundle feature works in OpenClaw. See [Plugin bundles](/plugins/bundles).

A single `.js`, `.mjs`, `.cjs`, or `.ts` file cannot be installed. Add it to `plugins.load.paths`.

To develop a plugin in place, link it. This adds the directory to `plugins.load.paths`:

```bash
openclaw plugins install -l ./my-plugin
```

`--link` needs an existing local directory, and does not work with `--marketplace` or `git:`.

A plugin found in a workspace's `.openclaw/extensions` directory does not run until you enable it. See
[Configure plugin policy](/tools/plugin#configure-plugin-policy) and the
[Configuration reference](/gateway/config-extensions#plugins).

## Enable installed plugins

```bash
openclaw plugins enable codex cua-computer
openclaw plugins enable <ids...> --accept-capabilities
openclaw plugins disable <ids...>
```

Both commands handle the ids in order and stop at the first failure. Earlier changes stay.

`enable` does not override `plugins.deny` or globally disabled plugins. A restrictive
`plugins.allow` also blocks it, except that explicitly enabling ClickClack adds
`clickclack` to the list.
Change that config first.

## Related

- [Manage plugins](/plugins/manage-plugins)
- [Uninstall and update plugins](/cli/plugins/uninstall-and-update)
- [Plugins CLI](/cli/plugins)
