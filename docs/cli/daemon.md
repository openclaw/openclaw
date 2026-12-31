---
summary: "CLI reference for `openclaw daemon` (legacy alias for gateway service management)"
read_when:
  - You still use `openclaw daemon ...` in scripts
  - You need service lifecycle commands (install/start/stop/restart/status)
title: "Daemon"
---

# `openclaw daemon`

An older name for the Gateway service commands. Use [`openclaw gateway`](/cli/gateway) in new scripts; it has the same subcommands and the full documentation.

## Usage

```bash
openclaw daemon status
openclaw daemon install
openclaw daemon start
openclaw daemon stop
openclaw daemon restart
openclaw daemon uninstall
```

## Subcommands and options

| Subcommand  | Options                                                                                                        |
| ----------- | -------------------------------------------------------------------------------------------------------------- |
| `status`    | `--url`, `--port`, `--token`, `--password`, `--timeout`, `--no-probe`, `--require-rpc`, `--deep`, `--json`     |
| `install`   | `--port`, `--runtime <node\|bun>`, `--runtime-path <path>`, `--token`, `--wrapper <path>`, `--force`, `--json` |
| `uninstall` | `--json`                                                                                                       |
| `start`     | `--json`                                                                                                       |
| `stop`      | `--force`, `--json`, `--disable` (macOS only: do not start again by itself until the next `start`)             |
| `restart`   | `--force`, `--safe`, `--skip-deferral`, `--wait <duration>`, `--preserve-definition`, `--json`                 |

- `status --deep` also looks for other Gateway services on this machine and checks plugin settings. `--port` and `--url` cannot be combined.
- `install --force` reinstalls the service and can restart a running Gateway.
- `install` uses Node by default. `--runtime bun` needs Bun 1.4.4 or later.
- `restart --safe` waits up to 5 minutes for active work, then restarts anyway. Add `--skip-deferral` to not wait; replies in progress can be cut off. `--force` restarts immediately. See [Restart the Gateway](/cli/gateway#restart-the-gateway).
- `restart --preserve-definition` restarts without rewriting a service definition you edited. See [Gateway service lifecycle](/cli/gateway/service).

## Token problems

- `status --json` reports `rpc.authWarning` when it cannot read the token from a SecretRef. Fix the secret source, or pass `--token` or `--password`.
- `install` stops if a SecretRef for `gateway.auth.token` cannot be resolved.
- If both `gateway.auth.token` and `gateway.auth.password` are set, set `gateway.auth.mode` before you install.

To run several Gateways on one machine, see [Multiple gateways](/gateway#multiple-gateways-same-host).

## Related

- [CLI reference](/cli)
- [Gateway runbook](/gateway)
