---
summary: "The managed gateway service not running, macOS launchd faults, and high-memory exits"
title: "Gateway service and process"
sidebarTitle: "Gateway service and process"
read_when:
  - The gateway service is not running or will not stay up
  - A macOS Gateway stalls until you touch the dashboard, or duplicate LaunchAgents fight each other
  - The Gateway exits under high memory use and you need heap sizing guidance
---

## Gateway service not running

Use when the service is installed but the process does not stay up.

```bash
openclaw gateway status
openclaw status
openclaw logs --follow
openclaw doctor
openclaw gateway status --deep   # also scan system-level services
```

Look for:

- `Runtime: stopped` with exit hints.
- Service config mismatch (`Config (cli)` vs `Config (service)`).
- Port/listener conflicts.
- Extra launchd/systemd/schtasks installs when `--deep` is used.
- `Other gateway-like services detected (best effort)` cleanup hints.

<AccordionGroup>
  <Accordion title="Common signatures">
    - `Gateway start blocked: set gateway.mode=local` or `existing config is missing gateway.mode` → set `gateway.mode="local"` in your config, or run `openclaw onboard --mode local`. If the key disappeared, the config file may have been overwritten.
    - `refusing to bind gateway ... without auth` → non-loopback bind without a valid gateway auth path (token/password, or trusted-proxy where configured).
    - `another gateway instance is already listening` / `EADDRINUSE` → port conflict.
    - `Other gateway-like services detected (best effort)` → stale or parallel launchd/systemd/schtasks units exist. Most setups should keep one gateway per machine; if you do need more than one, isolate ports + config/state/workspace. See [/gateway#multiple-gateways-same-host](/gateway#multiple-gateways-same-host).
    - `System-level OpenClaw gateway service detected` from doctor → a systemd system unit exists while the user-level service is missing. Remove or disable the duplicate before allowing doctor to install a user service, or set `OPENCLAW_SERVICE_REPAIR_POLICY=external` if the system unit is the intended supervisor.
    - `Gateway service port does not match current gateway config` → the installed supervisor still pins the old `--port`. Run `openclaw doctor --fix` or `openclaw gateway install --force`, then restart the gateway service.

  </Accordion>
</AccordionGroup>

Related:

- [Background exec and process tool](/gateway/background-process)
- [Configuration](/gateway/configuration)
- [Doctor](/gateway/doctor)

## Older Gateway still running after an npm upgrade

If an older Gateway is still running after you install a newer package, `openclaw gateway restart` can ask you to stop and start it instead. Use the same account and profile as usual:

```bash
openclaw gateway stop --force
openclaw gateway start
```

The Gateway is offline briefly. `--force` lets the command run in a non-interactive shell. If start reports a config problem, follow its repair hint.

## Unexpected Gateway exits

The service can restart a crashed Gateway so fast that everything looks normal. To see past crashes, run `openclaw gateway status` (the last ten) or `openclaw doctor`. The next startup also logs `previous Gateway run ended unexpectedly`, with the signal or exit code if known.

Compare the crash time with your system journal and the Gateway logs. `cause unknown` means that no evidence was found.

systemd, launchd, and Windows Scheduled Tasks restart the Gateway, but stop trying after repeated fast crashes. A Gateway you started in a terminal does not restart. See [unexpected exit records](/gateway/restart-recovery#unexpected-exits).

## macOS gateway silently stops responding, then resumes when you touch the dashboard

Channels on a Mac go quiet for minutes or hours, then come back when you open the Control UI or connect with SSH. This happens when the network drops during sleep, the Gateway crashes, and macOS stops restarting it until someone uses the machine.

```bash
ls ~/.openclaw/logs/stability/ | tail -5
openclaw gateway stability --bundle latest
pmset -g log | grep -iE "sleep|wake|maintenance" | tail -50
launchctl print gui/$UID/ai.openclaw.gateway | grep -E "state|last exit|runs"
```

Look for:

- `*-uncaught_exception.json` files in `~/.openclaw/logs/stability/` with an `error.code` such as `ENETDOWN`, `ENETUNREACH`, `EHOSTUNREACH`, or `ECONNREFUSED`.
- `Entering Sleep state due to 'Maintenance Sleep'` in the `pmset` log at the time of the crash.
- `state = not running` in the `launchctl` output, with a high `runs` count.

What to do:

1. **Upgrade** if your version is older than `2026.5.26`. Newer versions log these network errors and keep running.
2. **Reduce sleep** on a Mac that is always on:

   ```bash
   sudo pmset -a sleep 0 disksleep 0 standby 0 powernap 0
   ```

   macOS can still sleep briefly for maintenance.

3. **Add a check** that starts the Gateway if macOS stopped it. Run this every 5 minutes from cron or a LaunchAgent:

   ```bash
   state=$(launchctl print gui/$UID/ai.openclaw.gateway 2>/dev/null | awk -F'= ' '/state =/ {print $2; exit}')
   if [ "$state" != "running" ]; then
     launchctl kickstart -k gui/$UID/ai.openclaw.gateway
   fi
   ```

Related:

- [macOS platform notes](/platforms/macos)
- [Logging](/gateway/logging)
- [Doctor](/gateway/doctor)

## macOS LAN commands fail with No route to host

If LAN commands fail with `EHOSTUNREACH` from the Gateway but work in Terminal, the Gateway may not have the macOS **Local Network** permission. Doctor does not check this. See [Local Network access for the Gateway](/platforms/mac/permissions#local-network-access-for-the-gateway). Routing, firewall, and device problems can give the same error.

## macOS launchd supervisor loop with duplicate gateway/node LaunchAgents

The Gateway restarts every few seconds, health checks switch between healthy and unavailable, and messages stop. This can happen when both the `ai.openclaw.gateway` and `ai.openclaw.node` LaunchAgents are active.

```bash
for i in 1 2 3 4; do
  ps aux | grep 'openclaw.*index.js' | grep -v grep | awk '{print $2}'
  sleep 10
done

openclaw gateway status --deep
openclaw node status
launchctl print gui/$UID/ai.openclaw.gateway | grep -E 'state|last exit|runs'
tail -n 80 ~/Library/Logs/openclaw/gateway.log
```

Look for:

- The Gateway process ID changes during the 30-second check.
- `EADDRINUSE`, `another gateway instance is already listening`, or repeated restart lines in `gateway.log`.
- Both `ai.openclaw.gateway.plist` and `ai.openclaw.node.plist` in `~/Library/LaunchAgents/`.

What to do:

1. If this Mac does not need node features, remove the node service. **Skip this step** if you use them:

   ```bash
   openclaw node uninstall
   ```

2. Install a wrapper that clears the launchd variables. Do not edit files in `~/.openclaw/service-env/`; OpenClaw overwrites them:

   ```bash
   mkdir -p ~/.local/bin
   cat >~/.local/bin/openclaw-launchd-workaround <<'EOF'
   #!/bin/sh
   set -eu
   unset OPENCLAW_LAUNCHD_LABEL LAUNCH_JOB_LABEL LAUNCH_JOB_NAME XPC_SERVICE_NAME || true
   exec openclaw "$@"
   EOF
   chmod 700 ~/.local/bin/openclaw-launchd-workaround

   openclaw gateway install \
     --wrapper ~/.local/bin/openclaw-launchd-workaround \
     --force
   ```

   OpenClaw keeps the wrapper through reinstalls, updates, and Doctor repairs.

3. Check that the Gateway is stable. The process ID should stay the same:

   ```bash
   openclaw gateway status --deep --require-rpc

   for i in 1 2 3 4; do
     ps aux | grep 'openclaw.*index.js' | grep -v grep | awk '{print $2}'
     sleep 10
   done
   ```

4. To remove the wrapper later:

   ```bash
   OPENCLAW_WRAPPER= openclaw gateway install --force
   rm ~/.local/bin/openclaw-launchd-workaround
   ```

Related:

- [Gateway on macOS](/platforms/mac/bundled-gateway)
- [Doctor](/gateway/doctor)
- [Gateway CLI](/cli/gateway)

## Native aborts on Linux (SIGABRT)

`malloc(): invalid next->prev_inuse (unsorted)` with systemd `status=6/ABRT` means memory corruption in native code. It is not an out-of-memory kill. To find the cause, set up a core dump **before** the next crash.

<Warning>
Core files contain process memory, including credentials and messages. Keep them private.
</Warning>

1. Allow core files. For a user service, use `systemctl --user` without `sudo`:

   ```bash
   sudo systemctl edit openclaw-gateway.service
   # Add:
   # [Service]
   # LimitCORE=infinity
   sudo systemctl daemon-reload
   ```

2. Restart the Gateway when convenient, then check `Max core file size` in `/proc/<gateway-pid>/limits`.
3. Run `sysctl kernel.core_pattern` to see which tool saves core files:

   - **systemd-coredump:** check the size limits in `coredump.conf`, because a Gateway core can be several gigabytes. After a crash, run `sudo coredumpctl info <crashed-pid>`.
   - **Apport:** check `/var/log/apport.log` and `/var/crash`. An old report for the same program can block a new one. Move it to a private directory.
   - **Neither:** save core files to a private directory. This affects every process on the host, so restore the old value afterwards:

     ```bash
     sudo install -d -m 0700 -o <gateway-user> -g <gateway-group> /var/lib/openclaw-cores
     sudo sysctl -w 'kernel.core_pattern=/var/lib/openclaw-cores/core.%e.%p.%t'
     ```

4. After a crash, open the core with the same Node binary (`gdb /path/to/node /path/to/core`) and run `thread apply all bt`.

In a bug report, include the stack traces, crash time, OpenClaw version, and the `native runtime` and `worker startup state` lines from the startup log. Remove private data first. Do not test this by aborting the live Gateway.

## Gateway exits during high memory use

The Gateway disappears under load, or the service reports an out-of-memory restart.

```bash
openclaw gateway status --deep
openclaw logs --follow
openclaw gateway stability --bundle latest
openclaw gateway diagnostics export
```

Look for:

`memory pressure: level=critical` in the logs. Its `reason` tells you where to look:

| Reason           | Meaning and fix                                                                                                                                    |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `heap_threshold` | JavaScript memory is nearly full. Run less work at once or shorten sessions. Then compare the `Gateway heap:` values in `openclaw gateway status`. |
| `rss_growth`     | Memory keeps growing. Look for a large import, very large tool output, repeated retries, or many queued runs.                                      |
| `rss_threshold`  | The whole process uses too much memory for this machine.                                                                                           |

These warnings do not restart the Gateway or save a bundle. After an event, run `openclaw gateway diagnostics export`, and review the file before you share it.

To see what is using memory right now, an administrator can run `openclaw gateway call diagnostics.heapProfile --timeout 30000`. See [Sampling heap profile](/gateway/diagnostics#sampling-heap-profile).

### Raise the heap limit

Node's default limit can be about 4 GiB, even on a large host. Make sure the machine has enough memory before you raise it.

- **Managed service:** see [managed Gateway heap policy](/cli/gateway#manage-the-gateway-service). Reinstalling keeps a stored heap value.
- **Foreground:**

  ```bash
  NODE_OPTIONS="--max-old-space-size=16384" openclaw gateway run
  ```

- **Docker or your own supervisor:** put `--max-old-space-size=16384` right after `node`, or set `NODE_OPTIONS` in the container or process environment. Processes started by the Gateway also inherit `NODE_OPTIONS`.

Setting it in OpenClaw config or a `.env` file has no effect on a foreground Gateway, because Node has already started.

### Linux memory fragmentation

On Linux with glibc, managed services and the Docker image set `MALLOC_ARENA_MAX=2` to reduce memory use. To change it, set the variable in the service or container environment, for example `docker run -e MALLOC_ARENA_MAX=4 ...`, and restart the Gateway.

A systemd service that OpenClaw installed before 2026.12.1 normally gets the variable at its first restart after an update. To opt out, set another value instead of removing the variable. If the Gateway still runs without it, for example from a unit you wrote yourself, add `Environment=MALLOC_ARENA_MAX=2` to the service's unit, reload systemd with `daemon-reload`, and restart the service.

When you start the Gateway yourself, from a shell or another process manager, set the variable before it starts:

```bash
MALLOC_ARENA_MAX=2 openclaw gateway run
```

Setting it in OpenClaw config or a `.env` file is too late, because glibc reads it once at process start. A lower limit saves memory but can slow down work that allocates a lot. Try `4` if you notice that.

Related:

- [Gateway health](/gateway/health)
- [Diagnostics export](/gateway/diagnostics)
- [Sessions](/cli/sessions)
