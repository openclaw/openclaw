---
summary: "Windows Hub (recommended), Tauri download availability, native CLI and Gateway, WSL2, and troubleshooting"
read_when:
  - Installing OpenClaw on Windows
  - Choosing between Windows Hub, the Tauri desktop app, native Windows, and WSL2
  - Setting up the Windows companion app or Windows node mode
title: "Windows"
---

Use **Windows Hub** for a desktop app, the
[PowerShell installer](#native-windows-cli-and-gateway) for a terminal setup, or
[WSL2](#wsl2-gateway) for the most Linux-compatible Gateway.

<a id="alternative-windows-hub" />

## Recommended: Windows Hub

Windows Hub is the native companion app for Windows 10 20H2+ and Windows 11. It
installs without administrator privileges and is released separately from OpenClaw
in [openclaw/openclaw-windows-node](https://github.com/openclaw/openclaw-windows-node).
Download the latest stable installer:

- [OpenClawCompanion-Setup-x64.exe](https://github.com/openclaw/openclaw-windows-node/releases/latest/download/OpenClawCompanion-Setup-x64.exe)
- [OpenClawCompanion-Setup-arm64.exe](https://github.com/openclaw/openclaw-windows-node/releases/latest/download/OpenClawCompanion-Setup-arm64.exe)

If a link 404s, open the newest stable release on the
[Windows Hub releases page](https://github.com/openclaw/openclaw-windows-node/releases).
OpenClaw releases also include a Windows Hub build, which can be older.

Then launch **OpenClaw Companion** from the Start menu or system tray.

### What Windows Hub includes

- Tray status, launch at login, native chat, and access to the Control UI.
- Gateway setup, and connections to local, remote, and SSH-tunneled Gateways.
- Command Center diagnostics for sessions, usage, channels, nodes, and pairing.
- [Windows node mode](#windows-node-mode) and a [local MCP server](#local-mcp-mode).

### First launch

Without a usable saved Gateway, setup offers three choices:

| Choice                             | Choose it when                                                                                     | What setup does                                                                                                                           |
| ---------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **Install a local native gateway** | Setup marks it **Recommended**. It is enabled only when Windows reports native support.            | Installs the Gateway from Microsoft Store with WinGet and runs it in an isolated session. The Store updates it. No WSL or virtualization. |
| **Install a local Gateway (WSL)**  | Native is unavailable on this PC, or you want the most Linux-compatible runtime.                   | Creates an app-owned `OpenClawGateway` WSL distro and installs the Gateway inside it. Your other distros are not changed.                 |
| **Connect to an existing Gateway** | You already run a Gateway on this PC, in your own WSL distro, on another machine, or in the cloud. | Connects without installing a Gateway on this PC.                                                                                         |

Windows Server does not support the native Gateway. Native setup uses its own
profile and does not replace an existing Gateway.

For a remote Gateway or SSH tunnel, you can also use **Remote, local MCP or set up
later** or the Connections tab. When setup finishes, the tray icon turns green.
Open **Command Center** to check connection, pairing, node, and channel health.

## Windows node mode

Windows Hub can register as a node so the agent can use this PC. Commands must be
approved and allowed by Gateway policy; see
[Nodes](/nodes/command-policy#command-policy).

| Family | Commands                                                                            |
| ------ | ----------------------------------------------------------------------------------- |
| Screen | `screen.snapshot`; `screen.record` requires explicit opt-in                         |
| Camera | `camera.list`; `camera.snap`, `camera.clip` require explicit opt-in                 |
| System | `system.notify`, `system.run`, `system.run.prepare`, `system.which`                 |
| Device | `location.get`, `device.info`, `device.status`                                      |
| Talk   | `talk.ptt.start`, `talk.ptt.stop`, `talk.ptt.cancel`, `talk.ptt.once`, `talk.speak` |

Opt in to the sensitive commands with `gateway.nodes.commands.allow`.

Approve the device on the Gateway host:

```powershell
openclaw devices list
openclaw devices approve <deviceRequestId>
```

Restart node mode if it paused for pairing. The node then makes a second request,
with a different ID, for its commands. It has none until you approve them:

```powershell
openclaw nodes pending
openclaw nodes approve <nodeRequestId>
openclaw nodes status
openclaw nodes describe --node <idOrNameOrIp>
```

SSH-verified and bootstrap enrollment can approve the first commands
automatically; trusted-network device approval alone does not. Later additions
need approval.

## Local MCP mode

Windows Hub can offer its Windows capabilities to local MCP clients, such as
Claude Desktop, Claude Code, and Cursor, without a running Gateway. Enable it in
Windows Hub Settings under the developer/advanced section, which then shows the
endpoint and bearer token. It works with or without node mode.

<a id="recommended-desktop-app-openclaw" />
<a id="backup-tauri-desktop-app" />

## Tauri desktop app: Windows downloads paused

**Regular OpenClaw releases do not currently include a Windows Tauri installer.**
The `OpenClaw-<version>-x86_64.zip` asset is the Intel macOS app, not a Windows
download. Use Windows Hub, the PowerShell installer, or WSL2. The notes below
apply only if you already have a Windows Tauri build.

### First launch and local Gateway

Choose local setup to install the matching CLI and start its Gateway on the app's
own Bun runtime. Closing the window keeps the app in the tray. To use an existing
Gateway, enter its URL and token or password, or choose an SSH connection. Windows
may show an unknown-publisher warning for an unsigned installer.

### Desktop app troubleshooting

- **"This app does not include a signed Windows Gateway runtime":** use a build
  with the signed runtime, or connect to a remote Gateway. Installing Node.js does
  not help.
- **Download or installation failed:** check your connection and proxy, then retry.
- **Gateway will not start:** run `openclaw gateway status --json`. The app's CLI is
  `%USERPROFILE%\.openclaw\bin\openclaw.cmd`.
- **Startup task denied:** see [Gateway Scheduled Task](#gateway-scheduled-task).

## Native Windows CLI and Gateway

```powershell
iwr -useb https://openclaw.ai/install.ps1 | iex
openclaw --version
openclaw doctor
openclaw gateway install
openclaw gateway status --json
```

If PowerShell reports that running scripts is disabled, see
[PowerShell execution policy](/platforms/windows#powershell-execution-policy).

To use the CLI without a managed Gateway service:

```powershell
openclaw onboard --non-interactive --accept-risk --skip-health
openclaw gateway run
```

- Local `read`, `write`, and `edit` tools accept Git Bash (`/f/...`), Cygwin
  (`/cygdrive/f/...`), and WSL-style (`/mnt/f/...`) drive paths.
- **New workspace** requires Git for Windows on `PATH`. If other Git clients report
  `'$GIT_DIR' too big` for a deeply nested repository, run
  `git -C "<repository>" config core.longpaths true`.
- Agent exec uses PowerShell 7 when available, otherwise Windows PowerShell 5.1.
  Install PowerShell 7 from the MSI or ZIP, not the Microsoft Store, if commands
  need syntax such as `&&`.

### Gateway Scheduled Task

The managed Gateway runs as a Scheduled Task named `OpenClaw Gateway`. It can start
before login without a stored password, but then has no Windows network credentials
or access to encrypted files. If you need those, set up a Password task yourself;
reinstalling keeps its account and settings.

- **Boot start needs elevation.** Install from an elevated terminal as the intended
  service user. Otherwise the Gateway starts only after you log in. The installer
  reports which mode it selected. Node hosts always use per-user interactive tasks.
- **Updating the task.** `openclaw doctor --fix` moves recognized older tasks to
  unattended startup and backs them up first. Custom definitions are not changed.
  Without elevation, the command names the settings it could not apply.
- **Stopping.** Use `schtasks /end /tn "OpenClaw Gateway"`, `Stop-ScheduledTask`, or
  Task Scheduler's **End** action.
- **Stale launcher or new port.** Run `openclaw gateway install --force` from the
  current installation, with `--port 28790` to change the port. Backups
  (`.task.xml.bak` and `.bak`) stay beside the task script.
- **Editing `gateway.cmd`.** Keep a single Gateway command with literal values on the
  launch line; warnings name a rejected line by number. Quote the whole target when
  you redirect output, for example
  `>> "%USERPROFILE%\.openclaw\logs\gateway-stdout.log" 2>&1`.
- **Custom actions.** Automatic updates leave custom task actions unchanged.

`openclaw gateway status --deep` and `openclaw doctor --deep` also list other
profiles' startup items and tasks, including Node hosts. Check what each one is for
before you remove it. Before rebuilding a local build, stop any Gateway that runs
from its `dist`.

An access-denied or timeout result does not mean the task is missing; restore Task
Scheduler permissions and retry. If an update cannot inspect the task, it skips the
automatic restart: check `openclaw gateway status --deep`, then restart the Gateway
yourself.

If antivirus software interrupts a Gateway start, include its detection name and
`openclaw gateway status --json` output in your report.

### Updating from 2026.9.4

The 2026.9.4 Windows updater cannot complete an update to a release that migrates
shared state beyond schema 17. A failed attempt leaves the original package and
Gateway in place.

1. Wait for the updater to exit and review its result.
2. Create a [verified backup](/cli/update/repair-and-recovery#before-updating-create-a-verified-backup).
3. Stop the Gateway, then follow the
   [manual package-manager procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun)
   from a separate shell. Keep the original service account, package prefix,
   profile, and state/config overrides.
4. Run the newly installed Doctor, then start and verify the Gateway.

Do not lower schema markers or run an older build against migrated data.

## WSL2 Gateway

Windows Hub can set up a WSL Gateway for you (see [First launch](#first-launch)).
To install in your own distro:

```powershell
wsl --install
# Or pick a distro explicitly:
wsl --list --online
wsl --install -d Ubuntu-24.04
```

Enable systemd inside WSL:

```bash
sudo tee /etc/wsl.conf >/dev/null <<'EOF'
[boot]
systemd=true
EOF
```

Restart WSL from PowerShell with `wsl --shutdown`. Then install OpenClaw inside WSL:

```bash
curl -fsSL https://openclaw.ai/install.sh | bash
openclaw gateway status
```

## Gateway auto-start before Windows login

Inside WSL:

```bash
sudo apt-get install -y dbus-x11
sudo loginctl enable-linger "$(whoami)"
openclaw gateway install
```

In PowerShell as Administrator, replacing `Ubuntu` with your distro name from
`wsl --list --verbose`:

```powershell
schtasks /create /tn "WSL Boot" /tr "wsl.exe -d Ubuntu --exec dbus-launch true" /sc onstart /ru "$env:USERNAME"
```

<Note>
- Use `dbus-launch true`, not `/bin/true`. WSL 2.6.1.0 and later
  ([microsoft/WSL #13416](https://github.com/microsoft/WSL/issues/13416)) stops the
  distro 15-20 seconds after the last client exits.
- Use `/ru "$env:USERNAME"`, not `/ru SYSTEM`, which cannot see per-user distros.
  Windows prompts for your password.

</Note>

After reboot, verify from WSL:

```bash
systemctl --user is-enabled openclaw-gateway.service
systemctl --user status openclaw-gateway.service --no-pager
```

## Expose WSL services over LAN

To reach a service inside WSL from another machine, forward a Windows port to the
WSL IP. Run this again if the WSL IP changes after a restart. In PowerShell as
Administrator:

```powershell
$Distro = "Ubuntu-24.04"
$ListenPort = 2222
$TargetPort = 22

$WslIp = (wsl -d $Distro -- hostname -I).Trim().Split(" ")[0]
if (-not $WslIp) { throw "WSL IP not found." }

netsh interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=$ListenPort `
  connectaddress=$WslIp connectport=$TargetPort

New-NetFirewallRule -DisplayName "WSL SSH $ListenPort" -Direction Inbound `
  -Protocol TCP -LocalPort $ListenPort -Action Allow
```

Connect to the Windows host, for example `ssh user@windows-host -p 2222`. Use
`listenaddress=127.0.0.1` for local-only access. Remote nodes need a reachable
Gateway URL, not `127.0.0.1`.

## Troubleshooting

<a id="powershell-execution-policy" />

### PowerShell refuses to run `openclaw.ps1`

A Restricted execution policy blocks npm's `openclaw.ps1`. Leave the policy
unchanged and run `openclaw.cmd` from the same directory. For the default npm
prefix:

```powershell
& "$env:APPDATA\npm\openclaw.cmd" --version
& "$env:APPDATA\npm\openclaw.cmd" doctor --generate-gateway-token
```

If the error names a different `openclaw.ps1` path, use the one beside it:

```powershell
$shim = (Get-Command openclaw.ps1).Source
& (Join-Path (Split-Path $shim) "openclaw.cmd") doctor --generate-gateway-token
```

A new token disconnects clients that still use the previous secret.

### The Gateway Scheduled Task is disabled

Run `openclaw gateway start` or `openclaw doctor --fix` with the installation's
profile and state/config overrides. A task that OpenClaw cannot verify as its own is
left unchanged.

### The Scheduled Task stops before the Gateway is ready

Run `openclaw gateway status --json`, then check the [Gateway log](/gateway/logging)
for `gateway/task-supervisor` entries, which record the exit code and error output.
Task Scheduler does not restart a Gateway that exits with an error, such as an
occupied port. Fix the cause, then run `openclaw gateway start`.

### The tray icon does not appear

Check Task Manager for `OpenClaw.Tray.WinUI.exe`. If it is running, open the hidden
tray-icons area and pin it. If not, launch **OpenClaw Companion** from the Start
menu.

### Local setup fails

Open the setup log from Windows Hub or run:

```powershell
notepad "$env:LOCALAPPDATA\OpenClawTray\Logs\Setup\easy-setup-latest.txt"
```

- **WSL:** check for disabled WSL, blocked virtualization, old app-owned WSL state,
  or a network failure.
- **Native:** check for a missing or blocked WinGet or Microsoft Store, or a slow
  first start. Use **Collect Gateway diagnostics** or **Open terminal**, then
  **Retry setup**.

### The app says pairing is required

Run `openclaw devices list` and `openclaw devices approve <requestId>` on the
Gateway, then reconnect from the Connections tab. Node mode needs a
[second approval](#windows-node-mode).

### Web chat cannot reach a remote Gateway

Remote web chat needs HTTPS or localhost. Trust a self-signed certificate in
Windows, or use an SSH tunnel to a localhost URL.

### `screen.snapshot`, camera, or audio commands fail

Check Windows permissions for camera, microphone, screen capture, and notifications.
Windows may prompt the first time a command uses them.

### Git or GitHub connectivity fails

If `git clone` or `gh auth login` fails, try another network, a VPN, or an
HTTP/HTTPS proxy. For token-based `gh` auth in the current session:

```powershell
$env:GH_TOKEN="<your-token>"
gh auth status
gh auth setup-git
```

Never commit tokens or paste them into issues or pull requests.

## Related

- [Install overview](/install)
- [Node.js setup](/install/node)
- [Nodes](/nodes)
- [Control UI](/web/control-ui)
- [Gateway configuration](/gateway/configuration)
