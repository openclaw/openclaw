---
summary: "Read-only lint findings, check selection, and post-upgrade plugin checks"
title: "Lint and post-upgrade modes"
read_when:
  - You want a read-only health report for CI or deployment preflight
  - You are chaining doctor after a build or upgrade
---

Check an installation without changing its config or state.

## Lint mode

```bash
openclaw doctor --lint
openclaw doctor --lint --json
openclaw doctor --lint --severity-min warning
openclaw doctor --lint --all
openclaw doctor --lint --allow-exec
openclaw doctor --json
```

Use `openclaw doctor --lint` in CI. It fails when it finds a problem. `openclaw doctor --json` without `--lint` exits `0` when it produces a report, so read `ok` and `findings` in the output.

| Exit | Meaning with `--lint`                                                    |
| ---- | ------------------------------------------------------------------------ |
| `0`  | No findings at or above the selected severity.                           |
| `1`  | At least one finding at or above it.                                     |
| `2`  | The checks could not run, for example because the config cannot be read. |

`--severity-min <level>` (`info`, `warning`, or `error`) sets which findings are shown and which make the command fail. `--allow-exec` lets Doctor run the commands of `exec` secrets.

Text output:

```text
doctor --lint: ran 6 check(s), 1 finding(s)
  [warning] core/doctor/gateway-config gateway.mode - gateway.mode is unset; gateway start will be blocked.
    fix: Run `openclaw configure` and set Gateway mode (local/remote), or `openclaw config set gateway.mode local`.
```

JSON output:

```json
{
  "schemaVersion": 1,
  "ok": false,
  "checksRun": 5,
  "checksSkipped": 0,
  "findings": [
    {
      "checkId": "core/doctor/gateway-config",
      "severity": "warning",
      "message": "gateway.mode is unset; gateway start will be blocked.",
      "path": "gateway.mode",
      "fixHint": "Run `openclaw configure` and set Gateway mode (local/remote), or `openclaw config set gateway.mode local`."
    }
  ]
}
```

If the config or database cannot be read, the output has `status: "blocked"` and an error finding with the reason. If Doctor itself fails, it has `error: { type: "cli_error", message }`. Both exit `2`, also without `--lint`.

Doctor copies the databases before it reads them. If it reports too little space, free some space or set `XDG_CACHE_HOME` to a folder on a larger disk.

## Check selection

```bash
openclaw doctor --lint --only core/doctor/gateway-config --json
openclaw doctor --lint --skip core/doctor/skills-readiness
```

`--only` and `--skip` take full check IDs and can be repeated. The default run leaves out slow and optional checks; `--all` includes them. An unknown `--only` ID is an error. In CI, check `checksRun` to be sure that your check ran.

These checks run only with `--only` or `--all`:

| Check                                       | What it finds                                                                    |
| ------------------------------------------- | -------------------------------------------------------------------------------- |
| `core/doctor/auth-profiles`                 | Problems with model credentials, for the shared store and each agent.            |
| `core/doctor/disk-space`                    | Low space on the state disk. Below 500 MiB is a warning, below 100 MiB an error. |
| `memory-core/managed-local-embedding-setup` | Missing llama.cpp setup for agents with `local` memory search.                   |

## Findings that need explanation

| Finding                                                                         | What to do                                                                                                                                             |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "migration pending"                                                             | Run `openclaw doctor --fix`.                                                                                                                           |
| `core/doctor/agent-deletion-journal`                                            | Run `openclaw doctor --fix` to restore the agent's data. If ownership cannot be verified, the data is kept; follow `fixHint`.                          |
| `core/doctor/codex-session-routes`                                              | The Codex plugin is missing or cannot be checked. Run the command in the finding.                                                                      |
| `core/doctor/final-config-validation` with `configured-plugin-path-unavailable` | A path in `plugins.load.paths` does not exist. Fix or remove it. See [Plugin repair warnings](/cli/update/repair-and-recovery#plugin-repair-warnings). |
| The same check with `configured-plugin-path-inspection-failed`                  | The path cannot be read. Fix its permissions or the reported file error.                                                                               |
| `core/doctor/runtime-tool-schemas` skipped an MCP server                        | Servers that use OAuth are not checked here. Run `openclaw mcp probe <name>`.                                                                          |
| `core/doctor/session-snapshots`                                                 | Nothing. Old file paths need no cleanup.                                                                                                               |
| `core/doctor/local-audio-acceleration`                                          | Nothing. It shows which local speech-to-text command is used. Add `--severity-min info` to see it.                                                     |
| Plugin uses an older OpenClaw API                                               | It describes the installed plugin. It does not mean that a newer version exists.                                                                       |
| `OPENCLAW_STATE_LEASE_ABORTED`                                                  | The check was cancelled before it started. Run it again.                                                                                               |

`PLAINTEXT_FOUND`, `REF_SHADOWED`, and `LEGACY_RESIDUE` come from `openclaw secrets audit`, not from Doctor. For policy findings, see [`openclaw policy`](/cli/policy).

After an update, see its warnings with `openclaw update status`.

## Post-upgrade mode

After a build or upgrade, check that your plugins fit the new version:

```bash
openclaw doctor --post-upgrade
openclaw doctor --post-upgrade --json
```

It exits `1` if a finding has `level: "error"`. JSON output is `{ probesRun, findings }`.

- `plugin.version_drift`: an official plugin belongs to another OpenClaw release. Run the printed update command and restart the Gateway. This alone does not change the exit code.
- `plugin.entry_unresolved`: an enabled plugin is missing or cannot load its entry file. Restore, reinstall, or uninstall the plugin. Refreshing the registry does not clear this by itself.
- `plugin.index_unavailable`: the list of installed plugins is missing or damaged.

### Containers

A container that starts with a new OpenClaw version runs safe repairs by itself. If they cannot finish, it exits. Run the same image once with `openclaw doctor --fix` and the same mounted state and config, then start the container again.

## Related

- [Run doctor](/cli/doctor/running)
- [Doctor CLI](/cli/doctor)
