---
summary: "OpenClaw on Omarchy: bar plugin, desktop app handoff, and support"
read_when:
  - Installing the OpenClaw bar plugin on Omarchy
  - Using agents, sessions, and quick prompts from the Omarchy bar
  - Troubleshooting duplicate OpenClaw icons or desktop connection handoff
title: "Omarchy"
---

The OpenClaw Omarchy plugin puts agents, recent sessions, and a quick prompt in your
desktop bar. It works with the Linux desktop app or with the CLI alone. For Gateway
installation and the desktop app, see [Linux](/platforms/linux).

## Requirements

- Omarchy 4 with its Quickshell bar. Earlier Waybar-based versions are not supported.
- The Arch packages `base-devel` and `qt6-base` to build the panel at install time.
  Omarchy has included both in its base install since 4.5. On 4.0.x or a customized
  installation, check with `pacman -Q base-devel qt6-base`. If either is missing,
  install it through your package manager before updating the plugin.
- A plugin directory on a filesystem that permits execution. Upgrading an
  existing plugin on a `noexec` mount stops before replacing its files.
- Either a connected OpenClaw Linux desktop app with Omarchy integration, or an
  `openclaw` CLI with a configured, reachable Gateway and support for
  `openclaw gateway call --expect-url`.

The plugin looks for the CLI in `OPENCLAW_DESKTOP_CLI`, then `~/.openclaw/bin/openclaw`,
then the graphical session's `PATH`. It does not install or start a Gateway. If
`openclaw status --json` hides the endpoint URL, sending is disabled without the desktop
app.

## Install the bar plugin

From an OpenClaw source checkout containing `apps/linux/omarchy`, run:

```bash
bash apps/linux/omarchy/install.sh
```

To verify the source package and check the installed plugin's status, run:

```bash
omarchy plugin validate apps/linux/omarchy
omarchy plugin list --json
```

If the installer reports an unknown result, check the list again when the
shell responds. If the plugin is missing, run `omarchy-shell shell rescanPlugins`
and check again. If it is disabled, run `omarchy plugin enable openclaw.desktop`.
Click the OpenClaw mascot and confirm that the panel shows the expected agents and
sessions before sending a prompt. With the desktop app, set your intended Gateway as
Primary first.

On an upgrade from the Python worker, Omarchy can keep a running widget's old
service until its shell exits. The installer leaves the existing `bridge.py`
available for that service to reconnect. After every Omarchy session using this
installation has restarted, open the panel and refresh it. Confirm that the
running worker's `/proc/<pid>/exe` points to `openclaw-panel` in the installed
plugin directory. You can then remove the old `bridge.py` if it matches
`plugin/bridge.py` in the backup printed by the upgrade.

## Use agents, sessions, and quick prompts

Select an agent, search sessions, or use the **All**, **Active**, and **Attention**
filters. Search covers only the loaded sessions; open the dashboard for full history.

Click a session to target it, then use **Open session** to continue in the
desktop app. Without the app, the plugin opens the session in the TUI.
Choose **New session** to start a separate conversation with the selected agent.

- **Ctrl+L** focuses **Quick prompt**.
- **Ctrl+Enter** sends. **Enter** inserts a newline.
- **Esc** closes the panel.
- Middle-click the mascot to refresh.

The prompt limit is 8,000 characters. A sent prompt means the Gateway accepted it; watch the
session for the result. If the outcome is unknown, check the session before sending
again. The plugin does not retry. Drafts do not survive a shell restart.

**Hide previews** hides session titles, activity, and message previews. Agent names, models,
and channels stay visible. To review approvals, open the dashboard.

## One icon with the desktop app

| Running                       | Bar behavior                                              |
| ----------------------------- | --------------------------------------------------------- |
| Plugin only                   | The plugin shows sessions through the configured CLI.     |
| Desktop app only              | The desktop app shows its normal tray icon.               |
| Both                          | The plugin stays visible and the app hides its tray icon. |
| Older app without integration | The app's icon stays and the plugin hides.                |

With both running, the plugin uses the desktop app's Primary Gateway, including remote
connections. If the app disconnects, the plugin disables sending instead of switching to
another Gateway.

If the Gateway changes, the plugin keeps your draft and clears the selected session. Choose
**Use this Gateway** before sending.

Disable the plugin to restore the app's tray icon:

```bash
omarchy plugin disable openclaw.desktop
```

## Updates

Update the shell with Omarchy, and the desktop app, CLI, and Gateway as described in
[Updating](/install/updating). After updating the source checkout, run the plugin installer
again.

## Troubleshooting and support

| Symptom                                    | Check                                                                                                                                                |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| No plugin icon                             | Validate and enable the plugin using the commands above. An older running desktop app may own the visible icon.                                      |
| Two OpenClaw icons                         | Update both the plugin and desktop app to versions with the integration. They must run in the same desktop user session.                             |
| CLI not found                              | Check `OPENCLAW_DESKTOP_CLI`, `~/.openclaw/bin/openclaw`, or the graphical session's `PATH`. Install through your normal OpenClaw installation path. |
| Desktop connection unavailable             | Open the desktop app and reconnect to its Primary Gateway. Resolve authentication or pairing there.                                                  |
| Sessions look stale or sending is disabled | Refresh the panel and check the connection error.                                                                                                    |
| A prompt may have been sent                | Open the target session and inspect its latest messages before resubmitting.                                                                         |

For setup help, use [OpenClaw support](/help). To report a defect, file an
[OpenClaw bug report](https://github.com/openclaw/openclaw/issues/new?template=bug_report.yml)
with the Omarchy, plugin, desktop app, and Gateway versions, whether the Gateway is local or
remote, and the steps to reproduce. Remove credentials and private session content first.
