---
summary: "One-time handoff from an app-managed macOS Gateway to an independent npm install with OpenClaw.app in attach-only mode"
read_when:
  - Switching an existing app-managed macOS Gateway to an independent npm installation
  - OpenClaw.app owns the local Gateway and openclaw update reports host-owned-install
title: "Switch an app-managed Gateway to npm"
---

# Switch an app-managed Gateway to npm

Use this one-time handoff when you have an existing app-managed local Gateway
(for example, when `openclaw update` reports that OpenClaw.app owns the
installation) and want an independent npm installation to own future CLI and
Gateway updates while keeping OpenClaw.app connected as a client. Your profile
state, configuration, workspace, credentials, and schedules stay in place.

Before starting, export `OPENCLAW_PROFILE=default` for the default profile (or
`OPENCLAW_PROFILE=<name>` for a named profile) in one shell so every
step—including `openclaw uninstall`, `install.sh`, and reopening
OpenClaw.app—targets the same profile even if another profile owns your
terminal default. This procedure applies to standard profile paths
(`~/.openclaw` for `default`, or `~/.openclaw-<profile>` for a named
profile); installations that use custom `OPENCLAW_STATE_DIR` or
`OPENCLAW_CONFIG_PATH` overrides manage their service outside `openclaw
uninstall --service` and `openclaw gateway install`. Replace `~/.openclaw`
below with `~/.openclaw-<profile>` when migrating a named profile.

## Handoff steps

1. **Back up and preserve service-only settings.**
   [Create a verified backup](/cli/update/repair-and-recovery#before-updating-create-a-verified-backup)
   before changing service ownership. Run `openclaw gateway status --deep` and
   note any custom port or pinned Node path you want to keep. Because
   uninstalling the LaunchAgent removes its service environment before
   reinstallation, back up any credentials or settings stored only in the
   LaunchAgent and move them into your profile configuration or `.env` file
   first; see
   [Recover an unreadable native service definition](/cli/gateway/service#recover-an-unreadable-native-service-definition).

2. **Quit OpenClaw.app and remove only the app-managed service.**
   Quit OpenClaw.app for the target profile so it stops any app-hosted child
   Gateway and does not reclaim the service during the handoff. If it ran as a
   background LaunchAgent, stop and remove only the service (leaving state,
   config, and workspaces intact):

   ```bash
   openclaw uninstall --service --yes --non-interactive
   ```

   Run `openclaw gateway status --deep` to confirm no Gateway service remains
   loaded.

3. **Move any leftover app release launcher aside intact.**
   If `~/.openclaw/git-install` exists from an app-managed release launcher,
   move the whole directory to a unique, profile-specific path without deleting
   it or editing files inside it. Leaving it under the state directory causes
   `openclaw update status` to keep reporting the old release selection; using
   a unique destination prevents nesting on retries and preserves the exact
   path for rollback:

   ```bash
   backup="$HOME/openclaw-git-install-backup-${OPENCLAW_PROFILE:-default}-$(date +%Y%m%d-%H%M%S)"
   mv ~/.openclaw/git-install "$backup"
   echo "$backup"
   ```

   Record the printed backup path. If any local scripts or backup jobs invoke
   `~/.openclaw/git-install/openclaw-launcher.mjs`, update them to call your
   npm `openclaw` binary instead.

4. **Install a compatible npm CLI through the official installer.**
   Use the official [installer](/install/installer) instead of running
   `openclaw update` from an older global CLI. Reinstalling replaces any older
   npm package (and drops any release-launcher forwarding marker), checks or
   installs a supported Node runtime, and gives you a CLI that can read your
   existing state schema without rerunning onboarding:

   ```bash
   curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --install-method npm --runtime node --no-onboard
   ```

   Update OpenClaw.app first if a newer release is available, or pass
   `--version <version>` (or `--beta` if your existing state was written by a
   beta) so the installed CLI can read your existing state schema without
   advancing it past what your installed OpenClaw.app supports; see
   [Version compatibility](/platforms/mac/bundled-gateway#version-compatibility).
   Do not bypass a schema compatibility refusal or downgrade databases.

   Open a new terminal (re-exporting `OPENCLAW_PROFILE`) and run
   `command -v openclaw` to confirm your shell resolves the npm-installed CLI
   rather than `~/.openclaw/bin/openclaw` (the app's bundled CLI). If
   `~/.openclaw/bin` comes earlier in `PATH`, invoke the npm binary directly
   or adjust `PATH` before continuing.

5. **Install and start the independent Node Gateway service.**

   ```bash
   openclaw gateway install
   ```

   Pass `--port <port>` for a non-default port or `--runtime-path <path>` to
   pin a specific Node executable. If the service is installed but not yet
   running, start it with `openclaw gateway start`.

6. **Reopen OpenClaw.app in attach-only mode.**
   Once the independent Gateway is healthy, launch OpenClaw.app with
   `--attach-only` so it connects as a client without modifying or reclaiming
   the LaunchAgent:

   ```bash
   open -a /Applications/OpenClaw.app --args --attach-only
   ```

   Run this from the same shell if you exported `OPENCLAW_PROFILE` (add `-n`
   before `-a` if another profile's app instance is already running). This
   writes `<state>/disable-launchagent` (`~/.openclaw/disable-launchagent` for
   the default profile), which persists attach-only mode across later launches.
   Remove that file to restore app-managed LaunchAgent hosting.

7. **Verify ownership, health, and future updates.**

   ```bash
   openclaw gateway status --deep --require-rpc
   openclaw update status
   openclaw update --dry-run
   ```

   Confirm that the CLI and responding Gateway report the same version and
   runtime, `openclaw update status` reports an npm package install instead of
   `Managed by OpenClaw.app`, `openclaw update --dry-run` plans a normal npm
   update, and OpenClaw.app connects without starting a second Gateway.

## Permissions and rollback

Switching the service executable (for example from bundled Bun to a Node binary)
can require re-granting macOS privacy permissions such as Screen Recording,
Accessibility, or Automation for the new runtime binary. See
[macOS permissions](/platforms/mac/permissions).

If you need to roll back before `install.sh`, Doctor, or the new service has
migrated state, uninstall the new service, move your recorded backup directory
back to `<state>/git-install`, remove `<state>/disable-launchagent`, and
reopen OpenClaw.app. Because `install.sh` runs `openclaw doctor --fix` on
upgrades before the new service starts, state can already be migrated if
installation fails partway through; once `install.sh`, Doctor, or a newer
release has migrated state, do not start an older binary against the migrated
databases—recover from your pre-switch backup instead.

## Related

- [Gateway on macOS](/platforms/mac/bundled-gateway)
- [Updating](/install/updating)
- [macOS permissions](/platforms/mac/permissions)
