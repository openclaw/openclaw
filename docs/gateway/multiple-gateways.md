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

A rescue bot can fix the config of your main bot when it is down. Give it its own profile, Telegram bot, and port:

```bash
# Rescue bot (separate Telegram bot, separate profile, port 19789)
openclaw --profile rescue onboard
openclaw --profile rescue gateway install --port 19789
```

Skip the second command if onboarding already installed the service.

During onboarding:

- Create a separate Telegram bot and use its token.
- Use a port at least 120 higher than the main bot.
- Accept the default workspace, `~/.openclaw/workspace-rescue`.

<a id="what-profile-rescue-onboard-changes" />

The `rescue` profile has its own config, state directory, workspace, service, and port. Your main bot does not change.

### Updating with a rescue bot

Both profiles use the same installation. An update can stop with `runtime-artifact-publication` and name the rescue Gateway because it is still running. Stop it, update, then start it again:

```bash
openclaw --profile rescue gateway stop --force
openclaw update
openclaw --profile rescue doctor --fix
openclaw --profile rescue gateway status
openclaw --profile rescue gateway start
```

`--force` is needed without an interactive terminal, for example in a script over SSH. Doctor may start the rescue Gateway itself, so check the status first. See [How updates run](/cli/update/how-updates-run).

### Updating profiles that share an install

If several profiles share one npm, pnpm, or Bun package, `openclaw update` updates only the
profile you name. Repeat it for each profile, one at a time:

```bash
openclaw update
openclaw --profile rescue update
```

After an update, the profile starts its own release. A profile you have not updated yet
starts the installed package. Reinstalling the package puts every profile back on the
package until you next run `openclaw update` for it in a terminal. An update from the
Control UI is not enough: it moves the Gateway, but `openclaw` stays on the package.
`openclaw --profile rescue --version` shows which version a profile starts.

If `openclaw --profile rescue` starts the version of another profile, the installed package
is too old to tell profiles apart, and `openclaw update` does not replace it. Reinstall the
package once with the package manager you installed it with, then restart and update that
profile. With Bun, name the exact version instead of `latest`.

```bash
npm install -g openclaw@latest
openclaw --profile rescue gateway restart
openclaw --profile rescue update
```

If the restart is refused because of offline maintenance, run it again. On a slow computer,
`openclaw gateway restart` for the default profile can end with
`npm pack failed: termination timeout`. Run `openclaw update --yes` instead.

With pnpm, `openclaw update` can refuse to update a profile after you reinstall the package.
That profile then stays on the package. Update the package with pnpm instead, which moves every
profile that is on it.

Only profiles are kept apart this way. If your Gateways differ only in `OPENCLAW_STATE_DIR`,
`openclaw` can still start the release of another one.

#### Git installs

With a [Git install](/install/installer), each Gateway also keeps its own release, but
`openclaw` starts the release of the first profile you update after running the installer. For
the other profiles, run the command from the checkout, as in the last step below.

`openclaw update` does not change the checkout. If a Gateway restarts into the version of
another profile, the checkout is too old to tell profiles apart. Stop the Gateway of each named
profile, rerun the installer once, start them again, then update each profile:

```bash
openclaw --profile rescue gateway stop
curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --install-method git
openclaw --profile rescue gateway start
openclaw update
node ~/openclaw/openclaw.mjs --profile rescue update
```

- If your checkout follows `main`, add `--version main` to the installer command. Without it, the
  installer switches the checkout to the latest release.
- If the installer refuses to rebuild because a Gateway still uses the checkout, stop the
  Gateway it names, rerun the installer, then start that Gateway again.
- If it ends with `Doctor failed; skipping plugin updates` because it left the service
  unchanged, `openclaw` is already replaced. Continue with the next step.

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
