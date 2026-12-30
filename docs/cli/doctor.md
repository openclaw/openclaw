---
summary: "CLI reference for `openclaw doctor` (health checks + guided repairs)"
read_when:
  - You have connectivity/auth issues and want guided fixes
  - You updated and want a sanity check
title: "Doctor CLI"
---

# `openclaw doctor`

Check the Gateway, channels, plugins, skills, models, local state, and config, and repair common problems. Start here when something does not work.

```bash
openclaw doctor          # check and ask before repairs
openclaw doctor --lint   # check only, change nothing
openclaw doctor --fix    # apply the recommended repairs
```

Plain `openclaw doctor` can also update old config and state. Use `--lint` if nothing may change.

Run `openclaw onboard` to set up a fresh install. If Doctor prints an onboarding command for a named profile, follow that command. See [Fresh installs](/cli/doctor/running#fresh-installs).

Doctor also shows how much space old recovery copies use. See [recovery-copy disk usage](/cli/status#recovery-copy-disk-usage).

## Doctor pages

| Page                                                                                                                                                                                                                                                                      | Read it when                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| <a id="postures" /><a id="examples" /><a id="options" />[Run doctor](/cli/doctor/running)                                                                                                                                                                                 | You want to choose a mode, copy an example, or look up an option.                  |
| <a id="gateway-service-recovery" /><a id="remote-gateway-recovery" /><a id="control-ui-assets" /><a id="invalid-gateway-tokens" /><a id="macos%3A-launchctl-env-overrides" /><a id="macos-launchctl-env-overrides" />[Gateway and service recovery](/cli/doctor/recovery) | The Gateway service, remote connection, Control UI, or Gateway token needs repair. |
| <a id="lint-mode" /><a id="check-selection" /><a id="post-upgrade-mode" />[Lint and post-upgrade modes](/cli/doctor/lint)                                                                                                                                                 | You want read-only results for CI, or plugin checks after an upgrade.              |
| <a id="legacy-state-migration" />[Legacy state migration](/cli/doctor/state-migrations)                                                                                                                                                                                   | Moving old state files to SQLite is blocked.                                       |
| <a id="shared-state-sqlite-compaction" /><a id="session-sqlite-migration" /><a id="downgrading-after-session-sqlite-migration" />[SQLite maintenance and session migration](/cli/doctor/sqlite-maintenance)                                                               | You compact a database, or import, check, or recover session history.              |
| <a id="notes" />[Other checks and repairs](/cli/doctor/checks)                                                                                                                                                                                                            | Doctor reports something that you do not recognize.                                |
| <a id="structured-health-checks" />[Structured health check contract](/cli/doctor/health-contract)                                                                                                                                                                        | You write a check for Doctor or a plugin.                                          |

## Related

- [CLI reference](/cli)
- [Gateway doctor](/gateway/doctor)
- [Troubleshooting](/gateway/troubleshooting)
- [Security](/gateway/security)
- [`openclaw policy`](/cli/policy)
- [`openclaw status`](/cli/status)
