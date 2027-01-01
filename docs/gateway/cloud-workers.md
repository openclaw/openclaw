---
summary: "Dispatch OpenClaw and Codex session work to throwaway cloud machines while the Gateway runs each turn"
title: "Cloud Workers"
sidebarTitle: "Cloud Workers"
read_when: "You want agent session work to run on ephemeral cloud machines, or you are configuring cloudWorkers profiles."
status: active
doc-schema-version: 1
---

Cloud workers run a session's commands and file edits on a disposable machine. The model, transcript, and saved workspace changes stay with the Gateway. The bundled `crabbox` plugin creates and removes the machines.

## Quick start

1. Sign in to Crabbox on the Gateway host: `crabbox login` for a hosted coordinator, or your [backend's own credentials](#requirements).
2. Open **New Session** and select a repository or **New workspace**.
3. Open the environment picker. **Cloud** lists your saved profiles and every Crabbox backend you can use, such as AWS, Azure, Google Cloud, or Hetzner.
4. Point at a backend and choose its operating system and machine size. This saves a profile named after the backend, for example `aws`. A backend with nothing to choose is saved when you select it.
5. Send your message. It waits while the machine starts.

Only administrators see and save suggested backends. Opening the picker does not save configuration or allocate a machine.

A backend shows **Checking backend…** until its read-only `crabbox doctor` check finishes. Your saved profiles stay usable meanwhile. A backend that is not ready stays visible with Crabbox's reason, such as missing sign-in. After you fix the cause, wait a minute and open **New Session** again. A ready result does not prove that allocation will succeed.

If a backend needs more time, set `gateway.cloud-backend-check` in the [operation timeout map](/gateway/configuration-reference#operation-timeouts). Each new Doctor check gets 30,000 ms by default. The picker waits up to 1,000 ms for suggestions (`gateway.cloud-suggestions`) before showing saved profiles. Returning early does not cancel discovery.

A saved backend profile uses the operating system and size you chose, a 4-hour lifetime, a 45-minute idle timeout and suspend, and warm images. It uses `install: "bundle"` when the Gateway has [prepared runtime dependencies](/gateway/cloud-workers/setup-and-bundle-installation) for that platform, and `install: "npm"` otherwise. It saves `readyWorkers: 0`, so no spare machine runs between sessions; see [Ready workers](/gateway/cloud-workers/warm-images#ready-workers) to change that. Edit it in **Settings → Connections → Cloud environments**.

### First session

The first session for a repository takes longest. It creates a machine, installs dependencies, and saves a snapshot for later sessions. You see **Preparing cloud environment…**, then **Saving snapshot…**.

A GitHub repository needs no checkout on the Gateway. A Gateway folder is sent with your local and unpublished changes. **New workspace** starts empty.

### Later sessions

Later sessions start from the snapshot or from a worker that is already running. Changing setup or machine settings can require a fresh start. See [Warm images](/gateway/cloud-workers/warm-images).

### Customize preparation and startup

- Commit [`.devcontainer/devcontainer.json`](/gateway/cloud-workers/environment-file) for repository setup and startup commands.
- Without it, OpenClaw runs an executable `.openclaw/worktree-setup.sh`, or detects a JavaScript lockfile.
- Use `settings.setup` for extra machine packages. See [Worker setup](/gateway/cloud-workers/setup-and-bundle-installation).
- Use [setup secrets](/gateway/config-cloud-workers#setup-secrets) for private dependencies.

You do not need to install OpenClaw or Node.js on Linux workers.

## Configuration

**Settings → Connections → Cloud environments** lists your repositories with their snapshots, setup results, and ready workers. Use **Cloud device → Change** to choose a repository's default profile. Expand **Advanced** to edit profiles, the worker pool, and snapshot retention.

Saved settings apply without a restart. With `gateway.reload.mode: "off"`, saving here restarts the Gateway, and direct config edits need a manual restart.

See the [cloud worker configuration reference](/gateway/config-cloud-workers) for every profile field.

<a id="where-each-section-moved" />

## What each page covers

- <a id="dispatching-a-session" /><a id="cloud-child-sessions" /><a id="runtime-support" />[Dispatching a cloud session](/gateway/cloud-workers/dispatching-a-session) — who can start one, repository choices, child sessions, and supported runtimes.
- <a id="codex-on-a-paired-device" /><a id="codex-or-openclaw-on-a-cloud-profile" /><a id="choose-a-machine-class-per-session" /><a id="choose-an-operating-system-and-machine-class-per-session" />[Placement and machine selection](/gateway/cloud-workers/placement-and-machine-selection) — Codex on a paired device or cloud profile, and per-session operating system and machine class.
- <a id="what-survives-a-dead-machine" />[Session lifecycle and durability](/gateway/cloud-workers/session-lifecycle) — saving files, conflicts, moving, stopping, and recovery.
- <a id="warm-images" /><a id="recover-a-paused-capture" /><a id="upgrade-warm-image-state" />[Warm images](/gateway/cloud-workers/warm-images) — snapshots, ready workers, retention, and capture recovery.
- <a id="the-setup-command" /><a id="bundle-installation" /><a id="build-a-complete-custom-node-package" />[Worker setup and bundle installation](/gateway/cloud-workers/setup-and-bundle-installation) — setup commands, Node.js, and custom packages.
- <a id="per-project-default-profiles" />[Per-project default profiles](/gateway/cloud-workers/per-project-default-profiles) — give a repository its own profile.
- <a id="verify-the-profile" />[Verify a profile](/gateway/cloud-workers/verify-the-profile) — check a new profile end to end.
- <a id="desktop-(interactive)" /><a id="desktop-interactive" />[Cloud device desktop](/gateway/cloud-workers/desktop) — watch or control a worker's desktop.
- <a id="security-model" />[Security model](/gateway/cloud-workers/security-model) — what a worker can reach and which credentials it gets.
- <a id="troubleshooting" />[Troubleshooting](/gateway/cloud-workers/troubleshooting) — errors and fixes.

## What runs where

| Concern                                            | Where it runs                                           |
| -------------------------------------------------- | ------------------------------------------------------- |
| Agent turns and transcript                         | Gateway                                                 |
| Model calls and provider sign-in                   | Gateway                                                 |
| Web search, web fetch, memory, and messaging tools | Gateway                                                 |
| Shell commands and workspace files                 | Cloud worker, paired device, or SSH-backed provider     |
| Network requests made by commands                  | The remote machine, under its provider's network policy |

- An application that calls a model API itself needs its own credentials. On a dedicated Linux lease, [`openclaw crabbox run`](/gateway/secrets/secret-store-and-egress#model-credentials-for-crabbox-commands) lets it use a configured key without copying the key to the machine.
- The `portal` tool is not available on a worker. Move the session to the Gateway to use a [portal](/gateway/portals).
- The Gateway updates sessions recorded as `worker-turn` by older releases when it starts, or on the next message if the session no longer has a machine. If it leaves one with a machine unchanged at start, its log names the session and the next step; see [Older placements](/gateway/config-cloud-workers#older-placements).

### Make the Gateway reachable

A worker connects out to the Gateway's public TLS address. Dispatch refuses loopback, link-local, and unspecified addresses.

1. If the Gateway listens on loopback behind an HTTPS proxy, set `gateway.publicOrigin` to the proxy's origin. `plugins.entries.device-pair.config.publicUrl` takes precedence over it.
2. Add the proxy's source address to `gateway.trustedProxies`. For a proxy on the same host this is usually loopback. Otherwise enrollment fails with `proxy_attribution_required`.
3. Forward the worker and node WebSocket routes and `/__openclaw__/worker-bootstrap/artifacts/<sha256>`. Keep the `Authorization` header. Do not serve that path from an unauthenticated static route.

## Requirements

- **Crabbox 0.85.1 or newer.** The bundled plugin installs a supported CLI for the Gateway user. It can also use one from `PATH` or `settings.binary`. See [Crabbox configuration](/gateway/config-cloud-workers#crabbox-profile).
- **On AWS, no instance role.** `aws.instanceProfile` must be empty. Machines with an instance role, or whose role cannot be checked, are stopped.
- **Linux images** need compatible glibc, `curl`, `tar`, `sha256sum`, and HTTPS access to nodejs.org. OpenClaw installs Node.js if it is missing.
- **macOS and Windows images** need a supported Node.js and npm. See [Windows prerequisites](/gateway/cloud-workers/setup-and-bundle-installation#native-windows-prerequisites).
- **Network access.** Workers connect out to the Gateway's public TLS address. Crabbox may also need SSH access to the machine during setup. Set network rules in Crabbox.
- **GitHub CLI (`gh`)** on the worker for GitHub commands and HTTPS pushes. Crabbox developer images include it; otherwise install it in `settings.setup`.
- **A repository, a managed worktree, or a new empty workspace.** Plain Gateway folders outside Git are not copied.

<a id="coordinator-backed-crabbox" />

### Crabbox provider support

Set the backend with `settings.provider`. The [Crabbox provider reference](https://crabbox.sh/providers/index.html) lists backends, authentication, sizes, and limits. The backend must support fixed lease IDs. If you see `provider=<backend> does not support fixed idempotent lease IDs`, choose another backend. Do not remove `--lease-id`; it prevents duplicate machines after an interruption.

| Operating system | Desktop         | Warm images | Notes                                                                   |
| ---------------- | --------------- | ----------- | ----------------------------------------------------------------------- |
| Linux            | Yes             | Yes         |                                                                         |
| Windows (WSL2)   | No              | No          |                                                                         |
| Windows (native) | Yes             | No          | Setup commands use PowerShell.                                          |
| macOS            | Prepared images | No          | AWS needs an available EC2 Mac Dedicated Host and On-Demand allocation. |

Configure Crabbox as the operating-system user that runs the Gateway, following its [authentication guide](https://crabbox.sh/features/auth-admin.html). Keep credentials out of OpenClaw profile settings. Keep Crabbox's state directory across Gateway restarts so OpenClaw can clean up its machines.

Check a backend without creating a machine:

```bash
crabbox providers --json
crabbox providers describe <backend> --json
crabbox doctor --provider <backend> --json
```

These checks do not prove that a session will work. [Verify the profile](/gateway/cloud-workers/verify-the-profile) before you rely on it.

### Lease lifetime

A machine has a total lifetime, counted from creation, and an idle timeout. It ends at whichever comes first. Crabbox allows four hours by default; your organization's policy can allow up to 24 hours or shorten a lease.

Heartbeats, open desktops, and `keep` do not extend the total lifetime. Save work before the lease expires. Some providers, such as Daytona, fix the lifetime at creation, so set enough time in the profile.

After **Stop cloud device…**, the machine can stay `destroying` for a while, and charges can continue until release is confirmed. Failed cleanup is shown and retried.

## Related

- [Sandboxing](/gateway/sandboxing) — limiting the damage local tools can cause
- [Sessions CLI](/cli/sessions) — inspecting stored sessions
- [Configuration reference](/gateway/configuration-reference)
- [Gateway RPC methods](/gateway/protocol/rpc-methods) — RPC method families and events
- [Operator scopes](/gateway/operator-scopes) — the scopes worker calls need
