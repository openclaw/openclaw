---
summary: "Read-only lint findings, check selection, and post-upgrade plugin checks"
title: "Lint and post-upgrade modes"
read_when:
  - You want a read-only health report for CI or deployment preflight
  - You are chaining doctor after a build or upgrade
---

Doctor's read-only postures produce findings without changing config or state.
This page covers lint output, check selection, and post-upgrade checks.

## Lint mode

Bare `openclaw doctor --json` is read-only and non-interactive: no prompts, repairs, or config/state rewrites. It emits the same default findings as lint mode but exits `0` once a report is produced. Read the payload's `ok` and `findings` fields to determine health.

Explicit `openclaw doctor --lint` is the deployment-preflight posture. Add `--json` for machine-readable output without changing lint's threshold-based exit code. Policy findings reported here are documented in [`openclaw policy`](/cli/policy).

Add `--all` to include auth-profile health checks, including saved account-order entries whose credentials are missing.

Doctor reports older OpenClaw API use once per plugin, not once per agent. This warning describes the installed plugin; it does not mean a newer release is available.

The setup assistant's `doctor` action runs limited diagnostics (core and Gateway
configuration, command ownership, Node runtime, installed runtime and Control UI
assets) with a two-minute deadline. It skips database, plugin, credential and
workspace inspection. For the full report, stop the Gateway and run
`openclaw doctor --lint` on its host.

Read-only reports inspect private copies of SQLite databases, leaving live
database, WAL and shared-memory files untouched. The copies need free space for the
database, WAL and rollback journal; if the cache is too small, Doctor reports the
required and available bytes. Move the cache to a larger writable filesystem or
free space before retrying. An older shared-state schema produces a
"migration pending" finding with `openclaw doctor --fix` guidance; inspection does
not upgrade it. If removing a private copy fails, completed findings are kept and
updater runs report a warning.

```bash
openclaw doctor --json
openclaw doctor --lint
openclaw doctor --lint --severity-min warning
openclaw doctor --lint --json
openclaw doctor --lint --all
openclaw doctor --lint --allow-exec
openclaw doctor --lint --only core/doctor/gateway-config --json
openclaw doctor --lint --only core/doctor/local-audio-acceleration --severity-min info
openclaw doctor --lint --only memory-core/managed-local-embedding-setup --severity-min error --json
```

`memory-core/managed-local-embedding-setup` is an opt-in (`--only` or `--all`),
non-mutating check for agents whose memory search uses the `local` provider. It
reports missing llama.cpp setup and the interactive `models auth login` fix
without starting services, downloading models or changing config. Like other
plugin-owned checks, it never gates an update.

Human output is compact:

```text
doctor --lint: ran 6 check(s), 1 finding(s)
  [warning] core/doctor/gateway-config gateway.mode - gateway.mode is unset; gateway start will be blocked.
    fix: Run `openclaw configure` and set Gateway mode (local/remote), or `openclaw config set gateway.mode local`.
```

JSON output is the scripting surface:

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

Explicit lint exit codes:

| Code | Meaning                                                  |
| ---- | -------------------------------------------------------- |
| `0`  | No findings at or above the selected severity threshold. |
| `1`  | At least one finding meets the selected threshold.       |
| `2`  | Command/runtime failure before health checks complete.   |

`--severity-min` controls both which findings print and the exit threshold: `openclaw doctor --lint --severity-min error` can print nothing and exit `0` even when lower-severity `info`/`warning` findings exist.

When the updater runs lint, warnings below its error threshold go into a separate
JSON `warnings` array, do not change the exit code, and are kept in update history
for `openclaw update status` (including intentional open channel and DM policies).
Required configuration, state and startup checks stay blocking. Security findings
keep their check ID and fix, with `openclaw secrets configure` and
`openclaw secrets apply` listed first.

Agent stores held after deletion-journal reconstruction appear under
`core/doctor/agent-deletion-journal`, with the store path, an `errorCode`, and a
`fixHint`. Run `openclaw doctor --fix` to restore verified configured stores;
stores whose ownership cannot be verified stay preserved with restoration
guidance. Dead-holder database leases are reclaimed during repair.

If a caller cancels before an inspection starts, Doctor records an informational
diagnostic with `errorCode: OPENCLAW_STATE_LEASE_ABORTED`, the elapsed time and the
signal. It means the inspection did not run and does not fail lint. Later
cancellation and other inspection failures are errors.

`PLAINTEXT_FOUND`, `REF_SHADOWED`, and `LEGACY_RESIDUE` come from the separate
`openclaw secrets audit` command. They describe hardening or retained recovery
material, not database corruption, and `secrets audit --check` can exit nonzero for
them. To find a failing update, use the candidate's recorded lint findings, not a
truncated stderr tail.

A configured Codex plugin that is missing, or whose health API cannot be verified,
produces a warning under `core/doctor/codex-session-routes` with the plugin name
and repair command. Untrusted installations are not imported to check them. The
updater's `--severity-min error` pass exits `0` for these warnings.

Missing configured `plugins.load.paths` produce a warning under
`core/doctor/final-config-validation`, with requirement
`configured-plugin-path-unavailable` and the unavailable path in `source`.
Permission, I/O, and other inspection failures instead use
`configured-plugin-path-inspection-failed`, keep the filesystem `errorCode`
and error message, and give a recovery hint for the affected path.
The updater keeps the warning and continues. Doctor preserves settings whose
plugin owner could not be inspected; see [Plugin repair warnings](/cli/update/repair-and-recovery#plugin-repair-warnings).

Bare `openclaw doctor --json` exits `0` once it emits a findings payload, including when `ok` is `false`. Argument errors remain nonzero. If config parsing or database target selection blocks inspection, JSON includes `status: "blocked"`, `ok: false`, and an error finding explaining the reason, and Doctor exits `2`. If the lint runner fails before producing a report, Doctor exits `2` and emits one redacted JSON document with `ok: false`, `checksRun: 0`, an error finding under `core/doctor/lint-inspection`, and `error: { type: "cli_error", message }`.

`--all` controls which checks are selected before severity filtering. The default lint run excludes checks that are deep, historical, or more likely to surface repairable legacy residue; use `--all` for the complete inventory. `--only <id>` is the most precise selector and can run any registered check by id.

`core/doctor/session-snapshots` reports stale paths in retained legacy session
metadata as informational findings and keeps the files, even under `--fix`.
These paths need no cleanup or session reset.

`core/doctor/local-audio-acceleration` reports the auto-selected local STT command, separate capable/requested/observed backend evidence, and fallback order without loading a speech model. It emits an informational finding, so include `--severity-min info` to display it.

## Check selection

```bash
openclaw doctor --lint --only core/doctor/gateway-config --json
openclaw doctor --lint --skip core/doctor/skills-readiness
```

`--only` and `--skip` accept full check ids and may be repeated. An unregistered `--only` id emits a `core/doctor/lint-selection` error finding; valid selected checks still run. Use `checksRun`/`checksSkipped` in the output to confirm a focused gate selects the checks you expect.

`core/doctor/disk-space` checks the volume containing the state directory. It is
opt-in through `--only` or `--all`. Below 100 MiB free is an error; exactly 100 MiB
through less than 500 MiB is a warning.

To check model credentials, run `openclaw doctor --lint --only core/doctor/auth-profiles --json`.
This opt-in check inspects shared credentials and each configured agent's local
auth store. Shared problems are reported once; agent-specific cooldowns are
attributed to their store.

`core/doctor/runtime-tool-schemas` skips OAuth-backed MCP servers in read-only
reports, because a check could rotate a refresh token on the external server. It
reports this at informational severity (`--severity-min info`). For servers in
`mcp.servers`, run `openclaw mcp probe <name>` against the serving configuration.
Validate plugin-provided servers or agent-local auth profiles from an
authenticated serving-agent turn. Non-OAuth MCP schema checks still run.

## Post-upgrade mode

`openclaw doctor --post-upgrade` runs plugin compatibility checks for chaining after a build or upgrade. Findings go to stdout; exit code is 1 if any finding has `level: "error"`. Add `--json` for a machine-readable envelope (`{ probesRun, findings }`), suitable for CI, the community `fork-upgrade` skill, and other post-upgrade smoke tooling. If the installed plugin index is missing or malformed, JSON mode still emits the envelope with a `plugin.index_unavailable` error finding.

The checks also warn with `plugin.version_drift` when an enabled official plugin
in the installed index belongs to a different release cohort than the upgraded
OpenClaw CLI. Follow the reported plugin update command, then restart the
Gateway. Exact npm pins get an update command only when the target exists in the
registry. Community plugins and disabled plugins are excluded, as are retained
npm records for a plugin the index selects as bundled or from a separate local
`plugins.load.paths` copy. Selecting the tracked npm copy through
`plugins.load.paths` still checks its version. Version drift alone does not
change the exit code.

Container image startup is the exception to the usual "run doctor after
updating" flow. When `openclaw gateway run` starts on a new OpenClaw version, it
runs safe state and plugin repairs before reporting ready. If repair cannot
finish safely, startup exits and tells you to run the same image once with
`openclaw doctor --fix` against the same mounted state/config before restarting
the container normally.
