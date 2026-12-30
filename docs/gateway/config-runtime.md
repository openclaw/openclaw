---
summary: "Runtime config: worktree storage, capacity, and acceleration, model routing, discovery, updates, ACP, and the wizard"
read_when:
  - Choosing where agent worktrees live
  - Setting model routing or discovery defaults
  - Auditing update, ACP, or wizard config
title: "Configuration — runtime basics"
---

Where agent worktrees live, how OpenClaw finds models and other machines, and how it updates. For other keys, see [Configuration reference](/gateway/configuration-reference).

<a id="worktreeacceleration" />
<a id="worktreemaxcount" />

## Worktrees

These top-level keys control [managed worktrees](/concepts/managed-worktrees):

| Key                      | Default                 | Description                                                                                                                      |
| ------------------------ | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `worktreeRoot`           | `<state-dir>/worktrees` | Where new worktrees are created.                                                                                                 |
| `worktreeAcceleration`   | `true`                  | Use fast filesystem copies when available: Btrfs on Linux, APFS on macOS, or ReFS on Windows. `false` uses normal Git checkouts. |
| `worktreeMaxCount`       | `4096`                  | Maximum worktrees for this state directory.                                                                                      |
| `repositoryBranchPrefix` | `openclaw`              | Prefix for new cloud session branches.                                                                                           |

<Warning>
At the `worktreeMaxCount` limit, OpenClaw removes merged worktrees first, then the longest-unused ones. This includes worktrees you created and those with unsaved changes. It saves a recovery snapshot first and keeps the worktree if that fails. Lowering the limit can remove existing worktrees.
</Warning>

If every worktree is in use, creating a new one fails and the error lists the owners. Raise the limit or wait for runs to finish.

### `worktreeRoot`

```json5
{
  worktreeRoot: "/mnt/workspaces/openclaw-worktrees",
}
```

Use an absolute path, `~`, or `~/` and a folder. Relative paths are rejected. The change applies to new worktrees only. Existing ones stay where they are, so keep the old location available.

### `repositoryBranchPrefix`

Branches are named `<prefix>/<workspace GUID>`. The prefix can have 1–64 letters, digits, underscores, or hyphens, and must start with a letter or digit. Existing branches and local worktree branches do not change.

## Models

To add providers and restrict models, see [Custom providers](/gateway/config-tools/custom-providers).

```json5
{
  models: {
    // Optional. Hosted catalog updates are on by default.
    catalogRefresh: {
      enabled: true,
      // url: "https://catalog.example.com/openclaw/catalog.json",
    },
  },
}
```

| Key                        | Default                                              | Description                                                                                                               |
| -------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `mode`                     | `merge`                                              | `replace` uses only the models in your config.                                                                            |
| `providers`                | unset                                                | [Custom providers](/gateway/config-tools/custom-providers).                                                               |
| `providers.*.localService` | unset                                                | Starts a local model server when it is needed. See [Local model services](/gateway/local-model-services).                 |
| `catalogRefresh.enabled`   | `true`                                               | Download new model metadata and prices. `false` stops all catalog requests and uses the values shipped with your release. |
| `catalogRefresh.url`       | `https://catalog.openclaw.ai/models/v3/catalog.json` | HTTPS mirror. Plain HTTP works only for localhost.                                                                        |

The Gateway checks at startup and every six hours, and applies updates without a restart. If a download fails, it keeps the previous catalog. To check now, stop the Gateway, run `openclaw models refresh`, then start it again.

Costs you set yourself win over catalog prices. A model with an unknown price is not necessarily free.

`openclaw doctor --fix` removes the retired `models.pricing` key. To publish your own catalog, see [Model manifests](/plugins/manifest/models).

## Discovery

### mDNS (Bonjour)

```json5
{
  discovery: {
    mdns: {
      mode: "minimal", // minimal | full | off
    },
  },
}
```

`mode` controls what the Gateway announces on the local network:

- `minimal` (default): announces the Gateway without its CLI path and SSH port.
- `full`: includes them.
- `off`: announces nothing.

Announcements need the bundled `bonjour` plugin. It starts by itself on macOS. Enable it on Linux, Windows, and in containers.

| Variable                     | Effect                                                                                  |
| ---------------------------- | --------------------------------------------------------------------------------------- |
| `OPENCLAW_MDNS_HOSTNAME`     | Hostname to announce. Default: the system hostname, or `openclaw` if that is not valid. |
| `OPENCLAW_DISABLE_BONJOUR=1` | Turns announcements off, whatever `mode` says.                                          |

### Wide-area (DNS-SD)

```json5
{
  discovery: {
    wideArea: { domain: "openclaw.internal" },
  },
}
```

Set `domain` to find the Gateway from other networks. OpenClaw writes a DNS zone under `~/.openclaw/dns/`. Serve it with a DNS server such as CoreDNS, and use Tailscale split DNS. To set it up, run `openclaw dns setup --apply`.

---

## Update

```json5
{
  update: {
    channel: "stable", // stable | extended-stable | beta | dev
    checkOnStart: true,

    auto: {
      enabled: false,
    },
  },
}
```

| Key            | Default                           | Description                                                                                                                 |
| -------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `channel`      | see [Updating](/install/updating) | `"stable"`, `"extended-stable"`, `"beta"`, or `"dev"`.                                                                      |
| `checkOnStart` | `true`                            | Check for updates at startup and once a day. Sends the OpenClaw version and platform.                                       |
| `auto.enabled` | `false`                           | Install updates in the background. Requires `checkOnStart`. Not available for `extended-stable`, which you update yourself. |

`checkOnStart: false` or `OPENCLAW_NO_AUTO_UPDATE=1` stops all automatic checks, notices, and updates. This includes headless nodes, which otherwise update themselves while idle. Turn that off on its own with `nodeHost.autoUpdate.enabled: false`. See [Headless node updates](/install/updating/automatic-updates#headless-node-updates).

Anonymous feature statistics are separate and off by default. See [Telemetry](/gateway/config-observability#telemetry).

---

## ACP

```json5
{
  acp: {
    enabled: true,
    dispatch: { enabled: true },
    backend: "acpx",
    fallbacks: ["acpx-secondary"],
    defaultAgent: "main",
    allowedAgents: ["main", "ops"],
    stream: {
      repeatSuppression: true,
      deliveryMode: "live", // live | final_only
    },
  },
}
```

| Key                        | Default     | Description                                                                                           |
| -------------------------- | ----------- | ----------------------------------------------------------------------------------------------------- |
| `enabled`                  | `true`      | Turn ACP on or off.                                                                                   |
| `dispatch.enabled`         | `true`      | `false` keeps ACP commands but blocks runs.                                                           |
| `backend`                  | unset       | ACP runtime plugin. Install it first. If you set `plugins.allow`, add its id, such as `acpx`.         |
| `fallbacks`                | unset       | Backends to try when the first is unavailable, overloaded, or out of quota before it produces output. |
| `defaultAgent`             | unset       | Agent to use when none is named.                                                                      |
| `allowedAgents`            | all         | Agent ids that ACP can use.                                                                           |
| `stream.repeatSuppression` | `true`      | Hide repeated status and tool lines.                                                                  |
| `stream.deliveryMode`      | see example | `"live"` streams the reply. `"final_only"` sends it when the turn ends.                               |
| `stream.tagVisibility`     | unset       | Show or hide streamed events by tag name.                                                             |
| `runtime.installCommand`   | unset       | Command that installs an ACP runtime.                                                                 |

---

## Wizard

Setup commands (`onboard`, `configure`, and `doctor`) store their state here:

```json5
{
  wizard: {
    accessMode: "full",
    appRecommendations: true,
    lastRunAt: "2026-01-01T00:00:00.000Z",
    lastRunVersion: "2026.1.4",
    lastRunCommit: "abc1234",
    lastRunCommand: "configure",
    lastRunMode: "local",
    securityAcknowledgedAt: "2026-01-01T00:00:00.000Z",
  },
}
```

| Key                  | Default           | Description                                                                                                                                                            |
| -------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accessMode`         | set at onboarding | `"full"` lets setup look for AI apps, keys, and local models. `"guarded"` asks first.                                                                                  |
| `appRecommendations` | `true`            | `false` turns off app recommendations and blocks the Gateway from reading installed apps on nodes. Nodes also need their own sharing setting, which is off by default. |

The other keys are written by setup.

<a id="bridge-legacy-removed" />
<a id="legacy-bridge-config-historical-reference" />

## Bridge (removed)

The TCP bridge no longer exists, and `bridge.*` keys fail validation. Run `openclaw doctor --fix` to remove them. Nodes connect over the Gateway WebSocket.
