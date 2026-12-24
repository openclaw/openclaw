---
summary: "List, inspect, enable, and install internal hooks with `openclaw hooks`"
read_when:
  - You want to inspect internal hooks on a local or remote Gateway
  - You want to enable or disable a hook in local config
  - You need hook command flags or JSON report fields
title: "Hooks CLI"
doc-schema-version: 1
---

# `openclaw hooks`

Inspect and configure [internal hooks](/automation/hooks), which run on command,
message, session, and Gateway events. For HTTP webhooks, see
[Webhooks](/automation/cron-jobs#webhooks). For hooks in plugin code, see
[Plugin hooks](/plugins/hooks).

## Target and scope

`list`, `info`, and `check` ask the selected Gateway. A remote Gateway, or one set with `OPENCLAW_GATEWAY_URL`, that cannot
be reached is an error. An unreachable local Gateway falls back to the hooks on this
computer.

`enable`, `disable`, `install`, and `update` always change this computer. To change
a remote Gateway, run them on its host.

With several agents, use `--agent <id>` to choose the workspace to inspect. It does
not limit a hook to that agent. See
[Local, remote, and agent scope](/automation/hooks#local-remote-and-agent-scope).

Changes take effect immediately in the default `hybrid`
[reload mode](/gateway/configuration#reload-modes). With `off`, restart the Gateway.
Always restart after you edit hook files or update hook code.

## List hooks

```bash
openclaw hooks list
openclaw hooks list --eligible --verbose
```

`openclaw hooks` alone does the same.

| Option          | Meaning                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------- |
| `--agent <id>`  | Workspace to inspect.                                                                     |
| `--eligible`    | Only hooks that are enabled, have their requirements met, and declare at least one event. |
| `--json`        | Print JSON.                                                                               |
| `-v, --verbose` | Add a Missing column.                                                                     |

<Note>
`ready` means that a hook can load, not that it runs. A bundled hook can be ready while internal hooks are turned off. Enable the hook and [check that it does its job](/automation/hooks#quick-start).
</Note>

If two hooks have the same name, see
[Hook discovery](/automation/hooks/configuration#hook-discovery).

### List JSON

The root object contains `workspaceDir`, `managedHooksDir`, and `hooks`. Each hook
has:

| Fields                                                                              | Meaning                                                                                                       |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `name`, `description`, `source`, `pluginId`, `emoji`, `homepage`, `managedByPlugin` | Identity.                                                                                                     |
| `enabledByConfig`, `requirementsSatisfied`, `loadable`                              | Status. `eligible` equals `loadable`; `disabled` is the opposite of `enabledByConfig`.                        |
| `blockedReason`                                                                     | `disabled in config`, `workspace hook (disabled by default)`, `missing requirements`, or `no events defined`. |
| `events`, `unknownEvents`                                                           | Declared events. Unknown events are a warning only.                                                           |
| `missing`                                                                           | Missing `bins`, `anyBins`, `env`, `config`, and `os`.                                                         |

## Get hook info

```bash
openclaw hooks info <name> [--agent <id>] [--json]
```

Shows the hook's files, events, requirements, and why it is blocked. `<name>` can
be the hook name or its `hookKey`. If the name is missing or matches several hooks,
the command exits with code 1 and lists the candidates.

JSON adds `filePath`, `baseDir`, `handlerPath`, `hookKey`, `always`, `requirements`,
`configChecks` (`path`, `satisfied`), and `install` (`id`, `kind`, `label`, `bins`).

## Check eligibility

```bash
openclaw hooks check [--agent <id>] [--json]
```

Counts ready and blocked hooks and gives the reasons. The exit code is `0` even
when hooks are blocked, so scripts must read the JSON: `total`, `eligible`,
`notEligible`, and `hooks` with an `eligible` list and a `notEligible` list of
`{ name, blockedReason?, missing }`.

## Enable a hook

```bash
openclaw hooks enable <name> [--agent <id>] [--json]
```

Turns on internal hooks and this hook in the local config
(`hooks.internal.enabled` and `hooks.internal.entries.<hookKey>.enabled`). The
setting applies to every agent, even with `--agent`.

It fails when the hook is missing, belongs to a plugin, or has unmet requirements.
Enabling a named hook can limit which other hooks load; see
[Configuration](/automation/hooks/configuration#configuration).

If the hook cannot load, the Gateway keeps the previous hooks. Check its logs.
`boot-md` first runs at the next Gateway start.

## Disable a hook

```bash
openclaw hooks disable <name> [--agent <id>] [--json]
```

Turns the hook off in the config. Its files stay. For a hook that belongs to a
plugin, disable the plugin with [`openclaw plugins`](/cli/plugins).

## Install and update hook packs

Hook packs install like plugins:

```bash
openclaw plugins install npm:<package>
openclaw plugins install npm:<package>@<version> --pin
openclaw plugins install ./my-hook-pack
openclaw plugins install ./my-hook-pack.tgz

openclaw plugins update <id> --dry-run
openclaw plugins update <id>
```

A pack lists its hook directories in `package.json` under `openclaw.hooks`. A local
directory with one `HOOK.md` and handler also works. Archives can be `.zip`, `.tgz`,
`.tar.gz`, or `.tar`.

OpenClaw copies the pack to `<stateDir>/hooks/<id>` and enables its hooks, which can
start immediately.

npm specs are a package name with an optional exact version or tag. Prereleases need
an explicit version or a tag such as `@beta`. For other sources, see
[`openclaw plugins`](/cli/plugins).

### Install options and trust

| Option                                 | Effect                                                                                   |
| -------------------------------------- | ---------------------------------------------------------------------------------------- |
| `-l, --link`                           | Load the hook or pack from your directory instead of copying it.                         |
| `--pin`                                | Record the exact npm version.                                                            |
| `--force`                              | Trust a source outside ClawHub without a prompt, and replace an existing install.        |
| `--acknowledge-install-policy-warning` | Accept a `security.installPolicy` warning without a prompt. Blocked installs still stop. |

Outside ClawHub, the install asks you to confirm that you trust the source. In a
noninteractive shell, `--force` is required. There is no `--yes` flag.

<Warning>
Hooks run as trusted code. Installing without npm scripts does not sandbox them. Install or link only code that you have reviewed.
</Warning>

With `--link`, a pack loads only the directories listed in `openclaw.hooks`, and
they must be inside the pack. After you edit a linked hook, restart the Gateway.

### Update behavior

- Only npm installs are updated. Local paths and archives are not.
- `--dry-run` shows what would change.
- `--all` updates **both plugins and hook packs**.
- If the download does not match the recorded integrity hash, the update asks you to
  confirm in the terminal. No flag skips this prompt.

### Deprecated aliases

`openclaw hooks install` and `openclaw hooks update` print a warning and run the
`plugins` commands:

```bash
openclaw hooks install <path-or-spec> [-l|--link] [--pin] [--force] [--acknowledge-install-policy-warning]
openclaw hooks update [id] [--all] [--dry-run] [--acknowledge-install-policy-warning]
```

## Bundled hooks

OpenClaw includes `boot-md`, `bootstrap-extra-files`, `command-logger`,
`compaction-notifier`, and `session-memory`. See
[Bundled hooks](/automation/hooks/bundled-hooks).

### command-logger log file

On the Gateway host, with the default state directory:

```bash
tail -n 20 ~/.openclaw/logs/commands.log
jq 'select(.action == "new")' ~/.openclaw/logs/commands.log
```

The log contains session and sender identifiers and is not rotated. Protect it and
set up rotation.

## Notes

With `--json`, `enable` and `disable` print `name`, `hookKey`, and `enabled` after saving the setting.
`install` and `update` reject `--json` before changing any hook packs.

With `--json`, failures use the [CLI JSON failure envelope](/cli#json-failures).

## Related

- [CLI reference](/cli)
- [Automation hooks](/automation/hooks)
- [Plugin hooks](/plugins/hooks)
- [Plugins CLI](/cli/plugins)
