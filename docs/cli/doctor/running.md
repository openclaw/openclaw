---
summary: "Doctor postures, example invocations, and the full option table"
title: "Run doctor"
read_when:
  - You want to run `openclaw doctor` and pick the right posture
  - You need the meaning of a doctor flag or a flag combination rule
---

Choose how to run `openclaw doctor`, and look up its options.

## Postures

| Goal                         | Command                                   | Changes anything?                                       |
| ---------------------------- | ----------------------------------------- | ------------------------------------------------------- |
| Check and decide each repair | `openclaw doctor`                         | Yes. It can also update old config and state by itself. |
| Repair                       | `openclaw doctor --fix`                   | Yes.                                                    |
| Check only, for CI           | `openclaw doctor --lint [--json]`         | No. Fails when it finds problems.                       |
| Check only, for a report     | `openclaw doctor --json`                  | No. Exits `0`; read `ok` and `findings`.                |
| Compact the shared database  | `openclaw doctor --state-sqlite compact`  | Yes.                                                    |
| Manage session databases     | `openclaw doctor --session-sqlite <mode>` | Depends on the mode.                                    |

<Warning>
`--non-interactive` stops the questions, not the changes. Use `--lint` or `--json` when nothing may change.
</Warning>

### Fresh installs

On an install that has never been set up, plain `openclaw doctor` prints one line and exits `0` instead of running the checks when this hint appears. If you skipped setup, run `openclaw onboard` for your selected profile before diagnosing. When the hint does not appear, ordinary Doctor checks and repair prompts apply: on a build without it or on an install that has a config. On an unsupported Node, the launcher first tries to rerun the command with a supported runtime: a private Node under `~/.openclaw/tools/cli-node` (or `OPENCLAW_HOME`) or one it finds on the machine. Plain `openclaw doctor` on a runtime that can run diagnostics can reuse an existing supported runtime and does not offer to install one. On a runtime that cannot run diagnostics (for example, a build with no usable `node:sqlite`), plain `openclaw doctor` can offer to install a private Node in an interactive terminal, as can repair and maintenance modes. OpenClaw never asks in CI, without a terminal, or with `--json`, `--yes`, or `--non-interactive`; see [private Node recovery](/install/installer#private-node-recovery). When recovery supplies a supported runtime, plain `openclaw doctor` runs there and can show the onboarding hint on a fresh install, and repair and maintenance modes can proceed. When recovery finds no supported runtime, plain `openclaw doctor` does not show this hint or run guided repairs. If you need to install Node yourself, see [Node.js](/install/node). A diagnostics-capable runtime (Node 22 or later with a usable `node:sqlite`) runs read-only lint checks only; repairs and maintenance modes need a supported runtime and are refused at launch; a runtime without diagnostics support refuses every Doctor command. See [Node.js compatibility](/install/node-compatibility), [private Node recovery](/install/installer#private-node-recovery), and [diagnostics on an unsupported Node](/install/installer#diagnostics-on-an-unsupported-node). For a read-only run, use `openclaw doctor --lint`.

```text
Run `openclaw onboard` to set up OpenClaw.
```

That example is a default-profile run: a named profile prints the same hint with its own command, such as `openclaw --profile work onboard`, so follow the command Doctor prints. The line needs all three: no config file, no legacy state directory for the selected profile (`~/.clawdbot` for the default profile, `~/.openclaw/workspace-<profile>` for a named one), and a state directory that is missing or holds only `bin`, `logs`, and `tools`. Those two legacy paths sit under the effective OpenClaw home: `OPENCLAW_HOME` if set, otherwise `~`.

On a supported Node, passing any option to `doctor` skips the line; a global option such as `--profile` does not. Standalone `openclaw doctor --json` and `--lint` go straight to their read-only checks. The ordinary read-only JSON report does not combine with repair options: `--json` with `--fix`, `--repair`, `--yes`, `--force`, or `--generate-gateway-token` is rejected as incompatible, except that `--client-credentials --repair --non-interactive --json` (or `--fix`) prepares client credentials and emits `{ "ok": true }`. Other modes that accept JSON still perform their own work: `--state-sqlite compact --json` compacts and then prints its report. See [Read-only lint mode](/gateway/doctor/running#read-only-lint-mode) and [Client credentials](#client-credentials). Other options run the mode they select, and a plain repair run then reports findings about settings that onboarding has not written yet. That includes options which look unrelated: `--yes`, `--deep`, and `--no-workspace-suggestions` also skip the line.

### Exit codes

| Exit  | Meaning                                                                                                       |
| ----- | ------------------------------------------------------------------------------------------------------------- |
| `0`   | Finished without blocking problems.                                                                           |
| `1`   | Invalid config, an unfinished repair or migration, or, with `--non-interactive`, a plugin that does not load. |
| `2`   | The config or the database cannot be read. Nothing was migrated.                                              |
| `143` | Linux and macOS: the work finished, but the process did not stop by itself.                                   |

"Doctor complete." means only that the checks finished. Scripts must check the exit code.

### Interactive runs

Doctor asks to pause the Gateway while you review repairs, and starts it again afterward. If you decline, it only checks, and exits `1` for warnings or errors. If the config changes while Doctor waits for your answer, it saves nothing; run it again.

### Repair runs

`openclaw doctor --fix` stops the Gateway, repairs, and starts it again. Add `--non-interactive` for scripts.

- Run it from a shell outside the Gateway, not from an agent's command tool.
- If another supervisor runs the Gateway, stop it there first. See [Externally supervised Gateways](/cli/doctor/recovery#externally-supervised-gateways).
- On Linux, Doctor can wait up to 30 minutes for active work. After that, replies in progress can be cut off.
- Ctrl-C during a repair lets the current work finish and restores the service.
- `--force` allows larger repairs, together with `--fix`. It does not skip confirmations that need you.

If a repair cannot finish, Doctor exits `1`, leaves the Gateway stopped, and names the file and next step. Running it again does not fix these:

- **Unsupported workspace version:** use an OpenClaw version that supports it. Do not change the database.
- **Unreadable or conflicting exec policy:** stop the Gateway and nodes, then replace the named old file with a correct copy of your policy.

If Doctor cannot check a database:

- **A database check timed out:** stop everything that uses the database and run Doctor again. This does not mean that the database is damaged.
- **A newer database schema:** run Doctor from the OpenClaw version that wrote it. See [Database schemas](/reference/database-schemas).

If commands ask for approval again after an upgrade, run the workflow and choose **Always allow here**. Doctor removes old approvals that were not tied to a directory.

<Warning>
`doctor --fix` also changes workspaces and stores outside `OPENCLAW_STATE_DIR` if your config names them. To test a repair on a copy, copy those folders too and change their paths in the copied config. Otherwise Doctor changes the originals.
</Warning>

### Integrity checks

Migrations check the whole database quickly and the changed tables fully. To check every table and index fully:

```bash
openclaw doctor --fix --full-integrity-check
```

### Client credentials

Clients on this machine keep their identity in `client/credentials.sqlite`. If you moved to a new host with PostgreSQL state and lost that file, restore it from a backup. Without a backup, create new identities:

```bash
openclaw doctor --fix
```

Doctor asks first; add `--yes` to accept. Clients on this host must pair again. Remote devices stay paired.

Native apps can prepare only these credentials with `openclaw doctor --client-credentials --repair --non-interactive`.

### During updates

`openclaw update` runs the repairs it needs. If it reports `update-inspection-deferred`, some checks did not run; run `openclaw doctor --fix` after the update. To check a running installation, use `openclaw doctor --lint`.

## Examples

```bash
openclaw doctor
openclaw doctor --lint
openclaw doctor --lint --json
openclaw doctor --lint --severity-min warning
openclaw doctor --lint --all
openclaw doctor --deep
openclaw doctor --fix
openclaw doctor --fix --non-interactive
openclaw doctor --generate-gateway-token
openclaw doctor --post-upgrade --json
openclaw doctor --state-sqlite compact --json
openclaw doctor --session-sqlite inspect --session-sqlite-all-agents
openclaw doctor --session-sqlite dry-run --session-sqlite-agent main --json
openclaw doctor --session-sqlite recover --github-issue
```

For permissions in one channel, use the channel commands instead:

```bash
openclaw channels capabilities --channel discord --target channel:<channel-id>
openclaw channels status --probe
```

## Options

| Option                          | Effect                                                                                                                                                            |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--fix` / `--repair`            | Apply the recommended repairs.                                                                                                                                    |
| `--yes`                         | Repair and accept the defaults without asking.                                                                                                                    |
| `--force`                       | Allow larger repairs. Needs `--fix`, `--repair`, or `--yes` to repair.                                                                                            |
| `--non-interactive`             | Do not ask. Safe migrations still run.                                                                                                                            |
| `--lint`                        | Check only. See [Lint mode](/cli/doctor/lint#lint-mode).                                                                                                          |
| `--json`                        | JSON output. On its own, check only.                                                                                                                              |
| `--severity-min <level>`        | With `--lint`: `info`, `warning`, or `error`.                                                                                                                     |
| `--all`                         | With `--lint`: include optional checks.                                                                                                                           |
| `--only <id>`                   | With `--lint`: run only this check. Repeatable.                                                                                                                   |
| `--skip <id>`                   | With `--lint`: leave out this check. Repeatable.                                                                                                                  |
| `--deep`                        | Also look for other Gateway services and recent restarts.                                                                                                         |
| `--allow-exec`                  | Run the commands of `exec` secrets to check them.                                                                                                                 |
| `--generate-gateway-token`      | Create and save a new Gateway token.                                                                                                                              |
| `--full-integrity-check`        | Check databases fully during migrations.                                                                                                                          |
| `--no-workspace-suggestions`    | Leave out suggestions about workspace memory and search.                                                                                                          |
| `--post-upgrade`                | Check plugins after an upgrade. See [Post-upgrade mode](/cli/doctor/lint#post-upgrade-mode).                                                                      |
| `--replace-model <json>`        | With `--fix`: replace a Daybreak alias. Repeatable. See [below](#daybreak-alias-migration).                                                                       |
| `--client-credentials`          | Prepare only client credentials. Needs `--repair` or `--fix`, and `--non-interactive`.                                                                            |
| `--state-sqlite <mode>`         | Maintain the shared database. The only mode is `compact`.                                                                                                         |
| `--session-sqlite <mode>`       | `inspect`, `dry-run`, `import`, `validate`, `compact`, `recover`, or `restore`. See [session migration](/cli/doctor/sqlite-maintenance#session-sqlite-migration). |
| `--session-sqlite-store <path>` | With `--session-sqlite`: one database or old `sessions.json` file.                                                                                                |
| `--session-sqlite-agent <id>`   | With `--session-sqlite`: one agent.                                                                                                                               |
| `--session-sqlite-all-agents`   | With `--session-sqlite`: all agents.                                                                                                                              |
| `--github-issue`                | With `--session-sqlite recover`: prepare a cleaned issue report. It is created with `gh` after you confirm or pass `--yes`.                                       |

`--lint` and `--json` alone cannot be combined with `--fix`, `--repair`, `--force`, `--yes`, or `--generate-gateway-token`. `--lint` also cannot be combined with the `--session-sqlite` options.

## Understanding findings

Doctor lists current problems under **Fix now**, each with a next step. It hides optional suggestions and old recovery notices. To see everything:

```bash
openclaw doctor --lint --all --json --severity-min info
openclaw --log-level debug doctor
```

See [Other checks and repairs](/cli/doctor/checks) for specific findings.

### Auth and browser findings

- **Expired or invalid credentials:** run the sign-in command in the finding. See [OAuth](/concepts/oauth).
- **Tokens that expire soon:** refresh them before they expire.
- **Browser missing, too old, or cannot start:** see [browser setup](/tools/browser/setup) and [browser troubleshooting](/tools/browser/troubleshooting).
- **Chrome extension not checked:** ignore it if the extension works. If not, run `openclaw browser extension status --json`, then `openclaw browser extension install`.

### Auth migration recovery

Older versions kept credentials in other files. Doctor moves them, but does not overwrite an account.

- **An agent uses its own old credential instead of the shared one:** Doctor prints an `openclaw models auth logout <profile-id> --agent <agent-id> --yes` command. Run it only if you want to use the shared account.
- **Two different accounts conflict:** compare `openclaw models status` with the accounts you expect. Keep both until you have changed `auth.profiles` or `auth.order`. Do not delete the credential database.
- **A file cannot be read or verified:** fix access to the named file, then run `openclaw doctor --fix`.
- **Historical recovery notices:** keep the copies. If `openclaw models status` shows the right accounts, you do not need to do anything.
- **Credentials are gone:** run `openclaw models auth login --provider <provider-id>`.

`openclaw doctor --fix` also imports the older `credentials/oauth.json`.

## Daybreak alias migration

The [Blue and Red aliases](/providers/openai/models#daybreak-alias-retirement) are deprecated. Doctor does not replace them until you choose a model. First see where you use them:

```bash
openclaw doctor --lint --only openai/daybreak-alias-retirement
```

Then replace the alias. This example is **only for accounts with this model and Blue Access**:

```bash
openclaw doctor --fix --replace-model '{"from":"openai/gpt-daybreak-blue-latest","to":"openai/gpt-6.1-sol","accessProgram":"daybreak_blue"}'
```

Repeat `--replace-model` for Red. `accessProgram` must be `standard`, `daybreak_blue`, or `daybreak_red`. It does not give your account access to a program. Both models must be `openai/` models, and the new one cannot be a Daybreak alias.

Doctor changes config, saved sessions, and scheduled jobs. If a session is locked or a store cannot be read, fix that and run the same command again. Conflicting settings on the new model stop the change. Run the first command again afterward to find what is left. Doctor does not test whether your account can use the model.

## Related

- [Doctor CLI](/cli/doctor)
- [Gateway and service recovery](/cli/doctor/recovery)
- [Gateway doctor](/gateway/doctor)
