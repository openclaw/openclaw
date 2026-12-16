---
summary: "Windows Hub (recommended), Tauri download availability, native CLI and Gateway, WSL2, and troubleshooting"
read_when:
  - Installing OpenClaw on Windows
  - Choosing between Windows Hub, the Tauri desktop app, native Windows, and WSL2
  - Setting up the Windows companion app or Windows node mode
title: "Windows"
---

The native **Windows Hub** is the recommended Windows desktop app. It includes
setup, tray status, chat, Command Center diagnostics, and Windows node
capabilities. Its setup installs a local Gateway that runs natively on Windows
when the PC supports it, or in an app-owned WSL distro otherwise. The cross-platform
**Tauri desktop app** has Windows source support, but its stable Windows downloads
are paused. Terminal users can use the PowerShell installer or WSL2.

<a id="alternative-windows-hub" />

## Recommended: Windows Hub

Windows Hub is the native WinUI companion app for Windows 10 20H2+ and
Windows 11, maintained in
[openclaw/openclaw-windows-node](https://github.com/openclaw/openclaw-windows-node).
It installs without administrator privileges and ships signed x64
and ARM64 installers from its own release page.

Windows Hub publishes independently from the OpenClaw CLI and Gateway. Download
the latest stable Hub installer from the
[Windows Hub releases page](https://github.com/openclaw/openclaw-windows-node/releases/latest)
or directly via `releases/latest/download`:

- [OpenClawCompanion-Setup-x64.exe](https://github.com/openclaw/openclaw-windows-node/releases/latest/download/OpenClawCompanion-Setup-x64.exe)
- [OpenClawCompanion-Setup-arm64.exe](https://github.com/openclaw/openclaw-windows-node/releases/latest/download/OpenClawCompanion-Setup-arm64.exe)

If a link 404s, open the newest stable release on the
[Windows Hub releases page](https://github.com/openclaw/openclaw-windows-node/releases).
OpenClaw stable releases also mirror a pinned Windows Hub build, which can lag
the standalone Hub release.

After install, launch **OpenClaw Companion** from the Start menu or system
tray. The installer also adds shortcuts for Gateway Setup, Chat, Settings,
Check for Updates, and uninstall.

### What Windows Hub includes

- System tray status and launch-at-login.
- First-run setup for a local native or app-owned WSL Gateway.
- Connection settings for local, remote, and SSH-tunneled Gateways.
- Native chat window plus access to the browser Control UI.
- Command Center diagnostics for sessions, usage, channels, nodes, pairing,
  and repair commands.
- Windows node mode for screen, camera, notifications, device status, talk,
  and controlled `system.run`.
- Local MCP server mode for MCP clients such as Claude Desktop, Claude Code,
  and Cursor.

### First launch

On first launch, Windows Hub opens setup when there is no usable saved
Gateway. Setup first checks whether this PC supports the native Gateway, then
offers three choices:

| Choice                             | Choose it when                                                                                     | What setup does                                                                                                                                        |
| ---------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Install a local native gateway** | Setup marks it **Recommended**. It is enabled only when Windows reports native support.            | Installs the OpenClaw Gateway package from Microsoft Store with WinGet and runs it directly on Windows in an isolated session. No WSL or Linux distro. |
| **Install a local Gateway (WSL)**  | Native is unavailable on this PC, or you want the most Linux-compatible runtime.                   | Provisions an app-owned `OpenClawGateway` WSL distro and installs the Gateway inside it. Your existing Ubuntu or other distros are not changed.        |
| **Connect to an existing Gateway** | You already run a Gateway on this PC, in your own WSL distro, on another machine, or in the cloud. | Connects without installing a Gateway on this PC.                                                                                                      |

Native needs no Linux distro or virtualization, gets Gateway updates from
Microsoft Store, and runs isolated from your Windows user account. Setup pairs
the app with whichever Gateway you choose.

Native support depends on a Windows capability, not only the Windows version.
Windows Server is not supported. When native support is unavailable or cannot be
verified, native is disabled, WSL is marked **Recommended**, and setup shows
guidance such as running Windows Update. Native setup uses its own profile, so an
existing WSL Gateway or default OpenClaw profile is not replaced.

Choose **Remote, local MCP or set up later** below the choices, or open the
Connections tab later, for other connection types. You can connect to:

- a local Gateway on this PC
- a WSL Gateway on this PC
- a remote Gateway by URL and token or setup code
- a Gateway reached through an SSH tunnel

When setup finishes, the tray icon turns green. Open **Command Center** from
the tray to confirm connection, pairing, node status, and channel health.

## Windows node mode

Windows Hub can register as an OpenClaw node so the agent can use declared
Windows-native capabilities through the Gateway. Node commands must be
declared by the node, included in its approved surface, and allowed by Gateway
policy before they run; see
[Nodes](/nodes/command-policy#command-policy) for the full allow/deny model.

Common commands:

| Family | Commands                                                                            |
| ------ | ----------------------------------------------------------------------------------- |
| Screen | `screen.snapshot`; `screen.record` requires explicit opt-in                         |
| Camera | `camera.list`; `camera.snap`, `camera.clip` require explicit opt-in                 |
| System | `system.notify`, `system.run`, `system.run.prepare`, `system.which`                 |
| Device | `location.get`, `device.info`, `device.status`                                      |
| Talk   | `talk.ptt.start`, `talk.ptt.stop`, `talk.ptt.cancel`, `talk.ptt.once`, `talk.speak` |

Node mode requires Gateway pairing. If the app shows a pairing request,
approve it from the Gateway host:

```powershell
openclaw devices list
openclaw devices approve <deviceRequestId>
```

Device approval admits the connection only. If node mode has paused for manual
pairing, restart node mode or the app so it reconnects. This reconnect creates
a separate command-surface request. On the Gateway:

```powershell
openclaw nodes pending
openclaw nodes approve <nodeRequestId>
openclaw nodes status
openclaw nodes describe --node <idOrNameOrIp>
```

The two request IDs are distinct. Until the first command surface is approved,
the node has no commands. SSH-verified and bootstrap enrollment can approve that
first surface automatically; trusted-network device approval alone does not.
Later command, capability, or permission expansion still needs approval.
Privacy-sensitive commands such as `screen.record`, `camera.snap`, and
`camera.clip` also need explicit `gateway.nodes.commands.allow` opt-in.

## Local MCP mode

Windows Hub can expose its Windows capabilities as a loopback MCP server, so
local MCP clients can use them without a running Gateway. Enable it in Windows
Hub Settings under the developer/advanced section; the app then shows the
endpoint and bearer token.

| Node mode | MCP server | Behavior                           |
| --------- | ---------- | ---------------------------------- |
| off       | off        | Operator-only desktop app          |
| on        | off        | Gateway-connected Windows node     |
| off       | on         | Local MCP server only              |
| on        | on         | Gateway node plus local MCP server |

<a id="recommended-desktop-app-openclaw" />
<a id="backup-tauri-desktop-app" />

## Tauri desktop app: Windows downloads paused

The Tauri app hosts the Gateway's Control UI, but **regular OpenClaw releases do
not currently publish a Windows Tauri installer**. Windows publication is
[paused in the release workflow](https://github.com/openclaw/openclaw/blob/main/.github/workflows/linux-app-release.yml).
Do not look for `OpenClaw-<version>-windows-x86_64.exe` or a `windows-stable`
update channel in current stable releases. The `OpenClaw-<version>-x86_64.zip`
asset is the Intel macOS app, not a Windows download.

On Windows, use [Windows Hub](#recommended-windows-hub) (a different app),
the [PowerShell CLI installer](#native-windows-cli-and-gateway), or [WSL2](#wsl2-gateway).
Tauri desktop-test bundles are a development path, not a stable download.

The notes below apply only if you already have a Windows Tauri build. It shows
the Control UI in WebView2, which the installer provisions when needed.

### First launch and local Gateway

Choose local setup to install the matching OpenClaw CLI and start its Gateway
with `openclaw gateway`. The app uses its private Bun runtime; system Node.js and
npm are not required. Closing the window keeps the app in the tray; the local
Gateway keeps running as its own service.

**Local setup requires a signed Windows Bun runtime in the app's release.**
If the app reports “This app does not include a signed Windows Gateway
runtime,” update to a release with the signed Windows runtime or connect to a
remote Gateway. Installing system Node.js does not change this.

To use an existing Gateway, enter its URL and token or password, or choose an
SSH connection. The app opens that Gateway's Control UI. Windows may show an
unknown-publisher warning for an installer without Authenticode signing; the
desktop updater verifies Tauri signatures separately.

### Desktop app troubleshooting

- **Signed runtime unavailable:** use a build with a signed Windows runtime,
  or connect to a remote Gateway.
- **Download or installation failed:** check your internet connection and proxy,
  then retry local setup. The error panel retains the installer diagnostics.
- **Gateway will not start:** use the tray's Gateway controls and inspect
  `openclaw gateway status --json`. The app-managed CLI launcher is
  `%USERPROFILE%\.openclaw\bin\openclaw.cmd`; invoke it by its full path
  if that directory is not on your terminal's `PATH`.
- **Startup task denied:** see [Gateway Scheduled Task](#gateway-scheduled-task).

## Native Windows CLI and Gateway

For terminal-first use, install OpenClaw from PowerShell:

```powershell
iwr -useb https://openclaw.ai/install.ps1 | iex
```

Verify:

```powershell
openclaw --version
openclaw doctor
openclaw gateway status --json
```

If PowerShell reports that running scripts is disabled, use [npm's `openclaw.cmd`](/platforms/windows#powershell-execution-policy) and leave the execution policy unchanged.

Local `read`, `write`, and `edit` tools accept Git Bash (`/f/...`), Cygwin
(`/cygdrive/f/...`), and WSL-style (`/mnt/f/...`) drive paths when the Gateway runs
natively on Windows. These paths resolve to the corresponding Windows drive.

**New workspace** works with a native Windows Gateway when Git for Windows is on
`PATH`. Each empty workspace starts from a separate Git repository initialized
without your global Git configuration, which avoids Git for Windows'
`'$GIT_DIR' too big` error for deeply nested source repositories. Other Git clients that access the same
deeply nested repository may need `core.longpaths=true`, for example
`git -C "<repository>" config core.longpaths true`.

Agent exec prefers a native PowerShell 7 executable and falls back to Windows
PowerShell 5.1. Inaccessible Microsoft Store app-execution aliases are skipped because they can
fail with `spawn EPERM` under the Gateway task. Install PowerShell 7 with the MSI
or ZIP distribution if unattended exec commands need PowerShell 7 syntax such as `&&`.

### Gateway Scheduled Task

The managed Gateway runs as a Scheduled Task named `OpenClaw Gateway` by default, with the
current user's S4U principal, boot and logon triggers, normal priority, and a
`cmd.exe` action that runs the readable `gateway.cmd` script. It can start before
login without a stored password. S4U does not provide Windows network credentials
or access to encrypted files; if you need those, keep an operator-configured
Password task. Reinstall refreshes its launcher files without replacing its
account, credentials, action, or triggers.

- **Boot start needs elevation.** Run installation from an elevated terminal as
  the intended service user. If the account cannot be identified or task creation
  is denied, the installer falls back to a desktop task or Startup-folder login
  item, which starts only after interactive logon. The installer reports the mode
  it selected. Node hosts keep per-user interactive tasks for desktop access.
- **Non-elevated refresh.** When a reinstall, update, or `openclaw doctor --fix`
  cannot replace an existing task, the task is left unchanged and the command
  names the settings it could not apply. `openclaw doctor --fix` migrates
  recognized older Gateway definitions to unattended startup and backs up the
  definition and launcher first. Custom definitions are not changed.
- **Stopping.** `schtasks /end /tn "OpenClaw Gateway"`, `Stop-ScheduledTask`, or
  Task Scheduler's **End** action stops the Gateway and its child processes.
- **Stale launcher.** If an update did not refresh the launcher, or a pnpm global
  launcher points at a deleted package, run `openclaw gateway install --force`
  from the current installation. Without `--force`, a registered task can be left
  unchanged. Reinstallation keeps `.task.xml.bak` and launcher `.bak` recovery
  files beside the task script.
- **Startup-folder fallback.** Reinstalling replaces the running process and keeps
  the login item, so `openclaw gateway install --force --port 28790` applies the
  new port without waiting for the next login.
- **Output redirection.** If you append redirection to the `gateway.cmd` launch
  line, quote the whole target, for example
  `>> "%USERPROFILE%\.openclaw\logs\gateway-stdout.log" 2>&1`. Unquoted
  environment expansions can make OpenClaw refuse to stop a listener whose
  ownership it cannot verify.
- **Rejected launcher line.** Status and update warnings name the rejected rule
  and its physical line number, counting blank lines and comments. Use literal
  values and a single Gateway command on that line, then retry.
- **Custom actions.** Automatic update service management reports custom task
  actions as unavailable and leaves them unchanged. Environment expansion and
  ambiguous argument quoting cannot be inspected.

`openclaw gateway status --deep` and `openclaw doctor --deep` also list sibling
profiles from the current account's Startup folder and extra Scheduled Tasks,
including Node hosts, with read-only `schtasks /Query` hints. Review each
registered command and purpose before you remove it through its owner. Discovery
shares one 60-second budget; if it expires, Doctor reports the services it could
not inspect. Before rebuilding a local build, stop any Gateway that runs from its
`dist`.

Task inspection runs Windows PowerShell and can briefly show a console window
when invoked from an app without one. Access-denied and timeout results are
inspection failures, not proof that a task is absent; restore Task Scheduler
inspection permissions before retrying. If update preflight still cannot inspect
the task within the update's `--timeout` budget, the update keeps the service
definition and skips the automatic restart. Check it with
`openclaw gateway status --deep`, then restart the Gateway manually.

If antivirus software interrupts a Gateway start, include its detection name and
the output of `openclaw gateway status --json` in your report. Gateway startup and
update restart helpers do not compile C# at runtime or use `Invoke-Expression`.

Install the Gateway service:

```powershell
openclaw gateway install
openclaw gateway status --json
```

For CLI-only use without a managed Gateway service:

```powershell
openclaw onboard --non-interactive --accept-risk --skip-health
openclaw gateway run
```

### Updating from 2026.9.4

The published 2026.9.4 Windows updater cannot complete an update to a release
that migrates shared state beyond schema 17. The new package refuses the
migration while the old updater is still running, and a failed stage leaves the
original package and Gateway in place.

Wait for the updater to exit and review its result. Then create a
[verified backup](/install/updating/rollback-and-recovery#before-updating-create-a-verified-backup)
and follow the [manual package-manager procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun)
from an independent shell. Keep the original service account, package prefix,
profile, and state/config overrides. Stop the Gateway through its owner before
replacing the package, run the newly installed Doctor, then start and verify the
Gateway. Do not lower schema markers or run an older build against migrated data.

## WSL2 Gateway

WSL2 is the most Linux-compatible Gateway runtime on Windows. Windows Hub can
set up an app-owned WSL Gateway (see [First launch](#first-launch)), or you can
install manually inside your own distro.

Manual setup:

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

Restart WSL from PowerShell:

```powershell
wsl --shutdown
```

Then install OpenClaw inside WSL with the Linux quickstart:

```bash
curl -fsSL https://openclaw.ai/install.sh | bash
openclaw gateway status
```

## Gateway auto-start before Windows login

For headless WSL setups, make sure the full boot chain runs even when no one
logs into Windows.

Inside WSL:

```bash
sudo apt-get install -y dbus-x11
sudo loginctl enable-linger "$(whoami)"
openclaw gateway install
```

In PowerShell as Administrator:

```powershell
schtasks /create /tn "WSL Boot" /tr "wsl.exe -d Ubuntu --exec dbus-launch true" /sc onstart /ru "$env:USERNAME"
```

Replace `Ubuntu` with your distro name from:

```powershell
wsl --list --verbose
```

<Note>
- **`dbus-launch true`, not `/bin/true`**: WSL 2.6.1.0 and later
  ([microsoft/WSL #13416](https://github.com/microsoft/WSL/issues/13416))
  stops the distro 15-20 seconds after the last client exits, even with linger
  enabled. `dbus-launch true` keeps a process alive.
- **`/ru "$env:USERNAME"`, not `/ru SYSTEM`**: the SYSTEM account cannot see
  per-user WSL distros, so the task runs but the distro never starts. Windows
  prompts for your password when you create the task.

</Note>

After reboot, verify from WSL:

```bash
systemctl --user is-enabled openclaw-gateway.service
systemctl --user status openclaw-gateway.service --no-pager
```

## Expose WSL services over LAN

WSL has its own virtual network. If another machine must reach a service
inside WSL, forward a Windows port to the current WSL IP. The WSL IP can
change after restarts, so refresh the forwarding rule when needed.

Example in PowerShell as Administrator:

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

Notes:

- SSH from another machine targets the Windows host IP, e.g. `ssh user@windows-host -p 2222`.
- Remote nodes must point at a reachable Gateway URL, not `127.0.0.1`.
- Use `listenaddress=0.0.0.0` for LAN access, `127.0.0.1` for local-only access.

## Troubleshooting

<a id="powershell-execution-policy" />

### PowerShell refuses to run `openclaw.ps1`

Windows PowerShell with an effective execution policy of Restricted resolves a
bare `openclaw` command to npm's `openclaw.ps1` shim and stops before OpenClaw
starts. Leave the execution policy unchanged. The install also includes
`openclaw.cmd` in that same directory. This is npm's global shim, not the
desktop app launcher at `%USERPROFILE%\.openclaw\bin\openclaw.cmd`. For the
default npm prefix:

```powershell
& "$env:APPDATA\npm\openclaw.cmd" --version
& "$env:APPDATA\npm\openclaw.cmd" doctor --generate-gateway-token
```

If the error names a different `openclaw.ps1` path, that directory is the npm
prefix. Run the `openclaw.cmd` beside it:

```powershell
$shim = (Get-Command openclaw.ps1).Source
& (Join-Path (Split-Path $shim) "openclaw.cmd") doctor --generate-gateway-token
```

Doctor can ask to pause the managed Gateway while you review repairs. If you
accept, Doctor restores the previous service state when it finishes. A new token disconnects clients that still use the previous
secret.

### The Gateway Scheduled Task is disabled

`openclaw gateway status` and Doctor report a registered but **DISABLED** task.
Run `openclaw gateway start` or `openclaw doctor --fix` with the installation's
profile and state/config overrides to re-enable and start it. A task that
OpenClaw cannot verify as its own is left unchanged with an explanation.

### The Scheduled Task stops before the Gateway is ready

Run `openclaw gateway status --json`, then inspect the local [Gateway log](/gateway/logging).
Entries from `gateway/task-supervisor` record the exit code, signal, and the
last 8,192 characters of stderr, including failures before Gateway logging
starts. A successful task result alone does not prove the Gateway is healthy.

Task Scheduler's [`RestartOnFailure` policy](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-tsch/2ff4aa5a-7bc4-449f-bbb1-27475645867f)
does not restart a Gateway that launches and then exits with an error, such as
an occupied port. Fix the logged cause, then run `openclaw gateway start`.

### The tray icon does not appear

Check Task Manager for `OpenClaw.Tray.WinUI.exe`. If it is running, open the
hidden tray-icons area and pin it. If not, launch **OpenClaw Companion** from
the Start menu.

### Local setup fails

Open the setup log from Windows Hub or inspect:

```powershell
notepad "$env:LOCALAPPDATA\OpenClawTray\Logs\Setup\easy-setup-latest.txt"
```

Common causes: disabled WSL, blocked virtualization, stale app-owned WSL
state, or a network failure while installing the Gateway package.

For native setup, common causes are a missing or blocked WinGet or Microsoft
Store, or a Gateway that is slow to start the first time. The setup page offers
**Collect Gateway diagnostics** for a redacted ZIP and **Open terminal** inside
the isolated Gateway, then **Retry setup**.

### The app says pairing is required

Approve the operator or node request from the Gateway:

```powershell
openclaw devices list
openclaw devices approve <requestId>
```

If the device already had a token, reconnect from the Connections tab after
approval.

For node mode, also complete the separate node approval in
[Windows node mode](#windows-node-mode).

### Web chat cannot reach a remote Gateway

Remote web chat needs HTTPS or localhost. For self-signed certificates, trust
the certificate in Windows, or use an SSH tunnel to a localhost URL.

### `screen.snapshot`, camera, or audio commands fail

Confirm Windows permissions for camera, microphone, screen capture, and
notifications. Packaged installs declare the protected capabilities, but
Windows may still prompt the first time a command uses them.

### Git or GitHub connectivity fails

Some networks block or throttle HTTPS to GitHub. If `git clone` or
`gh auth login` fails, try another network, a VPN, or an HTTP/HTTPS proxy.

For token-based `gh` auth in the current session:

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
