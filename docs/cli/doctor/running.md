---
summary: "Doctor postures, example invocations, and the full option table"
title: "Run doctor"
read_when:
  - You want to run `openclaw doctor` and pick the right posture
  - You need the meaning of a doctor flag or a flag combination rule
---

This page covers how to invoke `openclaw doctor`: the supported postures, ready-to-run
examples, and every option the command accepts.

## Postures

Doctor supports these postures:

| Posture                   | Command                                   | Behavior                                                                              |
| ------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------- |
| Guided checks             | `openclaw doctor`                         | Interactive health flow; can copy legacy config and apply automatic state migrations. |
| Advisory JSON             | `openclaw doctor --json`                  | Read-only findings; exits successfully after producing a report.                      |
| Repair                    | `openclaw doctor --fix`                   | Applies supported repairs, using prompts unless non-interactive repair is safe.       |
| Lint                      | `openclaw doctor --lint [--json]`         | Read-only findings with threshold-based exit codes for CI gates.                      |
| Shared SQLite maintenance | `openclaw doctor --state-sqlite compact`  | Explicitly checkpoints, compacts, and verifies the shared state DB.                   |
| Session SQLite tools      | `openclaw doctor --session-sqlite <mode>` | Inspects or maintains SQLite sessions and explicitly imports legacy history.          |

Use `openclaw doctor --json` for the advisory report as JSON; it exits successfully, so inspect `ok` and `findings`. Use `openclaw doctor --lint --json` when CI should exit nonzero for findings at the selected severity. Use `--fix` when you want Doctor to edit config or state.

### Externally managed repair

Use the externally managed posture when a deployment controller owns both
`openclaw.json` and the Gateway process lifecycle:

```bash
openclaw doctor --fix --externally-managed --non-interactive --json
```

Stop the Gateway before running the command. Doctor acquires the normal state and
database maintenance owners, backs up databases before schema changes, repairs
supported legacy state and sessions, and verifies that the config bytes did not
change. It uses the same ordered repair flow as ordinary `doctor --fix`; this
posture changes who owns config writes and service effects. Doctor reports config
changes without writing them and never installs, stops, starts, or rewrites a
Gateway service. The JSON report projects the same repair evidence into
`applied`, `skipped`, and `remaining`; a nonempty `remaining` list exits nonzero.
Owner-classified recoverable migration warnings appear in `advisories` instead of
blocking completion. Deferred or refused required repairs still remain blocking.
Update the deployment config source for any remaining config finding, redeploy it,
then rerun repair.

This posture requires `--fix` (or `--repair`) and `--non-interactive`. It rejects
`--force`, `--yes`, and `--generate-gateway-token` because those options can
authorize work outside the state-only deployment handoff.

For read-only diagnosis, use `--lint` or bare `--json`. Ordinary `doctor`, including `doctor --non-interactive`, can copy legacy config and migrate state even without `--fix`. `--non-interactive` suppresses prompts, not writes.

### Exit codes

| Exit  | Meaning                                                                                                                                   |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `0`   | Run completed with no blocking problems.                                                                                                  |
| `1`   | Invalid config, required migrations still deferred, an incomplete repair, or (standalone `--non-interactive`) plugin load errors.         |
| `2`   | Config cannot be parsed or the database target cannot be resolved; no state migrations ran. Doctor names the blocker.                     |
| `143` | On Linux and macOS, an unclosed handle kept Doctor or `openclaw update repair` alive 10 seconds after its work finished; stderr names it. |

`Doctor complete.` means the checks finished; scripts must still check the exit
status. When the updater runs Doctor, plugin load errors (with plugin ID, source
path and error; `ENOSPC` names the disk-space cause) are recorded as warnings so
a safe update can continue.

### Interactive runs

Interactive `doctor` first checks shared schema compatibility and can offer a
source update. It then asks to pause the matching managed Gateway while you
review repairs. Accepting keeps individual repair prompts and restores the
service afterward. Declining continues with read-only `--lint` checks and exits
`1` for warnings or errors, otherwise `0`; `--deep` and `--allow-exec` still
apply. While a question is waiting, phase progress messages pause.

If the shared state database uses a newer schema, Doctor refuses before offering
an update. Run Doctor from the OpenClaw install that wrote the state, or another
compatible build. See [Database schemas](/reference/database-schemas).

When Doctor asks **Apply recommended config repairs now?** and the config file
changed since the proposal, it keeps the newer file, writes nothing, and exits
with an error; rerun `openclaw doctor`. If a save succeeds but later processing
fails, Doctor names the written file and whether it was rolled back; if not,
inspect that file before rerunning.

### Repair runs

`--fix` (alias `--repair`) and `--yes` authorize safe migrations with closed or
piped stdin, including with `--non-interactive`; no PTY is needed. Ambiguous
ownership changes still need an operator decision.
`openclaw doctor --fix --non-interactive` applies the migrations that block
Gateway startup (shared-state audit schema, legacy workspace setup, legacy session
stores, exec approvals); malformed or conflicting input is kept and needs the
manual action in the diagnostic. Non-interactive runs without `--fix`,
`--repair` or `--yes` do not stop the Gateway.

Explicit repair stops the matching managed Gateway, checks ownership, repairs,
then restarts the service once and verifies readiness. Doctor prints why it
stopped the Gateway and how long it was stopped. Run repair from a shell outside
the Gateway process tree. For externally supervised or unmatched installations,
stop and start the Gateway through its supervisor; inspect an unmatched service
with `openclaw gateway status --deep`. A live or unverifiable lock from an older
Gateway (such as 2026.6.33) blocks repair and names its PID and lock path; stop
that Gateway, then run `openclaw doctor --fix` from an independent shell.

- [Eligible installation drift](/cli/doctor/recovery#gateway-service-recovery) in
  a running service is reconciled through the native installer. Services that
  were offline keep their launcher and stop state; use the reported
  `openclaw gateway install --force` command for their drift.
- On Linux, Doctor backs up and refreshes outdated OpenClaw unit policy and runs
  `daemon-reload`; operator drop-ins are unchanged. The current stop policy is 330
  seconds. For a Gateway with a shorter or unreported shutdown budget (such as
  2026.9.5), Doctor asks it to drain work and waits up to the update's per-step
  deadline (30 minutes by default). At the deadline, turns may be interrupted with
  a warning; a session write in progress refuses the stop and names its phase.
- A loaded, enabled macOS job is stopped before repair and resumed afterward.
- Read-only database snapshots and initial integrity scans time out after 30
  seconds per database. Stop that database's Gateway and other OpenClaw processes
  and retry; a timeout does not prove corruption.
- Package-root discovery, config loading and Tailscale inspection each time out
  after 60 seconds, naming the phase and recommending
  `OPENCLAW_DEBUG=1 openclaw doctor --lint` and a Node diagnostic report.
- A failed native SQLite snapshot makes Doctor exit with an error even when the
  check that needed it defers.
- SIGINT or SIGTERM during preparation cancels Doctor before it stops a Gateway
  or starts repairs. Once repair owns state, Doctor finishes admitted work and
  restores any service it stopped before exiting.

If migration or config repair cannot finish, Doctor leaves the service stopped
and exits `1`, naming the path and next action:

- **Unsupported workspace version:** use an OpenClaw build that supports
  that version. Preserve the shared database unchanged.
- **Unreadable or conflicting exec policy:** stop the Gateway and node hosts,
  then reconcile the named legacy file or interrupted claim with a verified copy
  of the intended policy. Preserve the existing SQLite policy.

Repeating the same repair cannot fix these. After manual recovery, verify
readiness before starting the service.

Automatic triage after unattended update or Gateway startup failures only
[collects diagnostics](/cli/triage#automatic-failure-handoff). Inside an older
automatic repair handoff, Doctor refuses repairs that need to stop the managed
Gateway; use read-only diagnosis or offline repair followed by
`openclaw gateway restart`, or run Doctor from an independent shell.

`--force` alone does not select repair: `openclaw doctor --force` stays guided.
With `--fix`, `--repair` or `--yes`, it allows aggressive config and state repairs.
It does not bypass service ownership, write access or interactive-only
confirmations.

After an exec-approval format upgrade, `openclaw doctor --fix` removes inactive
generated approvals that were not tied to a working directory and keeps manual
allowlist rules. Rerun affected workflows and choose **Always allow here** to
renew trust. `openclaw update` runs this repair automatically.

<Warning>
  `doctor --fix` follows explicitly configured workspace and store paths, including
  paths outside `OPENCLAW_STATE_DIR`. Setting `OPENCLAW_STATE_DIR` and
  `OPENCLAW_CONFIG_PATH` to a copy does not redirect those paths. Before rehearsing
  repairs on copied state, copy the external workspaces and stores too, then rewrite
  their paths in the copied config to point to the copies. Otherwise, Doctor can
  modify the originals.
</Warning>

### Integrity checks

Migration checks default to whole-database `quick_check`, full integrity checks
for tables the migration rewrites or re-indexes, and foreign-key checks. Add
`--full-integrity-check` to check every table and index during migration:

```bash
openclaw doctor --fix --full-integrity-check
```

The default can miss an index/table mismatch in an untouched table. See
[migration integrity checks](https://github.com/openclaw/openclaw/blob/main/contributing/install/updating/implementation-background.md#migration-integrity-checks).

### Client credentials

Gateway, node and macOS app startup prepare pending client credentials
automatically, keeping existing identities and pairing tokens. Native clients can
run the same step with
`openclaw doctor --client-credentials --repair --non-interactive` (add `--json`
for a report). It prepares only the client credentials, their source schema and
pending local service-runtime intent migration; it runs no health checks and
controls no services. Conflicting inputs stop it. The macOS app uses
`--client-credentials macos-identity` only for its separate SQLite identity
source.

If a replacement host keeps PostgreSQL state but lost `client/credentials.sqlite`,
restore the matching credential backup if you have one. Otherwise run:

```bash
openclaw doctor --fix
```

Doctor asks before creating new identities. Clients on this host must re-pair;
paired remote devices keep working. To accept without prompting, use
`openclaw doctor --fix --yes` (or `--repair --yes`). `--non-interactive` without
`--yes` reports `openclaw doctor --fix --yes` as the next step. This applies only
when the local store is entirely missing; damaged stores keep their refusals.
Ordinary startup never rebinds and points to `openclaw doctor --fix`.

### During updates

Native release updates finish at Gateway readiness without a Doctor subprocess;
run `openclaw doctor --lint` to inspect the running install.

During an update, Doctor follows the updater's service activation policy. If the
running Gateway is stale or cannot load its WebSocket handler, Doctor stops it,
runs offline repairs, restarts it and verifies the new version and build ID over
RPC (HTTP health alone is not enough). A refused stop or unverified restart
records the failed phase and recovery commands in the update result.
`openclaw update --no-restart` does not grant state repair access to a live
Gateway.

Legacy update-time Doctor runs required repairs first. Newer legacy updaters run
inspection-only checks after restart and save them in the
`post-activation doctor inspections` step; those findings are advisory. On large
fleets Doctor can defer auth and model diagnostics, plugin inspection, skills and
workspace metadata, session-snapshot inspection and advisory lint. Each appears
as an `update-inspection-deferred` warning with the reason; a deferred check was
not run. Run `openclaw doctor --fix` after activation to complete them. Required
session, database, workspace-state and exec-approval checks always run.

Doctor prints each check or repair section to stderr when it starts, repeating it
with elapsed time every 10 seconds while it runs. JSON output omits these.

## Examples

```bash
openclaw doctor
openclaw doctor --lint
openclaw doctor --json
openclaw doctor --lint --json
openclaw doctor --lint --severity-min warning
openclaw doctor --lint --all
openclaw doctor --lint --allow-exec
openclaw doctor --deep
openclaw doctor --fix
openclaw doctor --fix --non-interactive
openclaw doctor --generate-gateway-token
openclaw doctor --post-upgrade
openclaw doctor --post-upgrade --json
openclaw doctor --state-sqlite compact
openclaw doctor --state-sqlite compact --json
openclaw doctor --session-sqlite inspect --session-sqlite-all-agents
openclaw doctor --session-sqlite dry-run --session-sqlite-agent main --json
openclaw doctor --session-sqlite import --session-sqlite-all-agents
openclaw doctor --session-sqlite validate --session-sqlite-all-agents --json
openclaw doctor --session-sqlite compact --session-sqlite-all-agents
openclaw doctor --session-sqlite recover --github-issue
openclaw doctor --session-sqlite restore --session-sqlite-all-agents
```

For channel-specific permissions, use the channel checks instead of `doctor`:

```bash
openclaw channels capabilities --channel discord --target channel:<channel-id>
openclaw channels status --probe
```

`channels capabilities` reports the bot's effective permissions for a specific channel target. `channels status --probe` audits all configured channels and voice auto-join targets.

## Options

| Option                          | Effect                                                                                                                                                                                                                                                |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--no-workspace-suggestions`    | Disable workspace memory/search suggestions.                                                                                                                                                                                                          |
| `--yes`                         | Accept defaults and enter repair maintenance without prompting.                                                                                                                                                                                       |
| `--repair` / `--fix`            | Apply recommended repairs while coordinating maintenance with the matching managed Gateway (`--fix` is an alias). Refresh outdated Linux policy and reconcile eligible running-service installation drift; preserve stopped launchers and stop state. |
| `--replace-model <json>`        | With `--fix` or `--repair`, explicitly replace a deprecated Daybreak alias with a specific OpenAI model and Access program. Repeat for both aliases; see below.                                                                                       |
| `--force`                       | Allow aggressive repair choices. Alone, remains guided; with `--fix`, `--repair`, or `--yes`, uses the same policy-refresh and installation-drift rules.                                                                                              |
| `--non-interactive`             | Run without prompts; safe automatic migrations still apply. Combine with `--fix`, `--repair`, or `--yes` to enter repair maintenance.                                                                                                                 |
| `--client-credentials`          | Prepare client credentials, their required source schema, and pending local service-runtime intent migration. Requires `--repair` or `--fix` with `--non-interactive`; optionally accepts `--json`.                                                   |
| `--generate-gateway-token`      | Generate and configure a gateway token.                                                                                                                                                                                                               |
| `--allow-exec`                  | Allow doctor to execute configured `exec` SecretRefs while verifying secrets.                                                                                                                                                                         |
| `--deep`                        | Scan system services for extra gateway installs; report recent Gateway supervisor restart handoffs.                                                                                                                                                   |
| `--full-integrity-check`        | Use full database integrity checks during migrations instead of the default quick check plus full checks of affected tables.                                                                                                                          |
| `--lint`                        | Run the [structured health checks](/cli/doctor/health-contract) in read-only mode and emit diagnostic findings.                                                                                                                                       |
| `--post-upgrade`                | Run post-upgrade plugin compatibility checks; findings go to stdout; exit code 1 if any error-level finding is present.                                                                                                                               |
| `--state-sqlite <mode>`         | Run explicit shared state SQLite maintenance. The only mode is `compact`.                                                                                                                                                                             |
| `--session-sqlite <mode>`       | Run targeted session SQLite maintenance or legacy import: `inspect`, `dry-run`, `import`, `validate`, `compact`, `recover`, or `restore`.                                                                                                             |
| `--session-sqlite-store <path>` | With `--session-sqlite`: select a SQLite database or legacy `sessions.json` source, subject to the mode's [selection rules](/cli/doctor/sqlite-maintenance#session-sqlite-migration).                                                                 |
| `--session-sqlite-agent <id>`   | With `--session-sqlite`: select one configured agent.                                                                                                                                                                                                 |
| `--session-sqlite-all-agents`   | With `--session-sqlite`: select configured and discovered agent stores.                                                                                                                                                                               |
| `--github-issue`                | With `--session-sqlite recover`: prepare a sanitized openclaw/openclaw issue report; doctor creates it with `gh` after `--yes` or interactive confirmation.                                                                                           |
| `--json`                        | Emit read-only JSON. Bare `--json` is advisory; combine with `--lint` for threshold-based exit codes. With another machine mode, emit that mode's existing JSON report.                                                                               |
| `--severity-min <level>`        | With `--lint`: drop findings below `info`, `warning`, or `error`.                                                                                                                                                                                     |
| `--all`                         | With `--lint`: run all registered checks, including opt-in checks excluded from the default set.                                                                                                                                                      |
| `--skip <id>`                   | With `--lint`: skip a check id. Repeatable.                                                                                                                                                                                                           |
| `--only <id>`                   | With `--lint`: run only the given check id(s). Repeatable.                                                                                                                                                                                            |

`--severity-min`, `--all`, `--only`, and `--skip` are only accepted together with `--lint`. Bare `--json` uses the default read-only lint check selection but keeps Doctor's advisory exit behavior. Both read-only postures reject `--repair`, `--fix`, `--force`, `--yes`, and `--generate-gateway-token`. Explicit `--lint` also rejects `--session-sqlite` modes and their selectors, including `--github-issue`. Other machine modes can still use `--json` for their own output.

## Understanding findings

Normal Doctor output shows unresolved current problems under **Fix now**, with a
concrete next step and documentation. Blocking errors always appear, including
failures that require a plugin maintainer's help. Repaired findings disappear
from the final summary; successful repairs still appear as changes.

Optional improvements, informational results, and historical recovery notices
stay out of the default summary. Hiding a notice does not delete its recovery
copy or acknowledge it.

To see full structured findings and recovery-copy locations, use
`openclaw --log-level debug doctor` (see [Logging](/gateway/logging)). For read-only
structured checks, use `openclaw doctor --lint --all --json --severity-min info`;
that report does not run repair-time migrations.

### Auth and browser findings

Doctor reports unavailable, expired, or malformed credentials under **Fix now**.
Follow the provider-specific login command or credential correction shown in the
finding. Valid tokens nearing expiration are **Recommended improvements**; refresh
them before they expire. Normal Doctor combines identical credential findings
across stores; read-only JSON and lint reports keep each store's path. On
PostgreSQL, `doctor --repair` checks agent-local credentials even when no
`auth.order` is configured. See [OAuth](/concepts/oauth).

Browser findings separate missing executables, launch prerequisites and
unsupported Chrome versions from optional setup; routine setup guidance stays
informational. Doctor does not inspect personal browser profiles or the macOS
Keychain for Chrome extension setup. If extension attach works, an uninspected
bootstrap notice needs no action. If attach fails, run
`openclaw browser extension status --json`, then
`openclaw browser extension install` if repair is needed. See
[browser setup](/tools/browser/setup) and
[browser troubleshooting](/tools/browser/troubleshooting).

### Auth migration recovery

Doctor leaves a `models.json` key untouched instead of importing it when the
shared auth store already provides an effective profile for that provider. The
warning names the provider and shared profile.

If an existing agent-local `<provider>:models-json` profile takes precedence over
shared auth, Doctor keeps both and reports the exact
`openclaw models auth logout <profile-id> --agent <agent-id> --yes` command. Confirm
the shared account is the one you want before running it.

The final summary groups remaining auth work:

- **Fix now:** an auth source or SQLite owner cannot be inspected, an import
  cannot be verified, OAuth credentials are unavailable, or an alias would
  overwrite a different account. Follow the named path or account finding.
  Correct access or source errors before rerunning `openclaw doctor --fix`.
  For account conflicts, compare `openclaw models status` with your expected
  accounts and preserve both profiles before changing `auth.profiles` or
  `auth.order`. Do not delete the credential database to force an import.
- **Recommended improvements:** plaintext catalog credentials or retired
  profiles remain after declining a repair. `openclaw doctor --fix` verifies
  credentials in SQLite and cleans stale references. Native provider login
  remains unchanged when a retired CLI profile is removed.
- **Historical recovery notices:** an archive could not be finalized, an
  unparseable source was archived without import, or a verified catalog's old
  source could not be removed. Keep these copies. Check expected accounts with
  `openclaw models status`; if they work, no credential repair is needed. Fix the
  reported filesystem issue and rerun Doctor only to finish archival or cleanup.

A changed recorded account requires comparing the retained archive with the
current account before retrying migration. Do not overwrite a current account
or delete recovery data to clear a notice. For unavailable credentials, use
`openclaw models auth login --provider <provider-id>`. Pre-June `oauth.json`
requires the [2026.9.5 bridge upgrade](/install/updating#upgrading-very-old-versions).

## Daybreak alias migration

The [Blue and Red aliases](/providers/openai/models#daybreak-alias-retirement)
are deprecated. Doctor leaves your selections unchanged until you choose a
specific model ID and Access program available to your account. Start with
a read-only inventory.

```bash
openclaw doctor --lint --only openai/daybreak-alias-retirement
```

Use a JSON mapping with `--fix --replace-model`. For example, **only if your
account supports this model and Blue Access**:

```bash
openclaw doctor --fix --replace-model '{"from":"openai/gpt-daybreak-blue-latest","to":"openai/gpt-6.1-sol","accessProgram":"daybreak_blue"}'
```

Repeat `--replace-model` for Red if needed. Both references must use the
`openai/` provider; the source must be a deprecated Blue/Red alias, and the
target must not be either alias. Choose `standard`, `daybreak_blue`, or
`daybreak_red` explicitly. This selects request behavior, not account entitlement.
It neither changes account pins nor grants Daybreak access.

Doctor saves the target's model-scoped Access setting, then updates model
references in config, unlocked saved sessions, and scheduled jobs. Model aliases,
supported model settings, and account suffixes carry over. The chosen Access
program overrides the old alias's program; conflicting existing target settings
stop the migration. Cyber failover's `mode` and `cooloffMs` settings are
unchanged.

A locked session alias or an incomplete store scan defers config retargeting;
unlock the selection or restore store access and rerun the same command. The
retry is safe.

Review the repair notes and rerun the read-only check. Locked sessions and
references with unsupported accounts or model policies may need manual changes.
The command does not perform a live inference or entitlement probe.
