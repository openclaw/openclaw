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
Use the Box API key as the SSH password when prompted, and keep it private. If
local port `18789` is in use, choose a free local port and use that port in the
browser URL.

```bash
ssh -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L 18789:127.0.0.1:18789 <box-id>@<box-host>
```

With the tunnel active, open the local dashboard and [sign in and pair your
browser](/web/control-ui#open-it). Keep the Gateway on loopback rather than
exposing its port publicly.

<a id="install-openclaw" /><a id="run-onboarding" />

## Start the Gateway

In the Box, run `openclaw gateway health` to check the existing Gateway before
starting another process. If needed, use your Box init script or start the
Gateway as described in the [host-without-a-service-manager guide](/vps#install-openclaw).

## Auto-restart

Check the Box init script and [verify Gateway health](/vps#start-the-gateway)
after a restart. Do not launch a second Gateway while one is already running.

## Troubleshooting

If SSH freezes, reconnect with a clean SSH configuration and keepalives. Use the
same Box ID, regional host, and local port as above:

```bash
ssh -F /dev/null -o ControlMaster=no -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L 18789:127.0.0.1:18789 <box-id>@<box-host>
```

## Next steps

[Back up OpenClaw](/install/backups#full-archives) before changing the Box or
moving its state. See [updating](/install/updating) and [migration](/install/migrating#move-openclaw-to-a-new-machine).

## Related

- [Remote access](/gateway/remote)
- [Gateway security](/gateway/security)
- [Channels](/channels)
