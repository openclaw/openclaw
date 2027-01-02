---
summary: "Remove plugins, update them, choose their release line, and reload edited plugins"
title: "Uninstall and update plugins"
read_when:
  - You want to remove a plugin and know exactly what uninstall touches
  - You want to update a plugin and understand pin, channel, and integrity rules
  - You want to reload an edited plugin without restarting the Gateway
---

Remove or update installed plugins, or reload one that you edited.

## Uninstall

```bash
openclaw plugins uninstall <ids...>
openclaw plugins uninstall <ids...> --dry-run
openclaw plugins uninstall <ids...> --keep-files
openclaw plugins uninstall <ids...> --force
```

The command shows what it will remove and asks you to confirm.

| Flag           | Effect                                                          |
| -------------- | --------------------------------------------------------------- |
| `--dry-run`    | Show what would be removed and stop.                            |
| `--keep-files` | Keep the plugin's files. `--keep-config` is a deprecated alias. |
| `--force`      | Do not ask. Required without a terminal.                        |

Uninstall removes:

- the plugin's config and its `plugins.allow` and `plugins.deny` entries. For a channel plugin this includes the channel's `channels.<channel-id>` section, such as account settings and allowlists; reinstalling the plugin does not restore it
- its install record and the `plugins.load.paths` entry that points to it
- its installed files, unless you linked them or pass `--keep-files`
- saved OAuth sign-ins for the plugin's MCP servers

It leaves `enabled: false` for the plugin so that startup does not reinstall it. A memory or context-engine
plugin is replaced by the default (`memory-core` or `legacy`). If one package contains several plugins,
they are all removed together.

If an uninstall fails partway, the plugin stays disabled. Fix the reported problem and run it again.

If the command cannot tell which package owns a plugin, run `openclaw plugins registry --refresh` and
`openclaw doctor --fix`. If that does not help, reinstall the package and then uninstall it.

## Update

Stop the Gateway before you update. `--dry-run` works while it runs.

```bash
openclaw plugins update <ids-or-npm-specs...>
openclaw plugins update --all
openclaw plugins update --all --dry-run
```

If you installed a copy using a plain directory or archive path, `plugins update` skips it.
Review the updated files, then run `openclaw plugins install <path> --force` to replace the copy.

For plugins and hook packs that support updates, OpenClaw uses the original install source. Changes
load at the next Gateway start. If one package fails, the others still update.

| Situation                                   | What happens                                                                                                                            |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| The plugin comes from `plugins.load.paths`  | It is skipped with a `plugin-operator-managed` warning. Update it at its source, or remove the path.                                    |
| The plugin's local source is gone           | It is skipped. Remove it with `openclaw plugins uninstall <id>`.                                                                        |
| The plugin must change your config or data  | Config changes are applied with a backup. For data changes, the command stops and tells you to run `openclaw doctor --fix`.             |
| Another process is using the plugin's files | The old files are restored. Stop the Gateway and that process, then retry. If the error names a backup path, keep it until you recover. |

<a id="resolving-plugin-id-vs-npm-spec" />
<a id="beta-channel-updates" />

### Which version an update installs

| Plugin                            | Version                                                                                                                                         |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Official, stable channel          | The release that matches your OpenClaw version, or `latest` if there is none. Saved tags such as `@beta` and older pins move back to this line. |
| On the beta channel               | The newer of the package's `beta` and `latest` releases that works with your OpenClaw version.                                                  |
| Third-party, or with a custom tag | The version or tag you installed with.                                                                                                          |

If this selects the `latest` release of a ClawHub code plugin and that release needs a newer OpenClaw, you
get the newest stable ClawPack release that works, and a warning names the skipped one. On the beta
channel, the same applies to the `beta` release, and older beta releases count too. It is never older
than your installed version, or than your OpenClaw version for a saved tag that moved back to the stable
line. If no release qualifies, or the update selects a fixed version or another tag, the plugin stays as it
is and the update reports the compatibility error. The same applies to client bundles.

To choose another version of an npm plugin, name it. OpenClaw remembers your choice:

```bash
openclaw plugins update @acme/demo@1.2.3
openclaw plugins update @acme/demo          # back to the default release
```

Exception: if OpenClaw replaces a plugin version, updates move you to the newer one, even if you chose the
old one.

For a ClawHub plugin, use `openclaw plugins install clawhub:<package> --force --no-enable`.

<a id="existing-plugin-source-choices" />

An update never switches between npm and ClawHub. To switch, run
`openclaw plugins install npm:<package> --force`. The two registries can publish at different times, so
the newest version can differ.

### Version checks and integrity drift

If an npm plugin is already up to date, `plugins update` can still repair missing required dependencies
without changing the plugin version.

If a published npm version no longer matches the checksum from your install, `plugins update` shows
both hashes and asks before it continues. Automated updates refuse it.

### --acknowledge-install-policy-warning on update

This works as it does for [install](/cli/plugins/install#acknowledge-install-policy-warning).

### ClawHub security audit on update

Community plugins are checked again before the new version downloads. See
[ClawHub security audit](/cli/plugins/install#clawhub-security-audit).

## Reload

After you edit a plugin, load the new code without restarting the Gateway:

```bash
openclaw plugins reload <ids...>
openclaw plugins reload <ids...> --wait
openclaw plugins reload <ids...> --json
```

| Flag                    | Effect                                                                                                         |
| ----------------------- | -------------------------------------------------------------------------------------------------------------- |
| `--wait`                | Wait up to ten minutes for active work to finish. New agent runs also wait, and scheduled work can be delayed. |
| `--json`                | Return `pluginIds`, `restartRequired`, and details of what was loaded. Never asks for consent.                 |
| `--accept-capabilities` | Accept changed capabilities after you review them.                                                             |

The Gateway must be running. You can reload up to 64 plugins at once. Rebuild first if the plugin runs from
compiled output.

- **Busy plugins:** without `--wait`, the default ordinary drain allows 20 seconds for the plugin's work to finish. If that is not enough, the old version keeps running. Retry later or use `--wait`. With several plugins, the ready ones reload and the busy ones are listed in the warnings.
- **Running turns:** plugins that declare `reload.turnHandover` can switch embedded turns at their next model step. Native Codex can hand over after a nonterminal tool response; finished replies are not reopened. See [Reload-safe plugins](/plugins/sdk-runtime#reload-safe-plugins).
- **From an agent:** do not use `--wait` in a turn that uses the plugin, because each waits for the other. Agents use the `plugins` tool with `action: "reloadAndResume"` and `pluginId`.
- **Bundled plugins:** reload returns `restartRequired: true`. Restart the Gateway to load new bundled code.
- **OpenClaw or SDK changes:** these also need a Gateway restart.
- **A plugin that failed at startup:** repair its files, then reload it.

`openclaw status` shows a pending reload and why new runs are waiting (`pluginReload` in JSON). If a reload
fails, read the error: it says whether the new version is active.

Reload does not change your config, so it also works with `OPENCLAW_CONFIG_READONLY=1` and in Nix mode
(`OPENCLAW_NIX_MODE=1`).

### Development: reload edited bundled code

When you work on a bundled plugin in a source checkout, start the Gateway with
`OPENCLAW_DEV_RELOAD_BUNDLED_PLUGINS=1`. Then `openclaw plugins reload <id>` loads the edited code and
returns `restartRequired: false`.

This is for development only. Code shared with OpenClaw itself still needs a restart, each reload uses
more memory until the Gateway restarts, and standalone executables ignore the variable.

### Inspect retained references

To see what keeps a plugin busy, use an administrator connection:

```bash
openclaw gateway call plugins.inspect --params '{"pluginId":"example-plugin"}' --json
```

`runtimeRetention` lists up to 64 current holders with their kind, reason, age, and agent, session, or run
when known. `omitted` counts the rest. `custody` entries do not block a reload. A holder is not proof of a
leak.

## Related

- [Install plugins](/cli/plugins/install)
- [Inspect and diagnose plugins](/cli/plugins/inspect-and-diagnose)
- [Plugins CLI](/cli/plugins)
