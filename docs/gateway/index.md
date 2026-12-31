---
summary: "Runbook for the Gateway service, lifecycle, and operations"
read_when:
  - Running or debugging the gateway process
title: "Gateway runbook"
---

Start, check, and manage the Gateway service.

<CardGroup cols={2}>
  <Card title="Deep troubleshooting" icon="siren" href="/gateway/troubleshooting">
    Find a fix by symptom.
  </Card>
  <Card title="Configuration" icon="sliders" href="/gateway/configuration">
    Set up channels, models, and access.
  </Card>
  <Card title="Secrets management" icon="key-round" href="/gateway/secrets">
    Store and reload API keys and tokens.
  </Card>
  <Card title="Secrets plan contract" icon="shield-check" href="/gateway/secrets-plan-contract">
    Write a plan for `openclaw secrets apply`.
  </Card>
</CardGroup>

## 5-minute local startup

<Steps>
  <Step title="Start the Gateway">

```bash
openclaw gateway --port 18789
# print debug output
openclaw gateway --port 18789 --verbose
# stop another program that uses the port, then start
openclaw gateway --force
```

To replace a running Gateway, use `openclaw gateway restart` with the same profile, state directory, and config file. `openclaw gateway --force` does not do that, but in an interactive terminal it does stop a Gateway on the same port with a different state directory. See [Run options](/cli/gateway/running#options).

  </Step>

  <Step title="Verify service health">

```bash
openclaw gateway status
openclaw status
openclaw logs --follow
```

A healthy Gateway shows `Runtime: running`, a successful connectivity check, and the `Capability` you expect. `openclaw gateway status --require-rpc` also checks that it answers RPC calls.

  </Step>

  <Step title="Validate channel readiness">

```bash
openclaw channels status --probe
```

This tests each channel account live. If the Gateway is unreachable, it shows only what the config says.

  </Step>
</Steps>

Config changes apply while the Gateway runs. See [Config hot reload](/gateway/configuration/hot-reload).

## Runtime model

One Gateway process serves everything on one port: the WebSocket API, the HTTP APIs, plugin routes, hooks, and the Control UI.

- The default bind is `loopback`, so only the same machine can connect. In a container the default is `auto` (`0.0.0.0`). Tailscale Serve and Funnel always use `loopback`.
- Auth is required by default. Use `gateway.auth.token` / `gateway.auth.password` (or `OPENCLAW_GATEWAY_TOKEN` / `OPENCLAW_GATEWAY_PASSWORD`). Behind a reverse proxy that signs users in, use [`trusted-proxy`](/gateway/trusted-proxy-auth).

### Resource profile

<a id="resource-profile-and-worker-diagnostics" />

`gateway.resources.profile` is `auto` (default), `standard`, or `lean`. `auto` uses `lean` below 8 GiB of memory, which runs fewer workers in parallel. `openclaw status` shows the profile in use. See [resource profile configuration](/gateway/config-gateway#gateway.resources.profile).

### Module compile cache

Leave `NODE_COMPILE_CACHE` unset for the Gateway service. If you set it earlier for faster startup, it can block updates; see the [update recovery steps](/install/updating#startup-tuning-blocks-updates). `NODE_DISABLE_COMPILE_CACHE=1` turns the cache off completely.

To warm the cache before you switch to a new release, start and stop that release once with isolated state, on a loopback port, as the runtime user, from its final path. See [compile-cache environment policy](/help/environment#temporary-compile-cache).

## OpenAI-compatible endpoints

- `GET /v1/models`
- `GET /v1/models/{id}`
- `POST /v1/embeddings`
- `POST /v1/chat/completions`
- `POST /v1/responses`

`/v1/models` lists your agents, not provider models: `openclaw`, `openclaw/default` (the default agent), and `openclaw/<agentId>`. To use another provider model, send the `x-openclaw-model` header.

These endpoints use the Gateway port and Gateway auth. A valid credential has full operator access.

Admin HTTP RPC (`POST /api/v1/admin/rpc`) is a plugin route for tools that cannot use WebSocket. It is off by default. See [Admin HTTP RPC](/plugins/admin-http-rpc). To run one tool over HTTP, use [`POST /tools/invoke`](/gateway/tools-invoke-http-api).

### Port and bind precedence

| Setting      | Resolution order                                                                      |
| ------------ | ------------------------------------------------------------------------------------- |
| Gateway port | `--port` → `OPENCLAW_GATEWAY_PORT` → `gateway.port` → named-profile default → `18789` |
| Bind mode    | CLI/override → `gateway.bind` → `loopback` (or `auto` in containers)                  |

The `dev` profile defaults to `19001`; other named profiles derive their port from the name (`--profile <name>` or `OPENCLAW_PROFILE`). For `--profile dev`, `19001` overrides `gateway.port` unless `OPENCLAW_GATEWAY_PORT` is set.

Installed services keep their port. After changing `gateway.port`, run `openclaw gateway install --force --port <port>` with the Gateway's profile, container, and environment.

If you open the Control UI from another machine or through a proxy, add that origin to `gateway.controlUi.allowedOrigins`. Local origins are added for you.

<a id="hot-reload-modes" />

## Operator command set

```bash
openclaw gateway status
openclaw gateway status --deep   # adds a system-level service scan
openclaw gateway status --json
openclaw gateway install
openclaw gateway restart
openclaw gateway stop
openclaw secrets reload
openclaw logs --follow
openclaw doctor
```

`--deep` looks for extra Gateway services on the machine. It does not test the Gateway more deeply.

## Multiple gateways (same host)

Most people need one Gateway per machine. It can run many agents and channels. Run a second one only for isolation or as a rescue bot. Give each its own port, config, state directory, and workspace. See [Multiple gateways](/gateway/multiple-gateways).

`openclaw gateway status --deep` finds leftover Gateway services. `openclaw gateway probe` shows which Gateways answer, and warns about `multiple reachable gateway identities`.

## Remote access

Use Tailscale or a VPN if you can. Otherwise use an SSH tunnel:

```bash
ssh -N -L 18789:127.0.0.1:18789 user@gateway-host
```

Then connect clients locally to `ws://127.0.0.1:18789`.

<Warning>
A tunnel does not replace Gateway auth. Clients still need the token, password, or other login.
</Warning>

See: [Remote Gateway](/gateway/remote), [Authentication](/gateway/authentication), [Tailscale](/gateway/tailscale).

## Supervision and service lifecycle

Install the Gateway as a service so that it starts at boot and restarts after a crash.

<Tabs>
  <Tab title="macOS (launchd)">

```bash
openclaw gateway install
openclaw gateway status
openclaw gateway restart
openclaw gateway stop
```

To restart, use `openclaw gateway restart`, not `stop` followed by `start`.

`gateway stop` stops the Gateway until you start it or reboot. To keep it off after a reboot, use `openclaw gateway stop --disable`. If the command cannot confirm that the Gateway stopped, it prints a `launchctl bootout` command. Run that from a terminal in the desktop session of the user who owns the service.

The LaunchAgent label is `ai.openclaw.gateway`, or `ai.openclaw.<profile>` for a named profile.

If a multiline value such as a PEM key was cut off in the service environment, restore it in your config and run `openclaw gateway install --force`.

### Existing system LaunchDaemons

OpenClaw manages a LaunchAgent for one user. It does not manage system LaunchDaemons. If a LaunchDaemon in `/Library/LaunchDaemons` uses the same label, OpenClaw refuses to install, start, restart, or repair its own, even with `--force`, because the two would keep restarting the same Gateway. Use `openclaw gateway status --deep` to find it.

Keep only one of them:

- To keep the custom system LaunchDaemon, remove the user LaunchAgent, and set `OPENCLAW_SERVICE_REPAIR_POLICY=external` when you run Doctor so that it does not change services.
- To use the LaunchAgent, unload the system job with `sudo launchctl bootout system/<label>`, remove or relocate its actual plist, sign in to the macOS desktop as the target user, then run `openclaw gateway install`.

  </Tab>

  <Tab title="Linux (systemd user)">

```bash
openclaw gateway install
systemctl --user enable --now openclaw-gateway[-<profile>].service
openclaw gateway status
```

For persistence after logout, enable lingering:

```bash
sudo loginctl enable-linger $(whoami)
```

On a server without a desktop session, `systemctl --user` can fail to connect. Then:

1. Set `XDG_RUNTIME_DIR`: `export XDG_RUNTIME_DIR=/run/user/$(id -u)`.
2. On Debian or Ubuntu, install `dbus-user-session` and run `systemctl --user start dbus.socket`.
3. Check with `systemctl --user status`.

To write the unit yourself, for example for a custom install path:

```ini
[Unit]
Description=OpenClaw Gateway
After=network-online.target
Wants=network-online.target
StartLimitBurst=10
StartLimitIntervalSec=300

[Service]
ExecStart=/usr/local/bin/openclaw gateway --port 18789
Restart=always
RestartSec=5
RestartPreventExitStatus=78
TimeoutStopSec=330
TimeoutStartSec=30
SuccessExitStatus=0 143
OOMPolicy=continue
KillMode=mixed

[Install]
WantedBy=default.target
```

Keep `TimeoutStopSec` high enough for a clean shutdown. See [Systemd stop deadlines](/gateway/restart-recovery#systemd-stop-deadlines). To see the installed unit, run `systemctl --user cat openclaw-gateway.service` (or `openclaw-gateway-<profile>.service`).

  </Tab>

  <Tab title="Windows (native)">

```powershell
openclaw gateway install
openclaw gateway status --json
openclaw gateway restart
openclaw gateway stop
```

The service is a Scheduled Task named `OpenClaw Gateway`, or `OpenClaw Gateway (<profile>)`. If Windows does not allow the task, OpenClaw adds a launcher to your Startup folder instead.

  </Tab>

  <Tab title="Linux (system service)">

For a new unit, copy the user example to `/etc/systemd/system/openclaw-gateway[-<profile>].service`. In `[Service]`, set `User=` to the non-root account that owns the Gateway state and config (`gateway` in the examples). For repairs, keep the existing `User=`.

For a **root-owned global npm install**, use the npm section below.

**For other installs**, including [Bun-only](/install/bun#bun-only-installs), replace `ExecStart=` with the absolute path to the service account's installed `openclaw` command and the Gateway arguments:

```ini
[Service]
User=gateway
ExecStart="/path/to/openclaw" gateway --port 18789
```

The launcher can start the Gateway, but root package updates require `ExecStart=` to begin with an absolute Node or compatible Bun path. For Bun or pnpm, follow the [system-service update notes](/install/updating#linux-system-service-run-by-another-account).

**Root-owned global npm installs only**

Use a trusted root login and `PATH`. **Before running Node, npm or OpenClaw as root**, verify every executable and its code, including the entire OpenClaw package and nested `node_modules`. Require absolute, root-owned paths, including symlinks and targets. The service account must not be able to modify them or write to any parent directory.

The updater can prefer `<prefix>/bin/npm` or fall back to `PATH` (including for some version managers). It can also probe pnpm. Check both locations even if system npm is first on `PATH`. Use installation records, not npm, to substitute your OpenClaw prefix:

```bash
prefix="/usr/local"
namei -l "$(command -v node)" "$(command -v npm)" "$prefix/bin" "$prefix/lib/node_modules/openclaw/openclaw.mjs"
for file in "$prefix/bin/node" "$prefix/bin/npm"; do
  if [ -e "$file" ] || [ -L "$file" ]; then namei -l "$file"; fi
done
if command -v pnpm >/dev/null; then namei -l "$(command -v pnpm)"; fi
```

Check OpenClaw and **each** package manager's code tree with GNU find and Bash. Substitute all physical directories without trailing slashes:

```bash
for tree in "/usr/local/lib/node_modules/openclaw" "/usr/local/lib/node_modules/npm"; do
  find -P "$tree" \( ! -user root -o ! -type l -perm /022 -o \
    -type l ! -exec bash -c '
      target=$(realpath -e -- "$2") && [[ $2 != "$1" && $target == "$1/"* ]]
    ' _ "$tree" {} \; \) -print
done
```

**Stop** on any error, unexpected permissions or output from `find`. It reports non-root owners, group or other write access (excluding symlink modes), symlinked roots and links that fail to resolve inside their tree. Check ACLs and intermediate symlink paths separately. For split installations, verify dependencies outside the trees with your distribution's package manager. If unsure, use a root-owned system Node and reinstall from a trusted source, then repeat both checks.

For a custom `--prefix`, set `export npm_config_prefix="/your/install/prefix"` before the probe.

From that root shell, check both paths as the unit's `User=` (replace `gateway` with that account):

```bash
sh -ec '
  [ "$(id -u)" = 0 ] || { echo "Use the root installation environment" >&2; exit 1; }
  modules=$(npm root -g)
  entry="$modules/openclaw/openclaw.mjs"
  [ -f "$entry" ] || { echo "Missing $entry; check the npm prefix" >&2; exit 1; }
  node=$(node -p "process.execPath")
  # Keep trailing blank lines when capturing both streams.
  result=$(runuser -u gateway -- "$node" "$entry" --version 2>&1 && printf .) ||
    { printf "%s\n" "$result" >&2; exit 1; }
  result=${result%.}
  printf "%s" "$result" >&2
  printf "%s" "$result" | awk "
    /^OpenClaw [0-9]+[.][0-9]+[.][0-9]+([-+][[:alnum:].+-]+)?( [(][[:xdigit:]]+[)])?$/ { version = 1 }
    END { exit !(NR == 1 && version) }"
  printf "%s\n" "$node" "$entry"
'
```

The probe prints both paths only if the selected Node runs OpenClaw without a warning or retry. **Stop if either path is missing.** If you see `Retrying with`, use the named Node only if it is root-owned and passes the checks above. Put that Node or another compatible, root-owned system Node first on `PATH` and repeat **all** checks, including the tree checks. If the package is private to root, reinstall the same version under a shared, root-owned prefix and repeat the checks.

Before editing `ExecStart=` or restarting, match both paths to the checked installation and verify that Node satisfies `engines.node` for both the installed and target versions. Restarting interrupts service. Copy both paths into `ExecStart=`, keeping the quotes:

```ini
[Service]
User=gateway
ExecStart="/usr/local/bin/node" "/usr/local/lib/node_modules/openclaw/openclaw.mjs" gateway run --port 18789
```

**All installs**

<Warning>
Use a non-root account. Without `User=`, the Gateway and every command its agents run would run as root.
</Warning>

OpenClaw reads state and config from that account's home. For other locations, set `OPENCLAW_STATE_DIR` and `OPENCLAW_CONFIG_PATH` in the unit.

Do not install a user service for the same profile or port too. Set `OPENCLAW_SERVICE_REPAIR_POLICY=external` so that Doctor leaves services alone. To repair, stop the unit with `sudo systemctl stop`, run `openclaw doctor --fix` as the `User=` account, then start the unit again.

After setting `ExecStart=`, enable a new unit as root (substitute your unit name):

```bash
systemctl daemon-reload &&
  systemctl enable --now openclaw-gateway.service
```

**Repair and updates: root-owned global npm installs only**

If an [update](/install/updating#linux-system-service-run-by-another-account) refused the launcher, repair the unit as above, preserving its arguments. Repeat all checks, including both npm locations, before every update.

For retries and routine updates, replace the example paths below with both paths printed by the probe. They must match `ExecStart=`. Use your unit name in both `systemctl restart` and `OPENCLAW_SYSTEMD_UNIT`. Keep your profile and update options. Other Gateways sharing the package can restart when they detect its replacement. For routine updates, run only the last command after the checks.

```bash
systemctl daemon-reload &&
  systemctl restart openclaw-gateway.service &&
  OPENCLAW_SYSTEMD_UNIT=openclaw-gateway.service "/usr/local/bin/node" "/usr/local/lib/node_modules/openclaw/openclaw.mjs" update --yes
```

  </Tab>
</Tabs>

The Gateway exits with code `78` when the config is invalid. The systemd unit above then stops until you fix it. After repeated failed starts, the Gateway starts without channels so that you can inspect and repair it. See [Restart recovery](/gateway/restart-recovery#safety-valves-and-observability).

## Dev profile quick path

```bash
openclaw --dev setup
openclaw --dev gateway --allow-unconfigured
openclaw --dev status
```

The dev profile has its own state and config and uses port `19001`.

<a id="safety-guarantees" />

## Protocol quick reference (operator view)

- The first message must be `connect`. The Gateway answers with `hello-ok`, which holds a snapshot and size limits. It closes the connection after any other first message.
- Send requests as `req(method, params)`. You get `res(ok/payload|error)`.
- Agent runs answer twice: `status:"accepted"` at once, then `status:"ok"|"error"` at the end, with `agent` events in between.
- Events are not replayed. If you miss some, refresh `health` and `system-presence`.
- The Gateway sends a `shutdown` event before it closes.

See [Gateway protocol](/gateway/protocol).

<a id="liveness" />
<a id="readiness" />
<a id="gap-recovery" />

## Operational checks

```bash
openclaw gateway status
openclaw channels status --probe
openclaw health
```

For HTTP checks and uptime monitors, see [Health checks](/gateway/health#http-checks).

## Common failure signatures

| Signature                                                      | Likely issue                                                                  |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `refusing to bind gateway ... without auth`                    | Non-loopback bind without a valid gateway auth path                           |
| `another gateway instance is already listening` / `EADDRINUSE` | Port conflict                                                                 |
| `Gateway start blocked: set gateway.mode=local`                | Config set to remote mode, or `gateway.mode` is missing from a damaged config |
| `unauthorized` during connect                                  | Auth mismatch between client and gateway                                      |

For more, see [Gateway troubleshooting](/gateway/troubleshooting).

## Related

- [Configuration](/gateway/configuration)
- [Gateway troubleshooting](/gateway/troubleshooting)
- [Background exec and process tool](/gateway/background-process) — the agent-facing exec and process tool, not a Gateway service control
- [Health](/gateway/health)
- [Doctor](/gateway/doctor)
- [Authentication](/gateway/authentication)
- [Remote access](/gateway/remote)
- [Secrets management](/gateway/secrets)
- [CLI backends](/gateway/cli-backends) — running an external CLI agent as a Gateway backend
