---
summary: "Let the peekaboo CLI automate your Mac through OpenClaw.app's permissions"
read_when:
  - Hosting PeekabooBridge in OpenClaw.app
  - Authorizing the peekaboo CLI through the macOS app
title: "Peekaboo bridge"
---

OpenClaw.app can host **PeekabooBridge**, so the `peekaboo` CLI can automate your Mac with the
permissions you already gave OpenClaw. Install the CLI from [peekaboo.sh](https://peekaboo.sh/).

## Relationship to other desktop-control paths

| Path                                                 | Use it when                                                                                    |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| PeekabooBridge                                       | You want the `peekaboo` CLI for screenshots, clicks, menus, dialogs, Dock, and windows         |
| [Computer use](/nodes/computer-use) (`computer.act`) | The agent should see and control the desktop with any vision model. It does not use the bridge |
| [Codex Computer Use](/plugins/codex-computer-use)    | A Codex-mode agent should use Codex's own plugin                                               |
| `cua-driver mcp`                                     | You want TryCua's driver as a normal MCP server in any OpenClaw runtime                        |

## Enable the bridge

In the macOS app, open **Dashboard → Settings → This Mac → Capabilities** and enable **Peekaboo Bridge**. **Computer Control** must also be on. To use Peekaboo without Computer Control, run Peekaboo's own Mac app instead.

The socket is in `~/Library/Application Support/OpenClaw/`. If the bridge is off, `peekaboo` uses another available host.

For a one-off unattended run, start the app with `--attach-only --background-only`. It does not open windows by itself and does not read the Keychain items that the app's Gateway windows use.

## Managed elevation host

The elevation host keeps the bridge and Mac node running unattended on a managed Mac. It is not a public download. Install it only from an archive that an authorized OpenClaw Foundation release operator gives you, together with the installer and receipt SHA-256 digests.

Before you start:

- Copy the complete set to the Mac: archive, receipt, installer, and both checksum files.
- The Mac must already be paired and use a direct remote Gateway with a token or password.

```bash
cd /path/to/elevation-artifact-set
export PREFIX="OpenClaw-<full-openclaw-sha>-Peekaboo-<full-peekaboo-sha>-stable"
export INSTALLER_SHA256="<authenticated-installer-sha256>"
export RECEIPT_SHA256="<authenticated-receipt-sha256>"
[[ "$(shasum -a 256 "$PREFIX-installer.sh" | awk '{print $1}')" == "$INSTALLER_SHA256" ]] || exit 1
shasum -a 256 -c "$PREFIX.zip.sha256"
shasum -a 256 -c "$PREFIX-installer.sh.sha256"
./"$PREFIX-installer.sh" verify \
  --archive "$PREFIX.zip" \
  --receipt "$PREFIX.json" \
  --receipt-sha256 "$RECEIPT_SHA256"
./"$PREFIX-installer.sh" migration-plan \
  --migrate-launch-agent "$HOME/Library/LaunchAgents/ai.openclaw.node.plist"
./"$PREFIX-installer.sh" install \
  --archive "$PREFIX.zip" \
  --receipt "$PREFIX.json" \
  --receipt-sha256 "$RECEIPT_SHA256" \
  --migrate-launch-agent "$HOME/Library/LaunchAgents/ai.openclaw.node.plist"
./"$PREFIX-installer.sh" status --state-dir "<existing-state-dir>"
```

- `verify` checks the archive, signature, and notarization.
- `migration-plan` checks the Mac without changing anything. If the old app runs in background mode without a LaunchAgent, use `--adopt-running-app` instead of `--migrate-launch-agent`, and pass its state and config paths if they are not the defaults.
- `install` replaces the app and restores the previous one if the new one cannot start or reconnect to the Gateway. It refuses to run alongside **Launch at login**.
- `status` also reports missing Screen Recording, Accessibility, or Event Synthesizing. Grant these yourself; the host never opens System Settings.
- `recover` restores the previous app after a failed or unwanted install.

The installed host has no automatic windows, updates, approval prompts, Quick Chat shortcut, voice, or cookie sync.

## Client discovery order

Peekaboo clients usually try Peekaboo.app, then Claude.app, then OpenClaw.app.

Use `peekaboo bridge status --verbose` to see which host is active and which socket path is in use. Override with:

```bash
export PEEKABOO_BRIDGE_SOCKET=/path/to/bridge.sock
```

## Security and permissions

- The bridge accepts only the official signed Peekaboo CLI.
- Grant Accessibility to OpenClaw.app, not to a generic `node`: any package that `node` starts would inherit it. See [macOS permissions](/platforms/mac/permissions#accessibility-grants-for-node-and-cli-runtimes).
- Requests time out after 10 seconds. If a permission is missing, the bridge returns an error and does not open System Settings.
- Snapshots stay in memory for 10 minutes, up to 50.

## Troubleshooting

- **Crashes or missing fixes:** update OpenClaw.app. Updating only the `peekaboo` CLI does not update the bridge.
- **"bridge client is not authorized":** install the official signed CLI. For development only, a debug build of the host accepts unsigned clients with `PEEKABOO_ALLOW_UNSIGNED_SOCKET_CLIENTS=1`.
- **No hosts found:** open Peekaboo.app or OpenClaw.app, then check its permissions.

## Related

- [macOS app](/platforms/macos)
- [macOS permissions](/platforms/mac/permissions)
- [Codex Computer Use](/plugins/codex-computer-use)
