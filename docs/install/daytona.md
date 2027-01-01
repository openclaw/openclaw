---
summary: "Reconnect to an existing Daytona 0.x sandbox, renew its signed preview URL, or update the Gateway"
title: "Maintain an existing Daytona sandbox"
hidden: true
---

<a id="what-you-need" /><a id="install-the-daytona-cli" /><a id="authenticate" />
<a id="macos-%2F-linux" /><a id="windows" /><a id="create-a-sandbox" /><a id="run-onboarding" />

These steps are for an existing sandbox created with Daytona CLI 0.x. Use the
[0.x CLI](https://www.daytona.io/docs/tools/cli#installation) (`daytona-v0`), not the 2.x CLI.
If this computer is not signed in, follow Daytona's
[0.x CLI login instructions](https://www.daytona.io/docs/tools/cli) using your
Daytona API key. Keep the key private. Substitute your sandbox name and Gateway
port for `openclaw` and `18789`. For a new deployment, see [Linux server](/vps).

<a id="connect-via-ssh" /><a id="sandbox-auto-stopped" />
<a id="gateway-not-running-after-sandbox-restart" /><a id="gateway-port-not-reachable" />

## Reconnect

If the sandbox stopped, run `daytona-v0 start openclaw` on your computer.
Connect with `daytona-v0 ssh openclaw`. In the sandbox, check `openclaw gateway health`.
If the Gateway did not start, [start it once](#start-the-gateway).

## Stop and resume the sandbox

Before stopping, check your sandbox's auto-delete and retention settings in
Daytona. An auto-delete interval of `0` deletes the sandbox immediately when it
stops; other enabled intervals can delete it later. [Back up OpenClaw](/install/backups)
and any other important sandbox data to a safe location outside the sandbox. Do
not stop it if you need to retain the sandbox and cannot confirm its retention.
See [Daytona's sandbox lifecycle documentation](https://www.daytona.io/docs/sandboxes#auto-delete-sandboxes)
for details. Stopping a sandbox does not necessarily eliminate all charges.

Once you have confirmed it is safe to stop, run `daytona-v0 stop openclaw` on
your computer. To resume a retained sandbox, run `daytona-v0 start openclaw`,
then [reconnect](#reconnect) and start the Gateway if needed.

<a id="allow-the-preview-url-origin" /><a id="troubleshooting" /><a id="security" />

## Preview URL expired

On your computer, request a new signed URL. Keep it private.

```bash
daytona-v0 preview-url openclaw --port 18789 --expires 86400
```

Each URL has a new host. In the sandbox, replace the old origin in
`gateway.controlUi.allowedOrigins` with the new HTTPS origin, without a path,
query, or trailing slash. Keep any other trusted origins. For a single origin,
replace the example below with your new origin:

```bash
openclaw config set gateway.controlUi.allowedOrigins '["https://preview.example.test"]' --strict-json
```

<a id="open-the-dashboard" /><a id="approve-your-device" />

Open the full signed URL and [sign in and pair the browser](/web/control-ui#open-it).
If the Gateway has not reloaded the setting, [restart it](#start-the-gateway).

## Updating

[Back up OpenClaw](/install/backups) first. On the original `daytona-medium`
snapshot, `openclaw update` cannot write to the global npm directory. In the
sandbox, [stop the Gateway](#stop-the-gateway) before updating. On npm 11.15 and
earlier, omit `--allow-scripts=openclaw`.

```bash
sudo env "PATH=$PATH" npm install --global openclaw@latest --allow-scripts=openclaw
openclaw doctor
```

After the update, [start the Gateway](#start-the-gateway) and check its health.

## Stop the Gateway

If a supervisor runs the Gateway, use the supervisor to stop it. For a manual
start, press Ctrl+C in the original terminal. If the process is detached, look
for the listener on the configured Gateway port in the sandbox (replace `18789`
if needed):

```bash
ss -ltnp '( sport = :18789 )'
```

For the PID shown, inspect its owner and full command with
`ps -p <pid> -o user=,pid=,args=`. Only if both checks confirm the exact
Gateway process, send `kill -TERM <pid>` and wait until it exits before updating
or starting a replacement. If the PID or command is unavailable or unclear, do
not guess or stop unrelated processes; use the supervisor or ask the sandbox
administrator for help.

## Start the Gateway

For a restart, [stop the previous process](#stop-the-gateway) first. If you
run the Gateway manually, start it in a separate session so closing SSH does not
[stop the Gateway](/cli/gateway/running#stop-and-restart-signals):

```bash
setsid --fork openclaw gateway run </dev/null >"$HOME/gateway.log" 2>&1
```

Once startup finishes, check `openclaw gateway health`. If startup fails, read
`$HOME/gateway.log` before starting another process.

<a id="channel-setup" /><a id="telegram" /><a id="whatsapp" /><a id="notes" />

## Related

- [Connect a channel](/channels)
- [Remote access](/gateway/remote)
- [Move to another host](/install/migrating#move-openclaw-to-a-new-machine)
