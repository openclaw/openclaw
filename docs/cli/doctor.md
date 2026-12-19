---
summary: "CLI reference for `openclaw doctor` (health checks + guided repairs)"
read_when:
  - You have connectivity/auth issues and want guided fixes
  - You updated and want a sanity check
title: "Doctor CLI"
---

# `openclaw doctor`

Doctor checks the Gateway, channels, plugins, skills, models, config, and local state. To find out what's wrong without applying repairs, run `openclaw doctor --lint`. Use `openclaw doctor --json` for a read-only report: check `ok` and `findings`, not just the exit code.

Plain `openclaw doctor` can migrate state. `--non-interactive` skips prompts, not writes. `--fix` (or `--repair`) applies supported repairs and can stop the Gateway during maintenance. Ask OpenClaw can explain a finding but doesn't run Doctor repairs. A `fixHint` is advice, not permission to make the change. See [Doctor modes and options](/cli/doctor/running).

## First-run findings

Start with the message and the affected path or device:

- **Gateway won't start:** If `gateway.mode` is unset, decide whether the Gateway should run here or on another host before changing the setting. If a configured remote Gateway is unreachable, [check the remote connection](/cli/doctor/recovery#remote-gateway-recovery) rather than starting a local service.
- **Phone waiting for approval:** A pending request means the device is asking for access, not that the Gateway needs repair. [Review the device and requested access](/cli/devices#doctor-pairing-findings). Approve only the exact request you recognize and intend to grant.
- **Model credentials missing:** Run `openclaw doctor --lint --only core/doctor/auth-profiles --json`. This [opt-in check](/cli/doctor/lint#check-selection) shows whether the affected credential is shared or belongs to one agent. Follow the hint for that account.
- **Plugin failed to load:** Read the plugin ID and the underlying error. If a write failed with `ENOSPC: no space left on device`, check free space on the filesystem used by that write. See [plugin load errors](/cli/doctor/running).

For other findings, use [Doctor's priorities and next steps](/cli/doctor/checks#choosing-which-findings-to-address). A recommended improvement isn't necessarily blocking setup.

## Other Doctor reports

During a chat-requested update, removing or replacing the requesting owner stops further repair steps.

When run for a managed Gateway, Doctor compares active official plugins with the OpenClaw package referenced by the installed service, even when the Gateway is stopped. A still-running older Gateway's version is reported separately. If the service package cannot be identified, restart readiness is reported as unknown.

When Gateway status reports degraded SecretRef owners, doctor prints a **Secret runtime degradation** warning with every cold or stale owner, affected config path, redacted reason, and the `openclaw secrets reload` retry command.

When channel ingress events are dead-lettered, doctor names each affected channel account and points to [`openclaw channels dead-letters list`](/cli/channels#inbound-dead-letters) for inspection and recovery.

Doctor warns when a registry-owned project clone has shallow history. With
`--fix`, it fetches full history while keeping `blob:none`; busy clones are
skipped and failures are reported per clone. Agent workspaces and manually
registered checkouts are excluded.

When the Gateway has exporter health facts, doctor reports the latest trusted
per-signal state and transport under **Telemetry exporters**. The summary is
redacted and does not include endpoint values, headers, certificates, payloads,
or raw errors.

Doctor reports sessions whose usage-cost cache refresh failed (up to the latest
256), since their totals may be incomplete. Check the Gateway logs and request
usage again; a successful refresh clears the warning.

Related:

- Troubleshooting: [Troubleshooting](/gateway/troubleshooting)
- Security audit: [Security](/gateway/security)

## Doctor pages

This page is an index. `openclaw doctor` is documented on seven pages, one per
reader job. Open the page that matches your task.

| Page                                                                       | Read it when                                                                            |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| [Run doctor](/cli/doctor/running)                                          | Pick a posture, copy a working example, or look up what an option does.                 |
| [Gateway and service recovery](/cli/doctor/recovery)                       | The Gateway service, remote target, Control UI assets, or Gateway token needs repair.   |
| [Lint and post-upgrade modes](/cli/doctor/lint)                            | You want read-only findings for a CI gate, or post-upgrade plugin compatibility checks. |
| [Structured health check contract](/cli/doctor/health-contract)            | You are writing a doctor check or a plugin-backed health check.                         |
| [Legacy state migration](/cli/doctor/state-migrations)                     | A file-to-SQLite migration is blocked and needs manual reconciliation.                  |
| [SQLite maintenance and session migration](/cli/doctor/sqlite-maintenance) | You are compacting a database, or importing, validating, or recovering session history. |
| [Other checks and repairs](/cli/doctor/checks)                             | You want the inventory of every remaining check and repair, from Nix mode to channels.  |

## Where each section moved

Every section heading from the previous single-page version keeps its anchor here,
so an existing link such as `/cli/doctor#session-sqlite-migration` still resolves.
Each entry points at the page that now holds the content.

- <a id="postures" />[Postures](/cli/doctor/running#postures)
- <a id="gateway-service-recovery" />[Gateway service recovery](/cli/doctor/recovery#gateway-service-recovery)
- <a id="remote-gateway-recovery" />[Remote Gateway recovery](/cli/doctor/recovery#remote-gateway-recovery)
- <a id="control-ui-assets" />[Control UI assets](/cli/doctor/recovery#control-ui-assets)
- <a id="examples" />[Examples](/cli/doctor/running#examples)
- <a id="options" />[Options](/cli/doctor/running#options)
- <a id="lint-mode" />[Lint mode](/cli/doctor/lint#lint-mode)
- <a id="structured-health-checks" />[Structured health checks](/cli/doctor/health-contract#structured-health-checks)
- <a id="check-selection" />[Check selection](/cli/doctor/lint#check-selection)
- <a id="post-upgrade-mode" />[Post-upgrade mode](/cli/doctor/lint#post-upgrade-mode)
- <a id="legacy-state-migration" />[Legacy state migration](/cli/doctor/state-migrations#legacy-state-migration)
- <a id="shared-state-sqlite-compaction" />[Shared state SQLite compaction](/cli/doctor/sqlite-maintenance#shared-state-sqlite-compaction)
- <a id="session-sqlite-migration" />[Session SQLite migration](/cli/doctor/sqlite-maintenance#session-sqlite-migration)
- <a id="downgrading-after-session-sqlite-migration" />[Downgrading After Session SQLite Migration](/cli/doctor/sqlite-maintenance#downgrading-after-session-sqlite-migration)
- <a id="notes" />[Notes](/cli/doctor/checks#notes)
- <a id="invalid-gateway-tokens" />[Invalid Gateway tokens](/cli/doctor/recovery#invalid-gateway-tokens)
- <a id="macos%3A-launchctl-env-overrides" />[macOS: `launchctl` env overrides](/cli/doctor/recovery#macos%3A-launchctl-env-overrides)
- <a id="macos-launchctl-env-overrides" />[macOS: `launchctl` env overrides](/cli/doctor/recovery#macos-launchctl-env-overrides)

## Related

- [CLI reference](/cli)
- [Gateway doctor](/gateway/doctor)
- [`openclaw policy`](/cli/policy) — the policy rules `doctor --lint` reports on
- [`openclaw status`](/cli/status) — channel and session diagnostics, checks, and usage snapshots

Read-only Doctor also reports local recovery-copy logical bytes and counts by
kind and eligibility. A bounded scan can be labeled incomplete; this is advisory,
not a repair failure. See [recovery-copy disk usage](/cli/status#recovery-copy-disk-usage).
