---
summary: "Run the OpenClaw Gateway on Boat, or select Boat for Crabbox cloud workers"
read_when:
  - You want to run OpenClaw on a Boat Ubuntu sandbox
  - You want a Boat cloud worker while keeping the Gateway elsewhere
title: "Boat"
---

[Boat](https://boat.dev), formerly ASCII Box, provides Ubuntu virtual machines
with SSH and Docker. There are two different ways to use it with OpenClaw:

- **Host the Gateway on Boat**: the Gateway, channels, credentials, and workspace
  live on the VM. Follow the hosting steps below.
- **Keep your Gateway elsewhere and run cloud sessions on Boat**: use the existing
  [Crabbox cloud worker provider](#cloud-workers-through-crabbox).

## Host the Gateway on Boat

### Create and connect

Install the Boat CLI using its [official quickstart](https://docs.boat.dev/quickstart),
sign in with `boat login`, and create a sandbox from your local terminal:

```bash
boat new --type default --no-env --no-auto-stop
```

Copy the sandbox ID it prints. In the examples below, replace `bx_23456789` with your ID.

- `--no-env` keeps your Boat account environment and credentials out of the VM.
- `--no-auto-stop` keeps the Gateway running, and compute billing active, until you stop
  the sandbox. It needs an eligible Boat plan. For a short test, leave it out: the sandbox
  then stops after one hour by default, even while OpenClaw is busy. Check the deadline
  with `boat info`.

```bash
boat ssh bx_23456789
```

### Install and onboard

Inside the Boat SSH shell, use the standard OpenClaw installer and onboarding:

```bash
curl -fsSL https://openclaw.ai/install.sh | bash -s -- --no-onboard
openclaw onboard --install-daemon
openclaw gateway status
```

Keep the Gateway bound to loopback. If a user service cannot be installed in
your SSH environment, run `openclaw gateway run` in the foreground for testing,
or follow [Linux service setup](/platforms/linux). A foreground process
ends when its terminal closes and does not restart after a Boat stop and resume.

### Open the dashboard privately

From a second terminal on your own computer, forward the Gateway port:

```bash
boat forward bx_23456789 --remote 18789 --local 18789
```

Keep the forward running and open `http://127.0.0.1:18789/`. If you changed the
Gateway port, change `--remote` too; use another `--local` port if necessary.
For token authentication, run this in an interactive SSH terminal on the VM
and paste the token into the Control UI when prompted:

```bash
openclaw gateway auth-token --show
```

The forward is private. You do not need `boat host` or a public preview URL. Treat Gateway
tokens and Boat access URLs as secrets. See [remote access](/gateway/remote).

### Stop, resume, and backups

Run these from your local terminal:

```bash
boat stop bx_23456789
boat resume bx_23456789
boat info bx_23456789
boat ssh bx_23456789
```

Stopping ends running processes and keeps the disk. After a resume, check
`openclaw gateway status`, restart the port forward, and check the auto-stop deadline.

Boat keeps stopped disks only for a limited time. Back up your state and workspace
elsewhere; see [Boat snapshots](https://docs.boat.dev/snapshots) and
[OpenClaw migration and backups](/install/migrating).

## Cloud workers through Crabbox

Boat works through the bundled `crabbox` worker provider. Set up the Crabbox CLI and its
credentials for the OS user that runs the Gateway; see the
[Crabbox Boat guide](https://github.com/openclaw/crabbox/blob/main/docs/providers/ascii-box.md).
Crabbox reads `ASCII_BOX_API_KEY` or `CRABBOX_ASCII_BOX_API_KEY`; `boat login` or
`BOAT_API_KEY` alone is not enough. Do not put these credentials in the OpenClaw profile.

Merge this profile into your existing configuration:

```json5
{
  cloudWorkers: {
    profiles: {
      boat: {
        provider: "crabbox",
        install: "bundle",
        suspendAfter: "30m",
        readyWorkers: 0,
        settings: {
          provider: "boat",
          target: "linux",
          ttl: "2h",
          idleTimeout: "30m",
          warmImage: false,
        },
      },
    },
  },
}
```

Crabbox chooses the machine size. Add `settings.class` only if your Crabbox version
supports sizes for Boat. Do not count on `settings.desktop` or warm images.

Cloud workers need a Gateway that is reachable over public TLS, plus the normal node
pairing and execution approvals. [Verify the profile](/gateway/cloud-workers/verify-the-profile)
with a real session before you rely on it.

### Tool sandbox limitation

Boat does not currently work as a tool sandbox (`agents.defaults.sandbox.backend`). To check
your version, run `crabbox exec --check --provider boat`; it must report both
`execution: true` and `currentRepoStop: true`. Otherwise, use the
[SSH backend](/gateway/sandboxing/ssh-backend) with a running VM, or another
[Crabbox provider](/gateway/sandboxing/crabbox-backend).

## Official Boat references

- [Quickstart](https://docs.boat.dev/quickstart)
- [SSH and private port forwarding](https://docs.boat.dev/ssh-access)
- [API overview](https://docs.boat.dev/api/v1)
- [Auto-stop](https://docs.boat.dev/long-running-tasks/auto-stop)
- [Snapshots and retention](https://docs.boat.dev/snapshots)
