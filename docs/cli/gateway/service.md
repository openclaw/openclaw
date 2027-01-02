---
summary: "Install, start, stop, and repair the background Gateway service"
read_when:
  - Managing the Gateway as a native OS service
  - Recovering an unreadable native service definition
  - Installing the Gateway service through a wrapper
title: "Manage the Gateway service"
sidebarTitle: "Service"
---

Run the Gateway in the background with launchd (macOS), systemd (Linux), or Task
Scheduler (Windows). Part of the [`openclaw gateway`](/cli/gateway) reference.

## Manage the Gateway service

```bash
openclaw gateway install     # install and start
openclaw gateway start       # start and wait until it is ready
openclaw gateway status      # check it
openclaw gateway restart
openclaw gateway stop
openclaw gateway uninstall   # keeps config, plugins, sessions, and workspaces
```

<a id="command-options" />

| Command             | Options                                                                                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gateway install`   | `--port`, `--runtime <node\|bun\|standalone>`, `--runtime-path <path>`, `--token`, `--wrapper <path>`, `--allow-unconfigured`, `--force`, `--json` |
| `gateway start`     | `--json`                                                                                                                                           |
| `gateway stop`      | `--disable` (macOS), `--force`, `--json`                                                                                                           |
| `gateway restart`   | See [Restart the Gateway](/cli/gateway/restart-and-supervision#restart-the-gateway)                                                                |
| `gateway uninstall` | `--json`                                                                                                                                           |
| `gateway status`    | See [`gateway status`](/cli/gateway/query#gateway-status)                                                                                          |

Install notes:

- `--force` reinstalls an existing service and may restart a running Gateway.
- `--port` also saves a new port as `gateway.port`, so other commands find the Gateway.
  `OPENCLAW_GATEWAY_PORT` still takes precedence.
- If you move a Windows Gateway to a port that is in use, the install fails and the
  current Gateway keeps running.
- From `npx`, `pnpm dlx`, or another temporary copy, the service uses a permanent
  copy in the state directory (`~/.openclaw/npm` by default). `openclaw update`
  updates it.
- On macOS, Linux, and Windows, the first install can also make `openclaw` available
  in new shells. An existing `openclaw` command is not changed. If your PATH cannot be
  updated, the command prints the manual step.
- On Linux, units are written to `$XDG_CONFIG_HOME/systemd/user`, or
  `~/.config/systemd/user`. If you set `XDG_CONFIG_HOME`, use the same value in your
  shell and in the systemd user manager.

<a id="lifecycle-behavior" />

### Start, stop, and restart

**Start.** `gateway start` waits for a healthy Gateway. It reports
`already-running` when one is ready. If the Gateway is still starting at the
deadline, it reports `still-starting` and exits with code `2`. The service keeps
running; check `openclaw gateway status --deep` before you restart it.

**Stop.**

- A non-interactive shell must pass `--force`.
- On macOS, the service starts again at the next login. `gateway stop --disable`
  keeps it off until you run `gateway start`.
- On Linux, the service stays stopped until you start it, or until the next login or
  boot.
- If a Gateway has been stuck in startup for more than five minutes, `gateway stop`
  can still stop it. Do not delete lock files.
- `gateway stop` succeeds when no service is installed. `start` and `restart` print
  install instructions and exit nonzero.

**Restart.** Use `gateway restart`, not `stop` followed by `start`.

`stop`, `restart`, and `uninstall` work even when the config is invalid. `start`
does not. Set `OPENCLAW_DEBUG=1` to see a stack trace when a startup check fails.

On Windows, `gateway start` turns a disabled Scheduled Task back on.

**Service files you edited yourself.**

- `gateway restart --preserve-definition` restarts without rewriting the service
  files. On macOS, use it after you change the LaunchAgent's `Program` key.
- On Linux, `start` and `restart` refuse a repair when your own drop-in overrides
  the command or working directory. Check it with
  `systemctl --user cat <unit>.service`, then change or remove the drop-in.
  `Environment=` drop-ins are fine.
- If `start` or `restart` says that your shell uses a different state directory,
  config path, or port than the service, unset those variables. To change the
  service instead, run `openclaw gateway install --force`.
- If `restart` warns that an environment value differs from your config, run
  `openclaw gateway install --force`.

**Logs.** Start, stop, and restart events are recorded in
`<state-dir>/logs/gateway-restart.log`. A restart that fails its health check
returns `result: "restart-health-failed"` with `--json`.

If a Windows command cannot confirm that the port is free, run
`openclaw gateway status --deep` before you retry.

### Linux maintenance holds

If you masked the unit, OpenClaw will not start it or remove the mask. Unmask it
**before** you update:

```bash
systemctl --user unmask openclaw-gateway.service
openclaw update
```

For another profile or a system service, use the unit name from
`openclaw gateway status --deep`. If the unit was masked during an update, remove
the mask and run `openclaw gateway start`.

### Recover an unreadable native service definition

`SERVICE_DEFINITION_UNKNOWN` means that OpenClaw cannot read the service files or
the service manager. `--force` does not help. First restore access, then check
`openclaw gateway status --deep` from the account and profile that own the service.

If the service file itself is damaged, back it up, together with any environment
values stored only there. Then, from a terminal outside the Gateway:

```bash
openclaw gateway uninstall
openclaw gateway install
openclaw gateway start
openclaw gateway health
```

You must supply service-only environment values again.

If a Windows uninstall fails because `gateway.cmd` is missing, restore it from a
backup, stop the Gateway, and retry.

### Lifecycle requests from Gateway chat

You can ask OpenClaw in chat to restart or stop the Gateway you are talking to, and
approve the request. A stop reports **Scheduled Gateway stop**, lets active work finish for a short time,
and then stops it. The chat may disconnect before you see a reply. If the stop
cannot be prepared, the Gateway keeps running and returns an error.

After an unexpected disconnect, check `openclaw gateway status` from a terminal
before you try again. A Gateway under an external supervisor must be stopped there.

<a id="service-runtime" />

### Pin the service runtime

Node is the default and recommended runtime. Bun 1.4.4 or later is optional:

```bash
openclaw gateway install --runtime bun
```

`--runtime standalone` is for the standalone OpenClaw build.

Reinstalls and updates keep the current runtime while it is supported. If it was
removed, OpenClaw picks a supported Node.

To always use one executable, pin it:

```bash
openclaw gateway install --runtime-path "/absolute/path/to/node" --force
```

The path must be absolute. Reinstalls, updates, and repairs keep the pin, and a
missing or unsupported pin fails with an error. To remove the pin, run
`openclaw gateway install --runtime node --force`. A
[wrapper](#install-with-a-wrapper) overrides a pin.

If you switch Node versions with a version manager, status and Doctor may report
that the service uses a Node from another version. Stop the service and pin the
right Node with `--runtime-path`. If you removed the old version on macOS while the
Gateway was stopped, run `openclaw gateway start` from the new installation.

### Repair a LaunchAgent environment wrapper

On macOS, if `gateway status` reports a missing environment-file argument, or the
log says **Invalid LaunchAgent environment file**:

1. Back up the plist and the service environment file. Keep any values that exist
   only there.
2. Run `openclaw gateway install --force` from the account and profile that own the
   service. If you had pinned a runtime, add `--runtime-path` again.
3. Check `openclaw gateway status` and `openclaw health`.

### Install with a wrapper

Use a wrapper to start the service through another program, for example a secrets
manager. The wrapper gets the Gateway arguments and must run `openclaw` with them.

```bash
cat > ~/.local/bin/openclaw-doppler <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
exec doppler run --project my-project --config production -- openclaw "$@"
EOF
chmod +x ~/.local/bin/openclaw-doppler

openclaw gateway install --wrapper ~/.local/bin/openclaw-doppler --force
openclaw gateway restart
```

You can also set `OPENCLAW_WRAPPER` when you run `gateway install`. Later
reinstalls, updates, and repairs keep the wrapper. Before installing or removing
one, check the service from the owning account and profile.

- Run `openclaw gateway status --no-probe` and save the original command,
  runtime and port after `--port`. Pass that port on every forced reinstall
  if it is saved only in the service command. After you install a wrapper,
  status shows the wrapper instead of the original launcher. If the service
  is already wrapped, consult the wrapper and your install records before
  choosing a command to remove it.
- Run `openclaw gateway status --runtime-intent-only`. The launch command alone
  cannot tell you whether the runtime is pinned. In the JSON, check that
  `service.runtimeIntent.status` is `known`. If it is missing or unknown,
  resolve the inspection problem first. For `migrationPending`, run
  `openclaw doctor` and check again.
- If `service.runtimeIntent.pin` is present, save its `runtime` and `path`.
  Passing `--runtime` alone clears the pin. When removing the wrapper, supply
  both `--runtime` and `--runtime-path` with those values.

To remove a wrapper from an unpinned Node service on port `19001`, run

```bash
OPENCLAW_WRAPPER= openclaw gateway install --runtime node --port 19001 --force
openclaw gateway restart
```

Use your recorded port. For unpinned Bun, replace `--runtime node` with
`--runtime bun`. These family-only flags select an executable again; they can
choose a different Node or Bun even when the original remains installed.
To keep the recorded executable, add `--runtime-path /absolute/path/to/node`
or the corresponding Bun path. This pins a previously unpinned service.
For an existing pin, use the saved pair, for example
`--runtime bun --runtime-path /absolute/path/to/bun`. For standalone, use
`--runtime standalone --runtime-path /absolute/path/to/standalone-aot/openclaw`
with the recorded executable from the [complete standalone artifact](/install/standalone#managed-gateway-service).
This also works when the CLI removing the wrapper comes from npm.

#### Set the macOS LaunchAgent umask

The macOS LaunchAgent sets `Umask` to `077` (`63` in the plist), and the Gateway
and its child processes inherit it. Files they create in a shared directory can
then be inaccessible to another account. OpenClaw can replace manual plist edits
when it reinstalls or repairs the service.

If you already use a wrapper, add `umask 007` before its final `exec` and restart
the Gateway. Keep any existing environment or secrets setup.

The following example is only for a packaged Node installation without a
wrapper or custom working directory. A source checkout can depend on its
working directory to resolve `--import tsx`. Do not use this recipe for it.

From the account and profile that own the Gateway, record the service settings
as described above. Replace the sample paths with the installed Node and CLI
paths from `Command:`, keep any runtime options before the CLI path, and use
the recorded port. Putting the same Node directory first on `PATH` also
preserves the runtime for child commands that use `/usr/bin/env node`.
The example creates a new wrapper and prints its path. Save it for later.

```bash
(
set -e
mkdir -p "$HOME/.local/bin"
wrapper=$(mktemp "$HOME/.local/bin/openclaw-shared.XXXXXXXX")
printf '%s\n' "$wrapper"
cat > "$wrapper" <<'EOF_WRAPPER'
#!/bin/sh
node_bin="/absolute/path/to/node"
export PATH="${node_bin%/*}:$PATH"
umask 007
exec "$node_bin" "/absolute/path/to/openclaw/dist/index.js" "$@"
EOF_WRAPPER
chmod 700 "$wrapper"
openclaw gateway install --port 19001 --wrapper "$wrapper" --force
openclaw gateway restart
)
```

The wider umask also applies to new Gateway state files. Use it only with a
trusted group. File modes and directory permissions still limit access.
Removing the added `umask 007` line restores the wrapper's previous behavior.
An existing wrapper may already set a different mask. To explicitly restore
the private default, put `umask 077` immediately before the final `exec`.
After either edit, run `openclaw gateway restart`. This keeps the same launcher
and port.
If you also want to remove a dedicated wrapper, follow the removal steps above
with your recorded runtime and port. To keep the same launcher without adding
a runtime pin, keep the wrapper and set `umask 077` in it instead.

### Inside distrobox or Toolbx

A service installed inside a distrobox or Toolbx container would run on the host.
`gateway install` and `node install` are therefore refused there without a wrapper
(`result: "container-shares-host-manager"` with `--json`). Run
`openclaw gateway run` or `openclaw node run` in the container, or install OpenClaw
on the host.

### Managed Gateway heap sizing

`gateway install` sets a memory limit for the JavaScript heap when none is set. It
uses about half of the available memory, or of the container limit:

| Available memory | Heap limit |
| ---------------- | ---------- |
| 1 GiB            | 768 MiB    |
| 4 GiB            | 2 GiB      |
| 32 GiB           | 8 GiB      |
| 64 GiB           | 16 GiB     |
| 128 GiB          | 32 GiB     |

This is a ceiling, not reserved memory, and it does not limit total process memory.
It is chosen at install time. Reinstalls, updates, and Doctor keep an existing
value.

The service clears other `NODE_OPTIONS`. To set your own, use a systemd
`Environment=` drop-in or a [wrapper](#install-with-a-wrapper). Do not edit the
generated service environment.

The limit does not apply to `gateway run`, Docker, custom supervisors, Bun, or node
hosts. See [memory troubleshooting](/gateway/troubleshooting#gateway-exits-during-high-memory-use).

### Auth and SecretRefs at install time

- If the Gateway uses a token from a SecretRef, `gateway install` checks that it
  resolves but does not save the token in the service. If it does not resolve, the
  install stops.
- If both `gateway.auth.token` and `gateway.auth.password` are set, set
  `gateway.auth.mode` first. Otherwise the install stops.
- To use a password, set `gateway.auth.password` or put it in the config `env`. An
  `OPENCLAW_GATEWAY_PASSWORD` that exists only in your shell is not enough.
- For `gateway run`, prefer `OPENCLAW_GATEWAY_PASSWORD`, `--password-file`, or a
  SecretRef over `--password`. Other users of the computer can see `--password`.

## Related

- [`openclaw gateway`](/cli/gateway)
- [Restart and supervision](/cli/gateway/restart-and-supervision)
- [Gateway troubleshooting](/gateway/troubleshooting)
