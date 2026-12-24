---
doc-schema-version: 1
summary: "Cloud worker profiles under cloudWorkers, including Crabbox and static SSH development"
read_when:
  - Defining a cloud worker environment
  - Configuring the Crabbox profile
  - Setting up a static SSH development worker
title: "Configuration — cloud worker environments"
---

Cloud workers run agent sessions on another machine. The model loop and its credentials stay on the Gateway; commands and file work run on the worker. Settings live under `cloudWorkers.*`.

For setup and daily use, see [Cloud workers](/gateway/cloud-workers).

<a id="cloud-worker-environments" />

## Keys

Cloud workers are off until you define a profile.

| Key                                 | Default                | Description                                                                                                                                               |
| ----------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `profiles.<id>.provider`            | required               | Worker provider, such as `crabbox`.                                                                                                                       |
| `profiles.<id>.settings`            | per provider           | Provider settings. Unknown keys are rejected.                                                                                                             |
| `profiles.<id>.readyWorkers`        | `1`                    | Machines kept ready per project and profile. `0` keeps none. You pay for them while they run.                                                             |
| `profiles.<id>.suspendAfter`        | unset                  | Release an idle worker after this long, such as `45m`. Minimum: `1m`. The next message starts a new one. An open desktop prevents it.                     |
| `profiles.<id>.workspaceDurability` | `{ mode: "mirrored" }` | Where the repository is kept between turns. See [below](/gateway/config-cloud-workers#repository-workspace-durability).                                   |
| `profiles.<id>.install`             | `"bundle"`             | How OpenClaw is installed on SSH workers. `"npm"` installs the Gateway's exact release from npm. It needs a packaged release, `npm`, and registry access. |
| `preparedPool.maxTotal`             | `4`                    | Maximum ready machines for the whole Gateway. `0` keeps none.                                                                                             |
| `requiredProfile`                   | unset                  | Profile every session must use.                                                                                                                           |

With the default `gateway.reload.mode: "hybrid"`, changes apply without a restart. Existing workers keep the settings they started with.

Bundled provider plugins turn on when a profile uses them. If you set `plugins.allow`, add the provider's id, such as `crabbox`. Install and enable external provider plugins yourself.

Workers need Node 24.16.0 or newer on 24.x, or 26.1.0 or newer. Prefer 24.24.0+ or 26.15.1+ for security fixes. OpenClaw installs Node on Linux cloud machines when needed. See [Requirements](/gateway/cloud-workers#requirements).

### Required worker profile

Set `cloudWorkers.requiredProfile` to run every agent session on one profile. Leave it unset to choose per session.

```json5
{
  cloudWorkers: {
    requiredProfile: "dedicated-native",
    profiles: {
      "dedicated-native": {
        provider: "device",
        settings: { device: "PAIRED_DEVICE_ID" },
      },
    },
  },
}
```

This applies to the Control UI, API, and channels. The Control UI then hides the destination and machine pickers. Users do not need permission to manage cloud workers.

- If the profile is missing or its worker is offline, turns fail with an error. They never run on the Gateway instead.
- The Gateway still starts without the profile, so you can enroll or repair the worker.
- Existing sessions stay on their current worker when you change it.
- A device profile must leave `settings.inference` unset or set to `"gateway"`.
- This chooses where sessions run. It is not a sandbox and does not provide credentials.

### Repository workspace durability

By default, accepted changes are copied back to the Gateway. `retained-disk` keeps the repository on the worker's own disk between turns instead:

```json5
{
  cloudWorkers: {
    profiles: {
      retained: {
        provider: "crabbox",
        workspaceDurability: { mode: "retained-disk", computeWindowSeconds: 3600 },
        settings: {
          provider: "azure-sandbox",
          target: "linux",
          ttl: "1h",
          idleTimeout: "45m",
          warmImage: false,
        },
      },
    },
  },
}
```

`computeWindowSeconds` is how long the machine may run, in whole seconds. Activity does not extend it, and the provider may set a lower maximum.

Retained disks have limits:

- They need a repository session, bundled installation, and Crabbox with a Linux `azure-sandbox` backend and `warmImage: false`.
- Ready workers and `suspendAfter` do not apply.
- Use **Move to Gateway** before you stop, archive, delete, or fork the session. It copies the files and Git history back, then removes the disk.
- Changing the profile does not convert existing workspaces.
- Reconnecting after a cold boot also needs provider support. See [lifecycle and durability](/gateway/cloud-workers/session-lifecycle#retained-disk-lifecycle-integration).

### Crabbox profile

The bundled `crabbox` provider starts a disposable machine through the Crabbox CLI. You can also manage profiles under **Settings → Connections → Cloud environments → Advanced → Machines**.

```json5
{
  gateway: {
    nodes: {
      commands: {
        // Required only when this profile also runs Codex remote-exec sessions.
        allow: ["codex.exec-server.stdio.v1"],
      },
    },
  },
  cloudWorkers: {
    preparedPool: { maxTotal: 4 },
    profiles: {
      production: {
        provider: "crabbox",
        suspendAfter: "45m",
        readyWorkers: 1,
        settings: {
          provider: "aws",
          class: "standard",
          ttl: "4h",
          idleTimeout: "45m",
          // Optional. OpenClaw installs Crabbox when needed.
          binary: "/usr/local/bin/crabbox",
        },
      },
    },
  },
}
```

Keys under `settings`:

| Key                  | Default                | Description                                                                                                                                                                          |
| -------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `provider`           | required               | Backend from the [Crabbox provider reference](https://crabbox.sh/providers/index.html).                                                                                              |
| `ttl`                | required               | Total lifetime from creation, such as `4h`.                                                                                                                                          |
| `idleTimeout`        | required               | Inactivity limit, such as `45m`.                                                                                                                                                     |
| `class`              | Crabbox chooses        | Machine class.                                                                                                                                                                       |
| `type`               | unset                  | Native size for `azure-sandbox`, instead of `class`: `xs` to `3xl`, or `0.25cpu-0.5gib` to `16cpu-32gib`.                                                                            |
| `target`             | Linux                  | Operating system.                                                                                                                                                                    |
| `azureSandboxDiskId` | unset                  | Disk to use with `azure-sandbox`, up to 256 characters.                                                                                                                              |
| `warmImage`          | on when a class is set | Save and reuse Linux snapshots. `true` requires a class. See [Warm images](/gateway/cloud-workers/warm-images).                                                                      |
| `setup`              | unset                  | Command that prepares the machine. It must be safe to repeat. Uses PowerShell on native Windows and a POSIX shell elsewhere.                                                         |
| `runSetupScript`     | unset                  | `false` skips the repository's `.openclaw/worktree-setup.sh` and [environment file](/gateway/cloud-workers/environment-file) commands. `true` does not grant permission to run them. |
| `setupSecrets`       | unset                  | Secrets for setup commands. See [below](/gateway/config-cloud-workers#setup-secrets).                                                                                                |
| `binary`             | auto-detected          | Absolute path to Crabbox 0.85.1 or newer.                                                                                                                                            |

**Lifetime.** The earlier of `ttl` and `idleTimeout` ends the machine. Crabbox policy can shorten both. The usual maximum is 4 hours, and policy can allow up to 24. OpenClaw does not start a replacement when the lifetime ends, so save your work before then. See [Lease lifetime](/gateway/cloud-workers#lease-lifetime).

**Crabbox CLI.** OpenClaw looks for a supported version at `binary`, in a sibling checkout, and on `PATH`. If it finds none, it installs one under `~/.openclaw/tools/crabbox`. To install it ahead of time, run `openclaw doctor --fix`. If the host cannot download releases, install the CLI yourself before you update OpenClaw. Without it, OpenClaw cannot stop existing machines.

**Credentials.** Set backend credentials and coordinator access in Crabbox, not here. Keep Crabbox's state directory across Gateway restarts. A `crabbox.yaml` in the Gateway's working directory is not used.

**Direct leases.** If Crabbox policy sets `directLeases: deny`, use the configured coordinator. Do not switch credentials to get around it.

**AWS.** Workers with an instance role are rejected.

**Codex sessions.** Add `codex.exec-server.stdio.v1` to `gateway.nodes.commands.allow`. Each run also needs approval.

#### Crabbox machine catalog

The Control UI offers machine choices from Crabbox, with CPU and memory when known. If Crabbox lists none, the picker is hidden and the profile still works. See [machine selection](/gateway/cloud-workers/placement-and-machine-selection#choose-an-operating-system-and-machine-class-per-session).

### Setup secrets

Give setup commands access to up to 16 secrets from the shared store:

```json5
{
  cloudWorkers: {
    profiles: {
      cloud: {
        provider: "crabbox",
        settings: {
          provider: "aws",
          class: "standard",
          ttl: "4h",
          idleTimeout: "45m",
          setupSecrets: {
            NPM_TOKEN: { source: "store", provider: "default", id: "NPM_TOKEN" },
          },
        },
      },
    },
  },
}
```

- Each entry must exist in the store with explicit `allowed_hosts`. Inline values and `env`, `file`, or `exec` references are rejected.
- `OPENCLAW_*`, proxy, certificate, and runner variable names are reserved.
- Repositories can [request these names](/gateway/cloud-workers/environment-file#setup-secrets) but cannot grant themselves access.
- It requires a Linux machine from a Crabbox coordinator. Preparing repositories also requires a machine class.

Commands see a placeholder, not the secret. The Gateway inserts the real value only in HTTPS requests to the allowed hosts. Tools must respect the supplied proxy and certificate settings. Allow only hosts you trust, because a service can return the secret in its response.

If an entry or host is missing, setup fails with a repair message. See [job-scoped setup grants](/gateway/secrets/secret-store-and-egress#job-scoped-setup-grants).

**Upgrading from `settings.setupEnv`:** add the secrets and their allowed hosts to the store, then run `openclaw doctor --fix`. For a reserved name, choose a new `setupSecrets` name, update your setup commands to use it, and remove `setupEnv` yourself. The store ID can stay the same.

### Static SSH development profile

<Warning>
`static-ssh` is a development tool from the source tree and is not in packaged releases. A worker on a shared host can read unrelated data there, so do not use it for isolation in production. Destroying the lease does not stop or clean the host.
</Warning>

```json5
{
  cloudWorkers: {
    profiles: {
      development: {
        provider: "static-ssh",
        settings: {
          host: "worker.example.test",
          port: 22,
          user: "openclaw",
          hostKey: "ssh-ed25519 <base64-public-host-key>",
          keyRef: {
            source: "env",
            provider: "default",
            id: "OPENCLAW_WORKER_SSH_KEY",
          },
        },
      },
    },
  },
}
```

`host`, `user`, `hostKey`, and `keyRef` are required. `port` defaults to `22`. Use a [SecretRef](/gateway/secrets) for the key.

`hostKey` is the public host key as `algorithm base64`, with no hostname or comment. Get it from the host or another trusted source. OpenClaw never accepts a key on first connection.

### Older placements

If a device profile has `settings.inference: "worker"`, set it to `"gateway"` to run OpenClaw sessions. The Gateway updates sessions recorded as `worker-turn` by older releases when it starts. A stopped or failed session is updated when its next message gets a new machine. If a provider plugin was missing or disabled, fix the plugin, then restart the Gateway or run `openclaw doctor --fix`. A session whose last reply or machine setup was unfinished at the update is not updated yet: leave the Gateway running so it can settle or cancel that work, and connect the session's machine if it is offline. Then restart the Gateway.
