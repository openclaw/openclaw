---
summary: "One-time handoff from an app-managed macOS Gateway to an independent npm install with OpenClaw.app in attach-only mode"
read_when:
  - Switching an existing app-managed macOS Gateway to an independent npm installation
  - OpenClaw.app owns the local Gateway and openclaw update reports host-owned-install
title: "Switch an app-managed Gateway to npm"
---

Use this one-time handoff when OpenClaw.app hosts your local Gateway
(`openclaw update` reports `Managed by OpenClaw.app`) and you want an npm
installation to own Gateway updates instead. State, config, workspaces,
credentials, and schedules stay in place. OpenClaw.app keeps working as a client.

In every terminal you use for these steps, including rollback, first run
`export OPENCLAW_PROFILE=default`, or `export OPENCLAW_PROFILE=<name>` for a named
profile. Otherwise `openclaw` can select whichever profile installed the app's
terminal command. `<state>` below is `~/.openclaw`; for a named profile, use
`~/.openclaw-<name>` in every path.

## Handoff steps

1. **Back up and note the Gateway version.**
   [Create a verified backup](/cli/update/repair-and-recovery#before-updating-create-a-verified-backup).
   Removing the LaunchAgent drops its environment, so move any settings that
   exist only there into your config or `<state>/.env` first. While the app's
   Gateway is still running, run `openclaw gateway status --deep --require-rpc`
   and note its `Gateway version`. Step 4 installs that exact version so the npm
   CLI can read your existing state. Stop if the command can't verify the
   version.

2. **Quit OpenClaw.app, then remove its service.**

   ```bash
   openclaw uninstall --service --yes --non-interactive
   ```

   If it fails, stop and fix the reported service problem first.

3. **Move the app's release directory aside.** Skip this if
   `<state>/git-install` does not exist.

   ```bash
   test ! -e ~/.openclaw.app-release && mv ~/.openclaw/git-install ~/.openclaw.app-release
   ```

   `git-install` holds the release the app selected. While it stays there,
   `openclaw gateway install` reattaches the new service to the app's release and
   `openclaw update` refuses with `Managed by OpenClaw.app`; `openclaw update
   status` names the app and links this page. If
   `<state>.app-release` already exists, use another unused path. Keep the copy
   until you have verified the switch.

4. **Install the npm CLI.**

   ```bash
   curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | OPENCLAW_BETA=0 bash -s -- --install-method npm --no-onboard --version <gateway-version>
   ```

   Replace `<gateway-version>` with the version from step 1. An older npm release
   cannot read state the app's Gateway already migrated. The installer runs
   `openclaw doctor --fix` against your existing state. After step 7,
   `openclaw update` updates on your configured channel; if that installs a
   release newer than OpenClaw.app, update the app too. See
   [Version compatibility](/platforms/mac/bundled-gateway#version-compatibility).

5. **Install and start the npm Gateway service.** Open a new terminal so it
   picks up the installer's `PATH` changes. Run `command -v openclaw` and check
   that it prints the npm global bin path, not `<state>/bin/openclaw` (the app's
   command). If it prints the app's command, put the npm global bin directory
   earlier in `PATH` and check again. Then run:

   ```bash
   openclaw gateway install
   ```

6. **Reopen OpenClaw.app in attach-only mode.**

   ```bash
   open -a OpenClaw --args --attach-only
   ```

   For a named profile, use
   `open -n -a OpenClaw --env OPENCLAW_PROFILE=<name> --args --attach-only`.
   The app writes `<state>/disable-launchagent`, so later launches stay
   attach-only. Delete that file to let the app host the Gateway again.

7. **Verify.**

   ```bash
   openclaw gateway status --deep --require-rpc
   openclaw update status
   ```

   The service command runs the npm package (not `<state>/runtime` or
   `<state>/git-install`), and `update status` shows `Install: npm` without
   `Managed by OpenClaw.app`. Later `openclaw update` runs recreate
   `<state>/git-install` for the npm installation.

## Permissions and rollback

The Gateway now runs under Node instead of the app's Bun, so macOS may ask again
for privacy permissions such as Automation or Full Disk Access. See
[macOS permissions](/platforms/mac/permissions).

To return to app hosting, run `openclaw uninstall --service --yes --non-interactive`
and move `<state>/git-install` aside. If you moved a release directory in step 3,
move it back to `<state>/git-install`. Then delete `<state>/disable-launchagent`
and reopen OpenClaw.app. If a newer release has already migrated state beyond
what the app supports, restore the backup from step 1 instead.

## Related

- [Gateway on macOS](/platforms/mac/bundled-gateway)
- [Updating](/install/updating)
- [macOS permissions](/platforms/mac/permissions)
