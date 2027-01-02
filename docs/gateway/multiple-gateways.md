---
summary: "Run multiple OpenClaw Gateways on one host (isolation, ports, and profiles)"
read_when:
  - Running more than one Gateway on the same machine
  - You need isolated config/state/ports per Gateway
title: "Multiple gateways"
doc-schema-version: 1
---

Most people need one Gateway. It can run many agents and channels. Run a second one for stronger isolation, or as a rescue bot that can repair the first.

## Rescue-bot quickstart

A rescue bot can fix the config of your main bot when it is down. Give it its own installation, profile, Telegram bot, and port. With its own installation, a bad update of the main bot can't take out both:

```bash
# Rescue bot (own installation, own profile, port 19789)
npm install -g --prefix ~/openclaw-rescue openclaw@latest --allow-scripts=openclaw
~/openclaw-rescue/bin/openclaw --profile rescue onboard
~/openclaw-rescue/bin/openclaw --profile rescue gateway install --port 19789
```

On npm 11.15 and earlier, or on Windows, see [Give a profile its own installation](#give-a-profile-its-own-installation) for the differences.

Skip the last command if onboarding already installed the service.

During onboarding:

- Create a separate Telegram bot and use its token.
- Use a port at least 120 higher than the main bot.
- Accept the default workspace, `~/.openclaw-rescue/workspace`.

<a id="what-profile-rescue-onboard-changes" />

The `rescue` profile has its own config, state directory, workspace, service, and port. Your main bot does not change.

### Repairing the main bot

In a terminal, run `command -v openclaw` to get the full path of the main bot's command. Tell the rescue bot to use that path with `--profile default`, for example:

```bash
/path/to/openclaw --profile default doctor --fix
/path/to/openclaw --profile default gateway restart
```

Use `~/openclaw-rescue/bin/openclaw` only with `--profile rescue`. If it is older than the main bot, it can't start or restart the main bot, and trying can block the rescue bot's own updates. If that happened, run the `npm install` command above again.

### Updating with a rescue bot

Update the main bot first, from the app or with `openclaw update`. The rescue bot keeps running. Check that the main bot works, then update the rescue bot:

```bash
~/openclaw-rescue/bin/openclaw --profile rescue update
```

If the update succeeded, bring the rescue command to the same version. Otherwise `gateway restart` can be refused:

```bash
npm install -g --prefix ~/openclaw-rescue openclaw@latest --allow-scripts=openclaw
```

On the beta or extended-stable channel, replace `latest` with the version that the update printed.

### If both bots share one installation

An update of the main bot can then also stop the rescue bot or move it to the new version. To avoid this, [give the rescue bot its own installation](#give-a-profile-its-own-installation).

Until then, stop the rescue bot before you update:

```bash
openclaw --profile rescue gateway stop --force
openclaw update
openclaw --profile rescue doctor --fix
openclaw --profile rescue gateway status
openclaw --profile rescue gateway start
```

`--force` is needed without an interactive terminal, for example in a script over SSH. Doctor may start the rescue Gateway itself, so check the status first. See [How updates run](/cli/update/how-updates-run).

## General multi-gateway setup

Give each extra Gateway its own profile and port:

```bash
# main (default profile)
openclaw setup
openclaw gateway --port 18789

# extra gateway
openclaw --profile ops setup
openclaw --profile ops gateway --port 19789
```

To install them as services:

```bash
openclaw gateway install
openclaw --profile ops gateway install --port 19789
```

### Give a profile its own installation

Profiles that share one installation can block each other's updates. After you update one profile, the shared `openclaw` command can switch to that profile's release, and updating another profile can then be refused. Give each profile you want to update on its own a separate installation.

This example moves the `ops` profile. Its settings and chats stay where they are. Use the port the profile already has:

```bash
npm install -g --prefix ~/openclaw-ops openclaw@latest --allow-scripts=openclaw
~/openclaw-ops/bin/openclaw --profile ops gateway status
```

Compare the two versions in the output. If `CLI version` is older than `Gateway version`, install the Gateway's version first, for example with `openclaw@beta` instead of `openclaw@latest`. Then replace the service:

```bash
~/openclaw-ops/bin/openclaw --profile ops gateway install --force --port 19789
```

If the new installation is too old for the profile's config or database, this is refused and the old Gateway keeps running. Install a newer version the same way and try again.

If you run the Gateway in a terminal, skip the last command. Stop the Gateway there and start it again with `~/openclaw-ops/bin/openclaw --profile ops gateway --port 19789`.

On npm 11.15 and earlier, omit `--allow-scripts=openclaw`. On Windows, use `$HOME\openclaw-ops` as the prefix and `& "$HOME\openclaw-ops\openclaw.cmd"` as the command in PowerShell.

From then on, always use this command for the profile, including for updates. After each successful update to a published release, run the `npm install` command again with the version that the update printed, so that the command matches the Gateway.

## Isolation checklist

Keep these unique per Gateway instance:

| Setting                           | Purpose                              |
| --------------------------------- | ------------------------------------ |
| `OPENCLAW_CONFIG_PATH`            | Per-instance config file             |
| `OPENCLAW_STATE_DIR`              | Per-instance sessions, creds, caches |
| `agents.defaults.workspace`       | Per-instance workspace root          |
| `gateway.port` (or `--port`)      | Unique per instance                  |
| Derived sandbox/browser/CDP ports | See below                            |

A named profile sets the first three for you. Two Gateways can never share a state directory, even with `OPENCLAW_ALLOW_MULTI_GATEWAY=1`.

<Warning>
`OPENCLAW_STATE_DIR` alone does not isolate a managed Gateway service. Service names follow the profile, not the state directory. To test an install, use a named profile and another port. Do not install or restart the default service with a temporary state directory.
</Warning>

## Port mapping (derived)

Each Gateway uses several ports, counted from its base port (`gateway.port`, `OPENCLAW_GATEWAY_PORT`, or `--port`):

| Port               | Used for                                                                          |
| ------------------ | --------------------------------------------------------------------------------- |
| base               | The Gateway                                                                       |
| base + 1           | Isolated widgets and MCP Apps, when active. Override with `mcp.apps.sandboxPort`. |
| base + 2           | Browser control, local only                                                       |
| base + 11 to + 110 | Browser profiles                                                                  |

Keep base ports at least 120 apart so that they do not overlap.

<a id="browser-cdp-notes-common-footgun" />

## Browser ports

If you set browser ports yourself, use different values for each Gateway. This applies to `browser.cdpUrl`, `browser.profiles.<name>.cdpPort`, and `browser.profiles.<name>.cdpUrl`.

## Manual env example

```bash
OPENCLAW_CONFIG_PATH=~/.openclaw/main.json \
OPENCLAW_STATE_DIR=~/.openclaw \
openclaw gateway --port 18789

OPENCLAW_CONFIG_PATH=~/.openclaw/rescue.json \
OPENCLAW_STATE_DIR=~/.openclaw-rescue \
openclaw gateway --port 19789
```

Set both variables in the environment that starts the second Gateway, as absolute paths. Otherwise it can confirm an update that was meant for the first one.

## Quick checks

```bash
openclaw gateway status --deep
openclaw --profile rescue gateway status --deep
openclaw --profile rescue gateway probe
openclaw status
openclaw --profile rescue status
openclaw --profile rescue browser status
```

- `gateway status --deep` finds leftover services from older installs.
- `gateway probe` can warn about `multiple reachable gateway identities detected`. This is expected when you run more than one Gateway, or when OpenClaw cannot tell that two addresses reach the same one.
- If `doctor --deep` could not inspect a service, fix the access and rerun it. There may be a service it did not see.

## Related

- [Gateway runbook](/gateway)
- [Gateway lock](/gateway/gateway-lock)
- [Configuration](/gateway/configuration)
