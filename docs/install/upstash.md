---
summary: "Reconnect to and maintain an existing Upstash Box Gateway"
title: "Maintain an existing Upstash Box"
hidden: true
---

<a id="prerequisites" /><a id="create-a-box" />

This page is for an existing Upstash Box deployment. See Upstash's maintained
[OpenClaw Box walkthrough](https://upstash.com/docs/box/guides/openclaw-setup)
for current Box details, or [Linux server](/vps) for a new self-managed setup.

## Connect with an SSH tunnel

Find the Box ID and regional SSH host in the Upstash Console. Substitute them
below; the original guide used `us-east-1.box.upstash.com` for a US East Box.
Use the Box API key as the SSH password when prompted, and keep it private.
Both examples use local port `18790` so a Gateway already using `18789` on
your computer can keep running. The examples assume the Box uses the default
Gateway port, `18789`.

```bash
ssh -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L 127.0.0.1:18790:127.0.0.1:18789 '<box-id>@<box-host>'
```

With the tunnel active, open `http://127.0.0.1:18790/` and [sign in and pair
your browser](/web/control-ui#open-it). If you choose another free local port,
replace `18790` in both SSH commands and the browser URL. The last port is the
Gateway port on the Box. If you configured a different one, replace the final
`18789` in both commands with that port, not the local port.

<a id="install-openclaw" /><a id="run-onboarding" />

## Start the Gateway

In the Box, run `openclaw gateway health` to check the Gateway. If it is not
healthy, check the Box init script and logs first; a failed health check alone
does not prove the process has stopped. If no Gateway is running and no
supervisor will restart it, start it in the background:

```bash
nohup openclaw gateway run </dev/null >"$HOME/gateway.log" 2>&1 &
```

After startup, run `openclaw gateway health` again. If it fails, inspect
`$HOME/gateway.log` before starting another process.

## Auto-restart

For automatic restart when the Box starts, check the init script in the Upstash
Console; the [provider walkthrough](https://upstash.com/docs/box/guides/openclaw-setup)
explains where to set it. Verify Gateway health after a restart. Do not launch a
second Gateway while one is already running.

## Troubleshooting

If SSH freezes, reconnect with a clean SSH configuration and keepalives. Use the
same Box ID, regional host, local port, and Box Gateway port as above:

```bash
ssh -F /dev/null -o ControlMaster=no -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L 127.0.0.1:18790:127.0.0.1:18789 '<box-id>@<box-host>'
```

## Next steps

[Back up OpenClaw](/install/backups#full-archives) before changing the Box or
moving its state. See [updating](/install/updating) and [migration](/install/migrating#move-openclaw-to-a-new-machine).

## Related

- [Remote access](/gateway/remote)
- [Gateway security](/gateway/security)
- [Channels](/channels)
