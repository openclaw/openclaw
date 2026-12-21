---
summary: "Install OpenClaw declaratively with Nix"
read_when:
  - You want reproducible, rollback-able installs
  - You're already using Nix/NixOS/Home Manager
  - You want everything pinned and managed declaratively
title: "Nix"
---

Install OpenClaw declaratively with **[nix-openclaw](https://github.com/openclaw/nix-openclaw)**, the first-party, batteries-included Home Manager module.

<Info>
The [nix-openclaw](https://github.com/openclaw/nix-openclaw) repo is the source of truth for Nix installation. This page is a quick overview.
</Info>

## What you get

- Gateway + macOS app + tools (whisper, spotify, cameras), all pinned
- Launchd service that survives reboots
- Plugin system with declarative config
- Instant rollback: `home-manager switch --rollback`

## Quick start

<Steps>
  <Step title="Install Determinate Nix">
    If Nix is not already installed, follow the [Determinate Nix installer](https://github.com/DeterminateSystems/nix-installer) instructions.
  </Step>
  <Step title="Create a local flake">
    Use the agent-first template from the nix-openclaw repo:
    ```bash
    mkdir -p ~/code/openclaw-local
    git clone https://github.com/openclaw/nix-openclaw.git /tmp/nix-openclaw
    cp /tmp/nix-openclaw/templates/agent-first/flake.nix ~/code/openclaw-local/flake.nix
    ```
  </Step>
  <Step title="Configure secrets">
    Set up your messaging bot token and model provider API key. Plain files at `~/.secrets/` work fine.
  </Step>
  <Step title="Fill in template placeholders and switch">
    ```bash
    home-manager switch
    ```
  </Step>
  <Step title="Verify">
    Confirm the launchd service is running and your bot responds to messages.
  </Step>
</Steps>

See the [nix-openclaw README](https://github.com/openclaw/nix-openclaw) for full module options and examples.

## Nix-mode runtime behavior

When `OPENCLAW_NIX_MODE=1` is set (automatic with nix-openclaw), OpenClaw uses the Nix-managed install mode. Other Nix packages can set the same mode; nix-openclaw is the first-party reference.

For externally managed config without Nix, use
[`OPENCLAW_CONFIG_READONLY=1`](/cli/config#externally-managed-config). It applies
the same immutable-config enforcement with generic messaging, without enabling
Nix-specific behavior. Existing `OPENCLAW_NIX_MODE=1` installs need no changes.

You can also set it manually:

```bash
export OPENCLAW_NIX_MODE=1
```

On macOS, the GUI app does not inherit shell environment variables. Enable Nix mode via `defaults` instead:

```bash
defaults write ai.openclaw.mac openclaw.nixMode -bool true
```

### What changes in Nix mode

- Auto-install and self-mutation flows are disabled.
- `openclaw.json` is treated as immutable. Startup-derived defaults stay runtime-only, and config writers (setup, onboarding, mutating `openclaw update`, plugin install/update/uninstall/enable, `doctor --fix`, `doctor --generate-gateway-token`, `openclaw config set`) refuse to edit the file.
- Edit the Nix source instead. For nix-openclaw, use the agent-first [Quick Start](https://github.com/openclaw/nix-openclaw#quick-start) and set config under `programs.openclaw.config` or `instances.<name>.config`.
- Missing dependencies surface Nix-specific remediation messages.
- Plugins under `/nix/store` load even when their files are hardlinked or owned by another user. The store is immutable, so plugin discovery skips its hardlink and file-owner checks there. Other plugin roots keep both checks.
- Doctor does not report or download configured plugins that have no install. Nix provides plugins declaratively. Doctor still repairs plugin installs that already have an install record.
- The UI shows a read-only Nix mode banner.

Without Nix mode, plugins under `/nix/store` still load when store optimisation has hardlinked their files, as long as the store path is owned by root and the Gateway can't write to it. Multi-user Nix installs meet both conditions. The file-owner check still applies.

### Telemetry

First-party `nix-openclaw` sets `OPENCLAW_NIX_MODE=1`, which suppresses daily
update checks, feature statistics, installation counts, and update outcomes. If
your Nix package does not enable Nix mode, set `update.checkOnStart = false` in
your declarative OpenClaw config or `OPENCLAW_NO_AUTO_UPDATE=1` in the service
environment to stop the same requests.

ClawHub reporting is separate. For `nix-openclaw`, set
`programs.openclaw.environment.CLAWHUB_DISABLE_TELEMETRY = "1";` in Home Manager
and apply it with `home-manager switch`. Set `CLAWHUB_DISABLE_TELEMETRY=1` in the
environment of any standalone CLI you use with ClawHub, too. See
[Telemetry controls](/gateway/telemetry#telemetry-controls) for what each switch disables.

### Config and state paths

OpenClaw reads JSON5 config from `OPENCLAW_CONFIG_PATH` and stores mutable data in `OPENCLAW_STATE_DIR`. Under Nix, set these explicitly to Nix-managed locations so runtime state and config stay out of the immutable store.

| Variable               | Default                                 |
| ---------------------- | --------------------------------------- |
| `OPENCLAW_HOME`        | `HOME` / `USERPROFILE` / `os.homedir()` |
| `OPENCLAW_STATE_DIR`   | `~/.openclaw`                           |
| `OPENCLAW_CONFIG_PATH` | `$OPENCLAW_STATE_DIR/openclaw.json`     |

### Service PATH discovery

On Linux, the systemd Gateway service auto-discovers Nix-profile binaries so plugins and tools that shell out to `nix`-installed executables work without manual PATH setup:

- When `NIX_PROFILES` is set, every entry is added to the service PATH in right-to-left precedence (matches Nix shell precedence: rightmost wins).
- When `NIX_PROFILES` is unset, `~/.nix-profile/bin` is added as a fallback.

These profile directories follow the trusted system directories in the service PATH.

On macOS, the launchd Gateway service intentionally uses a system-only PATH and does not add Nix profiles or inherit your shell's PATH:

```text
/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
```

If a CLI backend, stdio MCP server, or skill needs a Nix-installed executable, use one of these approaches:

- **CLI-managed service:** install an executable wrapper that adds the required Nix bin directories to `PATH`, then execs OpenClaw with `"$@"`. Adjust the profile directories below to match your own profiles, and replace `/absolute/path/to/openclaw` with your OpenClaw executable's absolute path:

  ```bash
  mkdir -p ~/.local/bin
  cat > ~/.local/bin/openclaw-nix-wrapper <<'EOF'
  #!/bin/sh
  set -eu
  export PATH="$HOME/.nix-profile/bin:/nix/var/nix/profiles/default/bin:$PATH"
  exec /absolute/path/to/openclaw "$@"
  EOF
  chmod +x ~/.local/bin/openclaw-nix-wrapper
  ```

  Register it with the persistent [`--wrapper` option](/cli/gateway/service#install-with-a-wrapper):

  ```bash
  openclaw gateway install --wrapper ~/.local/bin/openclaw-nix-wrapper --force
  openclaw gateway restart
  ```

  OpenClaw persists the wrapper for later reinstalls, updates, and Doctor repairs; do not edit the generated LaunchAgent.

- **Per-command configuration:** use the executable's absolute path wherever the integration accepts a command path, rather than relying on a bare command name.
- **nix-openclaw-managed service:** add the tools to `programs.openclaw.runtimePackages` (or `programs.openclaw.instances.<name>.runtimePackages`) in your Home Manager configuration, then run `home-manager switch`. The module adds these packages to the Gateway's runtime PATH without changing your shell's PATH. For example:

  ```nix
  programs.openclaw.runtimePackages = [ pkgs.jq ];
  ```

## Related

<CardGroup cols={2}>
  <Card title="nix-openclaw" href="https://github.com/openclaw/nix-openclaw" icon="arrow-up-right-from-square">
    Source-of-truth Home Manager module and full setup guide.
  </Card>
  <Card title="Setup wizard" href="/start/onboarding#cli-onboarding" icon="wand-magic-sparkles">
    Non-Nix CLI setup walkthrough.
  </Card>
  <Card title="Docker" href="/install/docker" icon="docker">
    Containerized setup as a non-Nix alternative.
  </Card>
  <Card title="Updating" href="/install/updating" icon="arrow-up-right-from-square">
    Updating Home Manager-managed installs alongside the package.
  </Card>
</CardGroup>
