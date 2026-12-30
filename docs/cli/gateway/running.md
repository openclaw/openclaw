---
summary: "Run the Gateway in a terminal, set its options, and read its shared token"
read_when:
  - Running the Gateway from the CLI (dev or servers)
  - Debugging Gateway auth, bind modes, and connectivity
  - Reading the configured shared token on the Gateway host
title: "Run the Gateway"
sidebarTitle: "Running"
---

Run the Gateway in the foreground and read its token. To run it in the background,
see [Manage the Gateway service](/cli/gateway/service). Part of the
[`openclaw gateway`](/cli/gateway) reference.

## Run the Gateway

```bash
openclaw gateway
openclaw gateway run   # same command
```

The Gateway starts only when `gateway.mode` is `local`. `openclaw setup` and
`openclaw onboard --mode local` set it. If your config exists but the key is
missing, the file may be damaged: rerun onboarding or set the key yourself. For a
quick test, pass `--allow-unconfigured`.

The Gateway also refuses to listen beyond loopback without auth.

<a id="startup-behavior" />

### Startup problems

The Gateway prints the cause as `[openclaw] Reason:`. Add `--debug` or
`OPENCLAW_DEBUG=1` for stack traces.

| Exit code | Meaning                                                                                                                                                  |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `78`      | The config is invalid or needs an offline migration. A service does not keep restarting. Fix the reported problem, usually with `openclaw doctor --fix`. |
| `1`       | Another failure, such as a config or database file that cannot be read. Fix the ownership, permissions, or disk space for the path in the message.       |

- The Gateway updates older config keys itself when it can and keeps the previous
  file as a `.bak`. It does not do this for configs that use `$include`, are managed
  by Nix, or were written by a newer version. See
  [Legacy config key migrations](/gateway/doctor#detailed-behavior-and-rationale).
- If a database is locked, close other OpenClaw processes and start again.

### Stop and restart signals

- `SIGINT`, `SIGTERM`, and, on Unix, closing the terminal (`SIGHUP`) stop the
  Gateway gracefully.
- `SIGUSR2` restarts it. Set `commands.restart: false` to block restarts from
  outside signals and from chat. Prefer
  [`openclaw gateway restart`](/cli/gateway/restart-and-supervision).
- `SIGUSR1` starts the Node inspector. It does not restart the Gateway.

If you start the Gateway from a wrapper script, use `exec openclaw gateway run`.
Otherwise the Gateway can keep running after the wrapper is killed.

### Options

| Flag                       | Default                        | Description                                                                                                                                   |
| -------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `--port <port>`            | config or env, usually `18789` | WebSocket port.                                                                                                                               |
| `--bind <mode>`            | `loopback`                     | `loopback`, `lan`, `tailnet`, `auto`, or `custom`.                                                                                            |
| `--auth <mode>`            | config                         | `none`, `token`, `password`, or `trusted-proxy`.                                                                                              |
| `--token <token>`          | `OPENCLAW_GATEWAY_TOKEN`       | Shared token.                                                                                                                                 |
| `--password <password>`    | config or env                  | Password for `--auth password`. Other users of the computer can see it in the process list; prefer `--password-file`.                         |
| `--password-file <path>`   | none                           | Read the password from a file.                                                                                                                |
| `--tailscale <mode>`       | config                         | `off`, `serve`, or `funnel`.                                                                                                                  |
| `--allow-unconfigured`     | off                            | Start without `gateway.mode=local`. Does not change the config.                                                                               |
| `--dev`                    | off                            | Create a dev config and workspace if missing.                                                                                                 |
| `--reset`                  | off                            | Delete dev config, credentials, sessions, and workspace. Requires `--dev`. Not repeated when this Gateway restarts after an update.           |
| `--force`                  | off                            | Kill other programs on the port first. A non-interactive shell refuses to kill a running Gateway; use `--dev` or another `--profile` instead. |
| `--ambient-channels`       | off                            | Set up channels from environment variables. Without it, each channel needs a `channels.<id>` config block. Not saved by service installation. |
| `--verbose`                | off                            | Print more logs.                                                                                                                              |
| `--cli-backend-logs`       | off                            | Print only CLI backend logs.                                                                                                                  |
| `--ws-log <style>`         | `auto`                         | WebSocket log style: `auto`, `full`, or `compact`.                                                                                            |
| `--compact`                | off                            | Same as `--ws-log compact`.                                                                                                                   |
| `--raw-stream`             | off                            | Log raw model stream events to JSONL.                                                                                                         |
| `--raw-stream-path <path>` | none                           | Path for the raw stream JSONL.                                                                                                                |

`--dev-ambient-channels` and `--claude-cli-logs` are deprecated aliases for
`--ambient-channels` and `--cli-backend-logs`.

`--force` does not replace a Gateway that already uses the same state directory.
Startup exits with code `78`, and the first Gateway keeps running. In an interactive
terminal, `--force` does stop a Gateway on the target port if it uses a different
state directory.

To replace a running Gateway, run `openclaw gateway restart` with the same profile,
state directory, and config file. Repeat the `--profile` option and any `OPENCLAW_`
environment variables you started that Gateway with. If it uses a custom state
directory, `--profile` alone can restart a different Gateway.

If you started the Gateway with `openclaw --dev gateway`, it uses the `dev` profile.
Restart it with `openclaw --dev gateway restart`. If you started it with
`openclaw gateway --dev`, run `openclaw gateway restart`, because `--dev` after
`gateway` does not select a profile.

For `--bind custom`, set `gateway.customBindHost` to an IPv4 address. Unless it is
`0.0.0.0`, the Gateway also needs `127.0.0.1` on the same port and fails to start
if either is in use. `lan`, `tailnet`, and `custom` use IPv4 only. An IPv6-only
host needs an IPv4 proxy in front of the Gateway.

## Reveal the configured token

Run this on the Gateway host when a client asks for the shared token:

```bash
openclaw gateway auth-token --show
```

It prints only the token and needs an interactive terminal; it refuses piped or
redirected output. Treat the output as a secret. `openclaw config get` always
hides the token.

If no token is configured, run `openclaw doctor --generate-gateway-token`, restart
the Gateway, and try again. If Windows PowerShell blocks the command, use
[`openclaw.cmd`](/platforms/windows#powershell-execution-policy).

<a id="recover-an-unverifiable-state-lock" />

## Wait for a previous container

A new Gateway container waits until the previous one stops or its heartbeat goes
stale. If the old container still runs, stop it. Do not remove the state lock. See
[Container restarts and replacements](/gateway/gateway-lock#container-restarts-and-replacements).

## Related

- [`openclaw gateway`](/cli/gateway)
- [Gateway runbook](/gateway)
- [Configuration](/gateway/configuration)
