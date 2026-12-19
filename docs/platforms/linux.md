---
summary: "Linux support + companion app status"
read_when:
  - Looking for Linux companion app status
  - Enabling camera, location, or notifications on a Linux node host
  - Planning platform coverage or contributions
  - Debugging Linux OOM kills or exit 137 on a VPS or container
title: "Linux app"
---

The Gateway is fully supported on Linux. Node is the default and recommended
runtime; Bun 1.4.4+ builds with WAL-reset-safe `node:sqlite` can run OpenClaw as
an explicit opt-in. Use `pnpm` rather than Bun for dependency installation.

## Desktop companion

The OpenClaw Linux companion is a Tauri desktop app for local and remote
Gateways. On Windows, use the native [Windows Hub](/platforms/windows#recommended-windows-hub);
stable Windows downloads for this cross-platform
[Tauri app](/platforms/windows#backup-tauri-desktop-app) are paused. On Linux, it:

- sets up a local Gateway automatically on fresh installs, with manual local,
  discovered remote, direct URL, and SSH choices if setup fails
- installs the OpenClaw CLI and runs fresh local installs on the bundled
  OpenClaw Bun fork, without a global CLI install; release builds install their
  matching stable version, development builds use Development
- exposes the app-managed CLI in new terminals; a terminal PATH error leaves the
  CLI installed and reports the incomplete step
- attaches to a healthy Gateway before attempting service changes
- delegates install, start, stop, and restart to the CLI-managed systemd user service
- discovers nearby Bonjour Gateways and opens each Control UI in its own window,
  so several dashboards can be used at once
- opens custodian onboarding after automatic local setup; manual setup keeps the
  explicit Models picker
- continues into guided onboarding after connecting a new model, which can import
  detected Claude Code, Codex, or Hermes memories (also under **Settings → Import Memory**)
- stays available from the system tray when its window is closed

Window controls share the dashboard's top row. Drag empty header space or a
session title to move the window; double-click to maximize or restore. With an
older Gateway whose dashboard does not support this layout, the companion keeps
the system title bar; update the Gateway to get unified window controls. Setup
and Quick Chat screens follow the system light or dark appearance; the dashboard
keeps its own appearance setting.

### Chrome extension setup

The app prepares the local Chrome native helper at startup and after CLI
installation. Release builds reuse a matching CLI or download a version-matched
browser runtime into their app-data directory (internet required). This does
not change any Gateway service or the selected remote connection.

Choose **Set Up Chrome Extension…** in the tray to retry setup and open the
Chrome Web Store listing. You still click **Add to Chrome** in the Store. Once
enabled, host-local setups pair automatically. A remote-only desktop connection
still needs a browser node on this computer to expose its tabs to the remote
Gateway. Development builds use an existing local CLI instead of downloading a
runtime; the Windows Tauri build does not provide this installer. See
[Chrome extension](/tools/chrome-extension).

### Desktop compatibility

The companion defaults to JIT: the pinned OpenClaw Bun fork plus its matching
OpenClaw package. Windows Tauri releases use the signed Windows fork. See
[Bun compatibility](/install/bun-compatibility).

An experimental AOT build is available from source: set
`OPENCLAW_DESKTOP_RUNTIME=aot` and `OPENCLAW_DESKTOP_AOT_ARTIFACT` to a prebuilt
[standalone artifact](/install/standalone#desktop-app-artifacts) (keep its
executable, `manifest.json`, and runtime sidecar together), or use the manual
**Linux App** workflow inputs `desktop_runtime`, `aot_run_id`, and
`aot_artifact_name`. `OPENCLAW_DESKTOP_RUNTIME=jit` switches back; release builds
remain JIT. AOT supports glibc Linux x64/arm64 and Apple silicon macOS Tauri
builds (macOS 26.2+). See the
[Linux app README](https://github.com/openclaw/openclaw/blob/main/apps/linux/README.md#select-jit-or-experimental-aot).

Published AMD64 AppImages require glibc 2.35+ and a `libstdc++` that provides
`GLIBCXX_3.4.30`. Ubuntu 22.04 and Debian 12 meet that floor; RHEL 9 and Rocky
Linux 9 (glibc 2.34) cannot run the AppImage, even extracted.

`.deb` installs stay owned by the system package manager; installing the
download does not add an APT repository. AppImages use the signed in-app updater.
Updating the app does not change an existing Gateway service; see
[Use the bundled runtime](#adopt-the-bundled-runtime). GNOME shows the tray only
with an AppIndicator extension.

Global shortcuts work on X11. On Wayland they are unavailable; use the tray's
**Quick Chat** entry when your desktop provides a tray host.

The **Microphone access** dialog names the requesting Gateway. Choose **Deny**
or **Allow for Now**. For a trusted Primary or saved Gateway, **Always Allow**
remembers your choice across restarts. This covers microphone input only.
Use HTTPS or a loopback Gateway address.

To remove a saved permission, open that Gateway and go to **Settings → Gateway**.
Under **Microphone access**, choose **Forget microphone access**.

If the Gateway is offline or its settings lack that button, choose **Microphone
access…** in the OpenClaw tray menu or press `Ctrl+Shift+M` in a dashboard.
Select the Gateway and choose **Forget microphone access**. Other Gateways keep
their permissions. Restart OpenClaw to clear temporary access in open windows.

[Talk mode](/nodes/talk) over WebRTC requires WebRTC support in the system
WebKitGTK. Gateway relay and provider WebSocket transports use Web Audio and need
a compatible provider. Without `RTCPeerConnection`, open the dashboard in a
WebRTC-capable browser to use WebRTC.

The app's own node exposes desktop streaming only. Other device commands belong
to the [CLI node host](/cli/node) and its [Linux Node plugin](#node-capabilities).
The [native macOS app](/platforms/macos) and [Windows Hub](/platforms/windows)
are separate applications; the macOS Tauri build is an opt-in test bundle.

### Gateway selection

Open **Gateways → Manage Gateways…** from the app or tray menu to save a direct
URL or SSH connection with **Add Gateway** or **Edit**. Under
**Authentication**, choose token or password; **Show credential** reveals the
value. Leave the credential blank to keep the saved one. SSH certificate pins
are under **Advanced connection settings**.

The dashboard's profile menu switches only its current window; Control-click
opens another window. **Open … in New Window** creates an independent window.

The Primary Gateway owns Quick Chat and the desktop connection. Change it with
**Set as Primary** on a saved token-authenticated connection. Credentials are
kept in the OS credential store; Linux requires an unlocked Secret Service such
as GNOME Keyring or KWallet. If the store is unavailable, a notice appears; fix
it and use **Manage Gateways… → Try again**. Each saved Gateway keeps its own
dashboard storage, so device pairing survives restarts; removing the Gateway
discards it.

If a saved Gateway fails to load, the window returns to its connection editor.
The macOS Tauri build is named **OpenClaw-Tauri** and keeps its connections
separate from the native **OpenClaw** app.

<a id="adopt-the-bundled-runtime" />

### Use the bundled runtime

Fresh local setup installs the Gateway on the app's bundled runtime through the
standard CLI. Existing Gateways are never changed automatically, including after
app updates.

To move an existing Gateway (Node, an older bundled Bun, or another runtime) to
the app's runtime, choose **Use bundled runtime…** in the tray or **Manage
Gateways**. The action refuses if the service definition or runtime changed
after you confirmed. A stopped Gateway stays stopped; choose **Start Gateway**
first. On a failed health check, the app shows the error and a CLI command to
return to the previous runtime. Previous runtimes stay on disk.

To return to Node, install a [supported Node version](/install/node-compatibility)
if needed, then run:

```sh
openclaw gateway install --force --runtime node
```

For a specific executable, use
`openclaw gateway install --force --runtime-path /absolute/path/to/node-or-bun`.
Windows Tauri also uses this action; Windows AOT is unsupported. The macOS Tauri
app is separate from the [native macOS app](/platforms/mac/bundled-gateway).

### Desktop sharing

Toggle **Settings → This computer → Capabilities → Desktop sharing** (**This
Mac** on the macOS Tauri build). Sharing starts enabled; an existing
`desktop.host.enabled: false` stays off until you enable it in the app. It
requires a local OpenClaw CLI, even with a remote Gateway, and an authenticated
local VNC server (on macOS, enable **Screen Sharing**). Approve the desktop
capability on the Primary Gateway, then open it from **Systems**. See
[paired node desktops](/gateway/config-browser-ui-desktop#paired-node-desktops).

The status row reports missing CLI or invalid configuration. Turning sharing
off, changing the Primary Gateway, or quitting stops sharing; closing the window
to the tray does not. The sharing choice persists across restarts.

### First-run setup

With no saved configuration or Gateway profiles, the app sets up a local Gateway
automatically and opens custodian onboarding, which prepares available AI access.
**Use a different Gateway** opens Manage Gateways, **Review permissions** opens
this computer's permissions, and **Open AI setup** opens Models. Automatic setup
never joins a discovered Gateway. If it fails, the manual choices appear with the
error.

In manual setup:

- **On this computer** installs missing prerequisites and starts the Gateway as a
  systemd user service.
- **On another computer** connects to an existing Gateway: select a discovered
  one, enter a **Gateway URL**, or choose **SSH tunnel** with a target such as
  `user@gateway-host`. The port defaults to `18789`. Expand **Gateway
  authentication** for a token or password. No local Gateway is installed.

Use HTTPS or `wss://` for public direct connections; limit plain HTTP or `ws://` to loopback,
trusted private networks, and Tailnet hosts. If the configuration sets
`gateway.remote.tlsFingerprint`, use **SSH tunnel**: the app rejects direct
connections because the embedded browser cannot enforce a certificate pin.
Saved remote credentials can use environment- or file-backed SecretRefs; exec
and shared-store references must be resolved on the Gateway host. SSH uses your
existing OpenSSH keys and host verification. See [Remote access](/gateway/remote).

After connecting, Models lists AI access available to the Gateway. Nothing is
selected or saved until you choose it, and a successful model response is
required before opening the agent. If a live model test fails, retry or choose
another connection. An uncertain error keeps replacement setup blocked because
settings may already be saved. For an unresolved result after a restart, use
**Verify & use selected model** or wait and choose **Check again**.

Ollama discovery uses models already loaded in memory. For an idle installed
model, choose **Choose connection → Local only** on its card. See
[Ollama](/providers/ollama). For OpenAI, choose **ChatGPT Login** (subscription)
or **OpenAI API Key** (API billing). Browser sign-in completes on the Gateway
host; if it is remote or its localhost callback is unreachable, use **ChatGPT
Device Pairing** from the additional sign-in options. See
[OpenAI](/providers/openai) and [OAuth](/concepts/oauth).

A supported provider API key in the app's environment is passed to the Gateway
service in an owner-only environment file. Admin keys, GitHub tokens, and other
variables are not copied.

### Host sleep

**Keep computer awake** in the tray prevents idle sleep while the companion runs.
It is off by default and persists across restarts. It does not change power
settings. If the OS cannot honor it, the menu marks it **inactive** and reports
the error. Linux uses GNOME's session manager or an xdg-desktop-portal backend
with idle inhibition, which may also prevent dimming and auto-lock. The macOS and
Windows Tauri builds prevent only system idle sleep.

With systemd-logind, the companion prepares its local Gateway before the host
sleeps and resumes it after wake. Remote Gateways are not affected. Without
logind or the system bus, this hook stays off and the app runs normally.

### Download

Stable releases attach `OpenClaw-<version>-amd64.deb`,
`OpenClaw-<version>-amd64.AppImage`, and `SHA256SUMS.linux-app.txt` to the
[GitHub release](https://github.com/openclaw/openclaw/releases). Linux bundles
can appear after the Gateway release; download only a release that lists them.

```bash
sudo apt install ./OpenClaw-<version>-amd64.deb
```

Or mark the AppImage executable and run it. AppImages need FUSE 2
(`sudo apt install libfuse2`, or `libfuse2t64` on Ubuntu 24.04+); without it,
run with `APPIMAGE_EXTRACT_AND_RUN=1`.

### Media codecs

WebM/VP9, Opus, Vorbis, and WAV play through GStreamer `plugins-good`. H.264/MP4,
AAC, and MP3 need `libav` and/or `plugins-bad`. The `.deb` declares all three as
dependencies; the AppImage bundles them. For a source build, install:

```bash
sudo apt update && sudo apt install gstreamer1.0-libav gstreamer1.0-plugins-good \
  gstreamer1.0-plugins-bad gstreamer1.0-tools patchelf xdg-utils unzip
```

To build the `.deb` and AppImage from source, follow
[Packaging in the Linux app README](https://github.com/openclaw/openclaw/blob/main/apps/linux/README.md#packaging).

### Raspberry Pi and low-memory desktops

For headless Gateway hosts, see [Raspberry Pi swap setup](/install/raspberry-pi#setup)
and [Gateway service](#gateway-service-systemd). These settings apply to the
companion's WebKitGTK WebView. Set them in the companion launcher, not a shell
profile or Gateway service; for an AppImage, replace `openclaw-desktop` with its
path.

For a blank or frozen window on a Pi with Mesa (source-built ARM64), quit fully
and launch with:

```bash
WEBKIT_DISABLE_DMABUF_RENDERER=1 WEBKIT_DISABLE_COMPOSITING_MODE=1 openclaw-desktop
```

This [helped on Pi 5 with Debian 13 and WebKitGTK 2.52](https://github.com/openclaw/openclaw/issues/138279#issuecomment-5547961043);
it does not imply an official ARM64 release. For WebView memory pressure, try
`JSC_useJIT=false openclaw-desktop`, which trades JavaScript speed for memory.

### Quick Chat

Open Quick Chat with `Ctrl+Shift+Space` or the **Quick Chat** tray item. On X11,
use the gear to record or reset a custom shortcut; the **Quick Chat shortcut**
tray toggle turns it on or off. On Wayland, shortcut settings are hidden.
`Ctrl+Shift+O` opens a new session in the focused dashboard only.

The agent chip shows the selected agent; select it to switch. If the Gateway
requires a choice, Return opens the picker and keeps your draft. If the agent
changes before sending, your draft is kept. Messages use the agent's main session.
Return sends, Shift-Return adds a newline, `Ctrl+Enter` sends and opens the
dashboard, and `Esc` dismisses the bar. Replies stream above the composer; you
can draft the next message while one streams. Type `/stop` and press Return to
stop a reply. If Quick Chat says the conversation changed, stop the reply from
the original conversation in OpenClaw.

Quick Chat keeps its own device identity and Gateway device token in a mode
`0600` file in the app config directory. It uses the CLI's shared token or
password only to pair the first time. Status messages:

| Message                                                                    | Meaning                                                                                                            |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| **Gateway unreachable — retrying**                                         | No connection; send is disabled until it reconnects.                                                               |
| **Approve this device in the dashboard (Nodes)**                           | Pairing is pending on a remote Gateway.                                                                            |
| **Gateway requires a credential — open the dashboard on the gateway host** | A shared credential is missing; no pairing request is waiting.                                                     |
| **Gateway TLS trust failed — check the certificate fingerprint**           | The pinned TLS certificate does not match.                                                                         |
| **Interrupted**                                                            | The connection dropped mid-reply. After reconnecting, Quick Chat fetches the complete reply if the Gateway has it. |
| **Stopped**                                                                | The reply was stopped.                                                                                             |

More specific remediation text from the Gateway replaces these fallback notices.

If the Gateway's shared secret is a SecretRef, the CLI cannot pass it to the app:
existing paired installs keep working, but a fresh install cannot pair. Quick
Chat does not support setup codes or `bootstrapToken`.

If the connection drops before a send is confirmed, Quick Chat keeps the draft;
reconnecting alone does not resend. If the queued message was canceled in
another window, press Send to send it again. If it had started and was then
stopped, Send recovers the stopped reply instead of starting another turn. After
a confirmed failure, press Send again to retry without editing the draft.

## CLI and SSH alternative

The CLI is the simplest option for a headless server or VPS:

1. Install [Node 24.16.0+ on 24.x or Node 26.1.0+](/install/node) with a
   WAL-reset-safe linked SQLite library. Node 26 is recommended. For security,
   Node 24.24.0+ on 24.x or Node 26.15.1+ is strongly recommended.
2. On npm 12 or npm 11.16+, run `npm i -g openclaw@latest --allow-scripts=openclaw`. On npm 11.15 and earlier, omit `--allow-scripts=openclaw`.
3. `openclaw onboard --install-daemon`
4. From your laptop: `ssh -N -L 18789:127.0.0.1:18789 <user>@<host>`
5. Open `http://127.0.0.1:18789/` and authenticate with the configured shared
   secret (token by default; password if `gateway.auth.mode` is `"password"`).

Full server guide: [Linux Server](/vps). Step-by-step VPS example:
[exe.dev](/install/exe-dev).

## Node capabilities

The bundled Linux Node plugin gives the CLI `openclaw node` service device capabilities without the desktop app. A command is advertised only when its capability is enabled and the required local tool exists.

| Capability                              | Default | Requirement                                                           |
| --------------------------------------- | ------- | --------------------------------------------------------------------- |
| Desktop notifications (`system.notify`) | On      | `notify-send` from libnotify and a desktop notification session       |
| Camera photos and clips (`camera.*`)    | Off     | FFmpeg, V4L2 camera access, and PulseAudio or PipeWire for clip audio |
| Location (`location.get`)               | Off     | GeoClue2 and its `where-am-i` demo                                    |

Configure the plugin in `openclaw.json`:

```json5
{
  plugins: {
    entries: {
      "linux-node": {
        config: {
          notify: { enabled: true },
          camera: { enabled: true },
          location: { enabled: true },
        },
      },
    },
  },
}
```

Restart the node service after changing these settings. Then approve the node's command surface on the Gateway (separate from device pairing; until then `caps` and `commands` stay empty):

```bash
openclaw nodes pending
openclaw nodes approve <requestId>
```

The service user needs camera access (commonly the `video` group). Clips use the default PulseAudio or PipeWire source when `includeAudio` is true; there is no standalone microphone command. Location requires the host's GeoClue policy to permit the service user.

`camera.snap` and `camera.clip` also require explicit Gateway arming through `gateway.nodes.commands.allow`. See [Camera capture](/nodes/camera) and [Location command](/nodes/location-command) for payloads, limits, and errors.

## Install

- [Getting Started](/start/getting-started)
- [Install & updates](/install/updating)
- Optional: [Bun package workflow](/install/bun), [Nix](/install/nix), [Docker](/install/docker)

## Gateway service (systemd)

Install with one of:

```bash
openclaw onboard --install-daemon
openclaw gateway install
openclaw configure   # select "Gateway service" when prompted
```

Repair or migrate an existing install with `openclaw doctor`.

`openclaw gateway install` renders a systemd **user** unit by default. Full
service guidance, including the **system**-level unit for shared or always-on
hosts, lives in the [Gateway runbook](/gateway#supervision-and-service-lifecycle).

On hosts without a supported service manager, run the Gateway in the foreground
or under your own supervisor, such as rc.d. `openclaw gateway status --deep`
reports **no supported service manager detected** and marks any leftover unit as
stale. Updates continue with a warning; restart your Gateway manually afterwards.
On a systemd host, an unavailable user session bus is a separate service-access
diagnostic.

Write a unit by hand only for a custom setup. Minimal user-unit example
(`~/.config/systemd/user/openclaw-gateway[-<profile>].service`):

```ini
[Unit]
Description=OpenClaw Gateway (profile: <profile>)
After=network-online.target
Wants=network-online.target
StartLimitBurst=10
StartLimitIntervalSec=300

[Service]
ExecStart=/usr/local/bin/openclaw gateway --port 18789
Restart=always
RestartSec=5
RestartPreventExitStatus=78
TimeoutStopSec=330
TimeoutStartSec=30
SuccessExitStatus=0 143
OOMPolicy=continue
KillMode=mixed
Delegate=yes
DelegateSubgroup=gateway

[Install]
WantedBy=default.target
```

Enable it:

```bash
systemctl --user enable --now openclaw-gateway[-<profile>].service
```

In custom units:

- Do not quote `WorkingDirectory=` or `EnvironmentFile=` paths, even with spaces.
- Use one `EnvironmentFile=` per absolute path; systemd ignores relative paths
  and expands globs, so backslash-escape literal glob characters.
- Write `%%` for a literal percent sign.
- Managed working-directory paths must not end in spaces or tabs; OpenClaw
  rejects them.
- Hand-written units do not get the adaptive heap sizing that
  `openclaw gateway install` writes. Prefer the managed installer, or set an
  explicit heap limit with native-memory headroom.

`TimeoutStopSec=330` covers the Gateway's five-minute drain plus teardown. Inspect
the managed unit with `systemctl --user cat openclaw-gateway[-<profile>].service`.

Host shutdown also stops `user@<uid>.service`, whose timeout can cut the drain
short (Ubuntu 24.04 sets five seconds in
`/usr/lib/systemd/system/user@.service.d/timeout.conf`). Doctor and Gateway
status warn when it is below 90 seconds. Check it with
`systemctl show user@$(id -u).service -p TimeoutStopUSec`, and raise it in
`/etc/systemd/system/user@<uid>.service.d/zz-openclaw-stop-timeout.conf`:

```ini
[Service]
TimeoutStopSec=90
```

Use `330` to allow the full drain at the cost of slower shutdowns. Run
`sudo systemctl daemon-reload` and check the value again.

## Memory pressure and OOM kills

### Agent exec resource isolation

On systemd 254+ with cgroup v2, managed units use `Delegate=yes` and
`DelegateSubgroup=gateway`. OpenClaw then runs agent tool commands and their
PTYs in a sibling `agent-exec` cgroup, separate from the `gateway` cgroup.
Gateway-internal commands stay in `gateway`. No setting is needed; without
writable delegation OpenClaw continues without isolation and logs the missing
prerequisite once at startup.

| Limit         | `agent-exec` value                                                                                                                                                          |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CPU weight    | `10` (Gateway: `100`); relative share under contention, not a cap                                                                                                           |
| `memory.high` | The full [shared host-exec RAM allowance](/tools/exec#host-memory-protection); the sampler handles cancellation                                                             |
| `io.max`      | Non-rotational: 250 MiB/s each direction and 40,960 IOPS. Rotational or unknown (`queue/rotational`): I/O sizing basis / (`600` × device count) bytes/s, rate / `4096` IOPS |

The I/O sizing basis is the smaller of one quarter of effective host RAM and half the RAM
left after Gateway RSS (for example, 4 GiB on one rotational disk gives about
6.8 MiB/s). Half of any finite ancestor IO limit further caps each rate. Limits
apply to devices backing the Gateway state directory and are set at Gateway
startup. Operator service resource limits still apply. Existing delegated I/O
installations keep their hierarchy and use sampled memory enforcement.

If the state directory's filesystem has no block device (for example ZFS,
tmpfs, overlayfs, or NFS, including default Proxmox LXC containers), or its
backing devices cannot be identified, startup skips only `io.max`. Agent
commands keep CPU weight `10` and `memory.high`, and the Gateway logs an
`IO ceiling skipped` warning with the reason; agent disk IO is not capped.

The `agent exec cgroup cleanup: source=...` log reports `reclaimed`, `removed`,
`skippedPopulated`, `errors`, and `watching` counts for per-command cgroups;
`reclaimed` counts successful reclaim requests, not bytes. A
helper or daemon that stays alive keeps its cgroup populated and is skipped.
If `memory.reclaim` is unavailable, OpenClaw logs a warning and removes the
empty cgroup anyway.

To enable isolation on an older managed unit, run `openclaw doctor --fix` or
`openclaw gateway install --force`; normal updates keep the existing delegation.
For a custom unit, add the two directives above and reload and restart it.
Doctor and Gateway status name any controllers missing from a running Gateway.

If the user manager lacks `cpu`, `io`, or `memory`, a Gateway drop-in cannot
supply it. Check that the host supports the controller and no enclosing slice
disables it. Stock Ubuntu delegates only `pids memory cpu`, so add a system-level
drop-in that keeps the packaged list:

```ini
# /etc/systemd/system/user@<uid>.service.d/override.conf
[Service]
Delegate=pids memory cpu io
```

Run `sudo systemctl daemon-reload` and recheck the user manager's
`cgroup.controllers`. If it lists the controller,
`systemctl --user daemon-reexec` and a Gateway restart may be enough (works on systemd 252, 255,
and 259, not 257 on Debian 13); otherwise reboot. If the Gateway still lacks the
controller, check enclosing slices: for example, `DisableControllers=io` on
`app.slice` blocks `io`.

On Bun, isolating PTY commands also requires `node` on `PATH`; without it, PTY
commands run in the Gateway cgroup with a partial-isolation warning.

### Child-first OOM policy

When a host, VM, or container runs out of memory, the kernel picks a process to
kill. OpenClaw makes transient children the preferred victim so the Gateway,
which owns sessions and channel connections, survives. Eligible children get
`oom_score_adj` `1000` (unprivileged; a process may raise its own score):

- supervisor-managed command children
- PTY shell children
- MCP stdio server children
- managed local model and embedding service children
- OpenClaw-launched browser/Chrome processes
- the directory watch helper and SQLite read-only helpers

Sandbox backends keep their own OOM policy. Managed local model and embedding
services skip the adjustment when their environment defines `SHELLOPTS`,
`BASHOPTS`, a `BASH_FUNC_*` key, or a reserved
`OC_INTERNAL_OOM_EXEC_{BASH_ENV,ENV,CDPATH,PS4}` carrier.

The adjustment is Linux-only and is skipped when `/bin/sh` is unavailable or the
child env sets `OPENCLAW_CHILD_OOM_SCORE_ADJ` to `0`, `false`, `no`, or `off`.
Use that opt-out only for diagnosis; it makes the Gateway more likely to be
killed.

Verify a child:

```bash
cat /proc/<child-pid>/oom_score_adj
```

Covered children show `1000`; the Gateway keeps its normal score (usually `0`).
If `/proc` is not writable, children run without the bias and no error is shown.

`OOMPolicy=continue` keeps the service running when the OOM killer picks a
child; only that child's session reports an error.

This does not replace memory tuning. If children are killed repeatedly, raise
the memory limit, reduce concurrency, or add resource controls (systemd
`MemoryMax=`, container memory limits).

## Related

- [Install overview](/install)
- [Linux server](/vps)
- [ChromeOS (Crostini)](/platforms/chromeos)
- [Raspberry Pi](/install/raspberry-pi)
- [Gateway runbook](/gateway)
- [Gateway configuration](/gateway/configuration)
