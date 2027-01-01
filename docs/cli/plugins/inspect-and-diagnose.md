---
summary: "`plugins inspect`, `plugins doctor`, and `plugins registry` for plugin details, load failures, and registry repair"
title: "Inspect and diagnose plugins"
read_when:
  - You want a plugin's identity, capabilities, hooks, or runtime registrations
  - You are debugging a plugin load failure or a stale plugin registry
---

See what a plugin declares and registers, and find out why it does not load.

## Inspect

```bash
openclaw plugins inspect <id>
openclaw plugins inspect <id> --runtime
openclaw plugins inspect <id> --json
openclaw plugins inspect --all
```

`inspect` shows a plugin's identity, status, source, declared capabilities, policy, and diagnostics. It
does not run the plugin. `info` is an alias. `<id>` can be a plugin id or its display name.

Use `--runtime` to load the plugin and list its hooks, tools, commands, services, Gateway methods, and
HTTP routes. `CLI status: loaded` means that this command could load it, not that the Gateway has. In
JSON, `gatewayRuntime` shows the running Gateway's status, or `null` when it is not available.

If `--runtime` lists a command under `cliCommands`, run it at that path, for example
`openclaw demo-git ping`.

To review a plugin before you enable it, check `contracts` in the JSON output, such as
`contracts.agentToolResultMiddleware` and `contracts.trustedToolPolicies`.

Each plugin has a shape:

| Shape               | Meaning                                                           |
| ------------------- | ----------------------------------------------------------------- |
| `plain-capability`  | exactly one capability type (e.g. a provider-only plugin)         |
| `hybrid-capability` | more than one capability type (e.g. text + speech + images)       |
| `hook-only`         | only hooks, no capabilities, tools, commands, services, or routes |
| `non-capability`    | tools/commands/services but no capabilities                       |

See [Plugin shapes](/plugins/architecture#plugin-shapes).

## Doctor

```bash
openclaw plugins doctor
openclaw plugins doctor --json
```

`plugins doctor` reports load errors, manifest problems, compatibility notices, and config that points
to missing plugins. It does not check the running Gateway: use [`openclaw health`](/cli/health) for that.

### Doctor priorities and repair steps

| Problem                                    | What to do                                                                                                                                                                                                                                                            |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A plugin fails to load                     | Run `openclaw plugins inspect <id> --runtime` and fix the path, ownership, dependency, or install it names. Keep the plugin's config.                                                                                                                                 |
| `sdk-incompatible`, or an SDK import error | The plugin does not match this OpenClaw version. Stop the Gateway, run `openclaw plugins update <id>`, then start it again (see [Update](/cli/plugins/uninstall-and-update#update)). If the error names a nested SDK and an update does not help, contact the author. |
| `present but blocked`                      | A path-safety check blocked the plugin. Fix the ownership or world-writable permissions named in the diagnostic. Do not remove `plugins.entries.<id>` or `plugins.allow`.                                                                                             |
| Unfinished data migration                  | Stop the Gateway, run `openclaw doctor --fix`, and start the Gateway again.                                                                                                                                                                                           |
| Missing `register` or `activate` export    | Rerun with `OPENCLAW_PLUGIN_LOAD_DEBUG=1` to see what the module exports.                                                                                                                                                                                             |
| Legacy compatibility notice                | Not urgent. Update or replace the plugin.                                                                                                                                                                                                                             |
| Version mismatch                           | Run the update command that Doctor prints before you restart the Gateway. If it prints none, no compatible release exists yet: keep the current version.                                                                                                              |

## Registry

```bash
openclaw plugins registry
openclaw plugins registry --refresh
openclaw plugins registry --json
```

The registry is OpenClaw's saved list of installed plugins and their metadata. `plugins registry` shows
whether it is present, current, or stale, and lists the differences. In JSON, see `differences` and
`refreshReasons`.

Use `--refresh` to rebuild it. Stop the Gateway first. This repairs saved metadata; it does not
activate plugins. If the refresh fails because plugin files keep changing, stop those updates and run it
again.

`openclaw doctor --fix` also removes stale `@openclaw/*` packages that hide a bundled plugin, and
repairs plugin links to the host `openclaw` package.

## Related

- [Plugins CLI](/cli/plugins)
- [Doctor](/cli/doctor)
- [Plugin system](/tools/plugin)
