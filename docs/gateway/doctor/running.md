---
summary: "Run doctor, pick a mode, and read the read-only lint report"
title: "Run doctor"
read_when:
  - You want to run doctor and choose the right flags
  - You need a read-only health report for CI or preflight automation
---

Run `openclaw doctor` to check, repair, and migrate an OpenClaw install. You can run it after an update without starting the Gateway first.

## Quick start

```bash
openclaw doctor
```

To apply the recommended repairs without prompts:

```bash
openclaw doctor --fix
```

Some migrations need the Gateway to be stopped. If Doctor says so, stop the Gateway and any other OpenClaw process that uses the same profile, run `openclaw doctor --fix`, then start it again.

### Choose a mode

| Mode                     | Prompts   | Changes config or state                    | Output                 | Use it for                      |
| ------------------------ | --------- | ------------------------------------------ | ---------------------- | ------------------------------- |
| `openclaw doctor`        | yes       | yes, safe migrations and confirmed repairs | friendly health report | guided checks and repairs       |
| `openclaw doctor --json` | no        | no                                         | JSON report            | scripts that read the result    |
| `openclaw doctor --fix`  | sometimes | yes                                        | friendly repair log    | applying repairs                |
| `openclaw doctor --lint` | no        | no                                         | structured findings    | CI, preflight, and review gates |

### Headless and automation modes

<Tabs>
  <Tab title="--yes">
    ```bash
    openclaw doctor --yes
    ```

    Accept the default repairs without prompts. This does not rewrite the Gateway service. See [Gateway service recovery](/cli/doctor/recovery#gateway-service-recovery).

  </Tab>
  <Tab title="--fix">
    ```bash
    openclaw doctor --fix
    ```

    Apply the recommended repairs without prompts. `--repair` is an alias. Doctor restarts the managed Gateway when it finishes.

  </Tab>
  <Tab title="--lint">
    ```bash
    openclaw doctor --lint
    openclaw doctor --lint --json
    ```

    Report problems without prompts, repairs, migrations, or restarts.

  </Tab>
  <Tab title="--fix --force">
    ```bash
    openclaw doctor --fix --force
    ```

    Also apply aggressive config and state repairs. To replace the Gateway service definition, run `openclaw gateway install --force` from the installation you want to use.

  </Tab>
  <Tab title="--non-interactive">
    ```bash
    openclaw doctor --non-interactive
    ```

    Apply only safe migrations, without prompts. Skips service and sandbox repairs that need your confirmation. Add `--fix` to apply all supported repairs.

  </Tab>
  <Tab title="--deep">
    ```bash
    openclaw doctor --deep
    ```

    Also scan system services (launchd, systemd, schtasks) for extra Gateway installs.

  </Tab>
</Tabs>

Add `--full-integrity-check` to `openclaw doctor --fix` to check every database table and index during a migration. By default, Doctor runs a quicker check.

With `OPENCLAW_GATEWAY_STARTUP_TRACE=1`, Doctor prints the time each phase takes to stderr.

## When Doctor cannot finish

| Problem                                | What to do                                                                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| State storage is not writable          | Fix the ownership, permission, mount, or immutable flag on the path that Doctor names, then rerun it. Doctor does not change ownership or flags. |
| `ENOSPC`, or no space for a snapshot   | Free space on the filesystem that Doctor names, then run `openclaw doctor --fix`. An update records this as a warning and continues.             |
| Doctor could not get a stable snapshot | Wait for other OpenClaw activity to stop and retry. You do not need to restore the database.                                                     |
| A database integrity check failed      | Restore the affected database from a backup, as Doctor describes.                                                                                |

## Read-only lint mode

```bash
openclaw doctor --lint
openclaw doctor --lint --severity-min warning
openclaw doctor --lint --json
openclaw doctor --lint --all
openclaw doctor --lint --only core/doctor/gateway-config --json
```

By default, lint runs only local checks that are safe for CI. Some checks depend on a live service or your accounts, so they run only with `--all` or `--only`. `--fix` does not repair every lint finding.

| Flag                                  | Default   | Description                                                                  |
| ------------------------------------- | --------- | ---------------------------------------------------------------------------- |
| `--severity-min info\|warning\|error` | `warning` | Lowest severity to print and to fail on.                                     |
| `--all`                               | off       | Run every lint check, including the opt-in ones.                             |
| `--only <id>`                         | -         | Run only this check. Repeat for more. An unknown id is reported as an error. |
| `--skip <id>`                         | -         | Leave out this check. Repeat for more.                                       |

These flags require `--lint`.

JSON output fields:

| Field                         | Meaning                                                                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `schemaVersion`               | Version of the output format. Check it before you read other fields.                                                                       |
| `ok`                          | `false` when a finding met the severity threshold.                                                                                         |
| `checksRun` / `checksSkipped` | Number of checks run and skipped.                                                                                                          |
| `findings`                    | List with `checkId`, `severity`, `message`, and optional `path`, `line`, `column`, `ocPath`, `source`, `target`, `requirement`, `fixHint`. |

Exit codes with `--lint`:

| Code | Meaning                                             |
| ---- | --------------------------------------------------- |
| `0`  | No findings at or above the threshold.              |
| `1`  | One or more findings met the threshold.             |
| `2`  | The command failed before it could report findings. |

`openclaw doctor --json` without `--lint` exits `0` even when it has findings, so read `ok` and `findings`. `--json` cannot be combined with `--fix`, except in special modes such as `--client-credentials`.

## Related

- [What doctor checks](/gateway/doctor/checks)
- [Doctor recovery](/cli/doctor/recovery)
- [Gateway troubleshooting](/gateway/troubleshooting)
