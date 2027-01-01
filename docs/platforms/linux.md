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
runtime; Bun 1.4.4+ builds with WAL-reset-safe `node:sqlite` are an explicit
opt-in. Use `pnpm` rather than Bun to install dependencies.

## Desktop companion

The OpenClaw Linux companion is a Tauri desktop app for local and remote
Gateways. It can set up a local Gateway on the bundled OpenClaw Bun fork, find
nearby Gateways, and open each Control UI in its own window. It installs the
OpenClaw CLI for new terminals and stays in the system tray when its window is
closed. Importing Claude Code, Codex, or Hermes memories is offered during
onboarding and under **Settings → Import Memory**.

During local setup, the app makes the default `~/.openclaw` folder and its
launcher and runtime directories private (`0700`) when it can verify ownership.
It leaves custom locations and shared folders such as `~/.config` alone. If
setup names a folder, [check its permissions](/cli/gateway/restart-and-supervision#install-identity)
before retrying. Reinstalling won't fix a shared folder.

On Windows, use [Windows Hub](/platforms/windows#recommended-windows-hub); stable
downloads of the [Windows Tauri app](/platforms/windows#backup-tauri-desktop-app)
are paused. The macOS Tauri build is an opt-in test bundle named
**OpenClaw-Tauri**, separate from the [native macOS app](/platforms/macos).

### Download

Stable releases attach `OpenClaw-<version>-amd64.deb`,
`OpenClaw-<version>-amd64.AppImage`, and `SHA256SUMS.linux-app.txt` to the
[GitHub release](https://github.com/openclaw/openclaw/releases). Linux files can
appear after the Gateway release; download only from a release that lists them.

```bash
sudo apt install ./OpenClaw-<version>-amd64.deb
```

Or mark the AppImage executable and run it. AppImages need FUSE 2
(`sudo apt install libfuse2`, or `libfuse2t64` on Ubuntu 24.04+); without it,
run with `APPIMAGE_EXTRACT_AND_RUN=1`.

AppImages update themselves. If you chose an AppImage to open `openclaw://`
links, **run the updated AppImage once at the original path before moving or
renaming it**. This lets OpenClaw recognize the app you chose. If you already
moved it and links stopped working, put it back under its original filename,
run it once, then move it and launch it again. Use a path without spaces if
`xdg-open` cannot launch it.

If link registration times out on a slow drive, allow more time at launch.
For example, `OPENCLAW_TIMEOUTS='{"desktop.linux-link-lookup":15000}' openclaw-desktop`
raises the lookup limit from 5 to 15 seconds. Use whole milliseconds from 1 to 2147000000.
The desktop app reads this value from its launch environment.
`xdg-mime` gets 40% of the remaining time and another 20% to exit. The rest
allows for GIO and file checks. After the limit, the app defers registration
until the next launch. Writes already underway finish normally.

The `.deb` does not add an APT repository, so install new versions yourself.
Updating the app does not change an existing Gateway service.

### Desktop compatibility

- **AppImage:** requires glibc 2.35+ and `GLIBCXX_3.4.30`, as in Ubuntu 22.04 and
  Debian 12. RHEL 9 and Rocky Linux 9 cannot run it.
- **Tray:** GNOME needs an AppIndicator extension.
- **Global shortcuts:** X11 only. On Wayland, use **Quick Chat** in the tray.
- **Microphone:** the app asks before a Gateway dashboard can record. Use HTTPS
  or a loopback Gateway address.
- **[Talk mode](/nodes/talk):** WebRTC needs support in the system WebKitGTK. If
  `RTCPeerConnection` is missing, open the dashboard in a browser.
- **Window controls:** older Gateways show the system title bar until you update
  the Gateway.
- **Node:** the app's own node shares the desktop only. For other device commands,
  use the [CLI node host](/cli/node) with the [Linux Node plugin](#node-capabilities).

An experimental AOT runtime is available from source; see the
[Linux app README](https://github.com/openclaw/openclaw/blob/main/apps/linux/README.md#select-jit-or-experimental-aot).
Release builds use JIT.

### First-run setup

With no saved configuration or Gateway profiles, the app sets up a local Gateway
and opens onboarding. It never joins a discovered Gateway on its own. Choose
**Use a different Gateway** to connect elsewhere, or use the manual choices if
setup fails:

- **On this computer** installs missing prerequisites and starts the Gateway as a
  systemd user service.
- **On another computer** connects to a discovered Gateway, a **Gateway URL**, or
  an **SSH tunnel** target such as `user@gateway-host` (default port `18789`).
  Expand **Gateway authentication** for a token or password.

Use HTTPS or `wss://` for public direct connections; limit plain HTTP or `ws://`
to loopback, trusted private networks, and Tailnet hosts. If the configuration
sets `gateway.remote.tlsFingerprint`, use **SSH tunnel**, because direct
connections cannot enforce a certificate pin. Saved remote credentials can use
environment- or file-backed SecretRefs; exec and shared-store references must be
resolved on the Gateway host. See [Remote access](/gateway/remote).

Models then lists the AI access available to the Gateway. Nothing is saved until
you choose it and the model responds. If a result is uncertain, choose
**Verify & use selected model** or **Check again** before changing settings.

- **[Ollama](/providers/ollama):** only models loaded in memory are listed. For an
  idle one, choose **Choose connection → Local only**.
- **[OpenAI](/providers/openai):** choose **ChatGPT Login** (subscription) or
  **OpenAI API Key** (API billing). If the Gateway is remote, use **ChatGPT Device
  Pairing**. See [OAuth](/concepts/oauth).

A supported provider API key in the app's environment is passed to the Gateway
service in an owner-only file. Other variables are not copied.

### Gateway selection

Open **Gateways → Manage Gateways…** to add or edit a URL or SSH connection, its
token or password, and its SSH certificate pin (**Advanced connection settings**).
Leave the credential blank to keep the saved one. Removing a Gateway discards its
saved pairing.

The dashboard's profile menu switches its current window; Control-click opens
another one. The Primary Gateway owns Quick Chat and the desktop connection.
Change it with **Set as Primary** on a saved token-authenticated connection.

Credentials are kept in the OS credential store. Linux requires an unlocked
Secret Service such as GNOME Keyring or KWallet; fix it and choose
**Manage Gateways… → Try again** if a notice appears.

<a id="adopt-the-bundled-runtime" />

### Use the bundled runtime

Existing Gateways keep their runtime, including after app updates. To move one to
the app's runtime, choose **Use bundled runtime…** in the tray or **Manage
Gateways**. A stopped Gateway must be started first with **Start Gateway**. If
the health check fails, the app shows a command to return to the previous
runtime.

To return to a [supported Node version](/install/node-compatibility), run:

```sh
openclaw gateway install --force --runtime node
```

For a specific executable, use
`openclaw gateway install --force --runtime-path /absolute/path/to/node-or-bun`.

### Chrome extension setup

Choose **Set Up Chrome Extension…** in the tray to open the Chrome Web Store
listing, then click **Add to Chrome**. Local setups pair automatically. If you
use only a remote Gateway, you also need a browser node on this computer. Release
builds may download a browser runtime; the Windows Tauri build does not include
this installer. See [Chrome extension](/tools/chrome-extension).

### Desktop sharing

Open **Settings → This computer → Capabilities → Desktop sharing** to change the
setting. The macOS Tauri build labels this section **This Mac**. Sharing starts
enabled; an existing `desktop.host.enabled: false` stays off until you explicitly
enable it in the app. Your choice persists across app restarts and is independent
of **Keep computer awake**.

Sharing requires a local OpenClaw CLI, including when your Gateway is remote.
On Linux, enable `cua-computer` in the interactive X11 session and set
`desktop.host.native` to `true` in the local config to stream without a separate
VNC password. Native sharing is off by default.

On Windows, follow the [unsupported non-MSIX npm CLI procedure](/nodes/computer-use#show-the-desktop-on-a-phone)
to share the signed-in desktop. The Store alias runs in an isolated session,
and Windows Hub does not provide `desktop.stream`. On macOS, native streaming
requires the signed OpenClaw macOS app and its OS permissions.

An existing loopback VNC server on the implicit port `5900` retains its route and
authentication, including when a native provider is configured. Native streaming
is selected only when that port refuses the connection. Explicit external attach settings retain local VNC
authentication; on macOS,
that external route requires **Screen Sharing** in System Settings. Approve the
computer's desktop capability on the Primary Gateway when requested, then open
its desktop from **Systems**. See
[paired node desktops](/gateway/config-browser-ui-desktop#paired-node-desktops)
for authentication, pairing, and upgrade behavior.

The status row shows whether the app's desktop process is running or needs
attention. Pairing approval and the native provider (or explicitly configured
VNC server) must also be ready before the desktop can open. Missing CLI or invalid configuration errors appear here.
Turning sharing off, changing Primary Gateway, or quitting the app stops the old
desktop connection. Closing the window to the tray keeps sharing active.

### Host sleep

**Keep computer awake** in the tray prevents idle sleep while the companion runs.
It is off by default. On Linux it may also prevent dimming and auto-lock, and it
needs GNOME's session manager or an xdg-desktop-portal backend with idle
inhibition. If the OS cannot honor it, the menu marks it **inactive**.

### Media codecs

H.264/MP4, AAC, and MP3 need GStreamer `libav` and/or `plugins-bad`; other common
formats need `plugins-good`. The `.deb` and AppImage include all three. To
[build from source](https://github.com/openclaw/openclaw/blob/main/apps/linux/README.md#packaging),
install:

```bash
sudo apt update && sudo apt install gstreamer1.0-libav gstreamer1.0-plugins-good \
  gstreamer1.0-plugins-bad gstreamer1.0-tools patchelf xdg-utils unzip
```

### Raspberry Pi and low-memory desktops

For a blank or frozen window on a Pi with Mesa (source-built ARM64), quit fully
and launch with:

```bash
WEBKIT_DISABLE_DMABUF_RENDERER=1 WEBKIT_DISABLE_COMPOSITING_MODE=1 openclaw-desktop
```

For memory pressure, try `JSC_useJIT=false openclaw-desktop`, which trades
JavaScript speed for memory. For an AppImage, replace `openclaw-desktop` with its
path. For headless hosts, see [Raspberry Pi swap setup](/install/raspberry-pi#setup).

### Quick Chat

Open Quick Chat with `Ctrl+Shift+Space` or the **Quick Chat** tray item. On X11,
use the gear to change the shortcut and the **Quick Chat shortcut** tray toggle
to turn it off.

| Input                 | Action                                              |
| --------------------- | --------------------------------------------------- |
| Return / Shift-Return | Send / add a newline                                |
| `Ctrl+Enter`          | Send and open the dashboard                         |
| `Esc`                 | Dismiss the bar                                     |
| Agent chip            | Switch agent; messages use the agent's main session |
| `/stop` and Return    | Stop a reply                                        |
| `Ctrl+Shift+O`        | Open a new session in the focused dashboard         |

Status messages:

| Message                                                                    | Meaning                                                                                     |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **Gateway unreachable — retrying**                                         | No connection; send is disabled until it reconnects.                                        |
| **Approve this device in the dashboard (Nodes)**                           | Pairing is pending on a remote Gateway.                                                     |
| **Gateway requires a credential — open the dashboard on the gateway host** | A shared credential is missing; no pairing request is waiting.                              |
| **Gateway TLS trust failed — check the certificate fingerprint**           | The pinned TLS certificate does not match.                                                  |
| **Interrupted**                                                            | The connection dropped mid-reply. The complete reply is fetched on reconnect, if available. |
| **Stopped**                                                                | The reply was stopped.                                                                      |

Quick Chat pairs with the CLI's shared token or password, then uses its own device
token. If the shared secret is a SecretRef, a fresh install cannot pair. Setup
codes and `bootstrapToken` are not supported. If the connection drops before a
send is confirmed, the draft is kept; press Send again.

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

See [Linux server](/vps) for hosting options and [Remote access](/gateway/remote) for tunnel setup.

## Node capabilities

The bundled Linux Node plugin gives the CLI `openclaw node` service device capabilities without the desktop app:

| Capability                              | Default | Requirement                                                           |
| --------------------------------------- | ------- | --------------------------------------------------------------------- |
| Desktop notifications (`system.notify`) | On      | `notify-send` from libnotify and a desktop notification session       |
| Camera photos and clips (`camera.*`)    | Off     | FFmpeg, V4L2 camera access, and PulseAudio or PipeWire for clip audio |
| Location (`location.get`)               | Off     | GeoClue2 and its `where-am-i` demo                                    |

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

Restart the node service after changing these settings, then approve the node's command surface on the Gateway (separate from device pairing):

```bash
openclaw nodes pending
openclaw nodes approve <requestId>
```

The service user needs camera access (commonly the `video` group) and a GeoClue policy that permits location. `camera.snap` and `camera.clip` must also be listed in `gateway.nodes.commands.allow`. See [Camera capture](/nodes/camera) and [Location command](/nodes/location-command).

## Install

- [Getting Started](/start/getting-started)
- [Install & updates](/install/updating)
- Optional: [Bun package workflow](/install/bun), [Nix](/install/nix), [Docker](/install/docker)

## Gateway service (systemd)

`openclaw gateway install` (or `openclaw onboard --install-daemon`, or
`openclaw configure` with "Gateway service") installs a systemd **user** unit.
Repair or migrate it with `openclaw doctor`. For a **system**-level unit on shared
or always-on hosts, see the
[Gateway runbook](/gateway#supervision-and-service-lifecycle).

On hosts without systemd, run the Gateway in the foreground or under your own
supervisor, such as rc.d. `openclaw gateway status --deep` then reports
**no supported service manager detected**. Restart the Gateway yourself after
updates.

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
  Working-directory paths must not end in spaces or tabs.
- Use one `EnvironmentFile=` per absolute path, and backslash-escape literal glob
  characters. Write `%%` for a literal percent sign.
- Set an explicit heap limit with native-memory headroom. Only the managed
  installer sizes the heap for you.

Doctor and Gateway status flag `user@<uid>.service` stop timeouts under 90 seconds.
On Ubuntu 24.04, the timeout can be 5 seconds. `openclaw update status` also
warns when it can inspect the local Gateway user service. It skips this check
in Nix mode.

To check directly, run this on the host as the user who runs the Gateway:

```bash
systemctl show user@$(id -u).service -p TimeoutStopUSec
```

In `/etc/systemd/system/user@<uid>.service.d/zz-openclaw-stop-timeout.conf`,
set `TimeoutStopSec=90` under `[Service]`. Use `330` for a 5-minute
drain (slower shutdown). Run `sudo systemctl daemon-reload`.

WSL 2.6.2+, `/etc/wsl.conf`, `[boot]`: `systemd=true` and
`initTimeout=90000` (default 10000ms; 330000 for 330s). Restart WSL.
Windows may stop the VM early.

### distrobox and Toolbx

When a distrobox or Toolbx container shares the host's systemd user manager, a
service installed inside it would run on the host. OpenClaw refuses a fresh install
there without a wrapper;
[run the Gateway or node in the container, or install on the host](/cli/gateway/service#inside-distrobox-or-toolbx) instead.

## Memory pressure and OOM kills

### Agent exec resource isolation

On systemd 254+ with cgroup v2, managed services keep agent commands separate from the
Gateway. No setting is needed. If this is not available, OpenClaw runs without it and
logs the reason at startup.

| Limit         | `agent-exec` value                                                                                                         |
| ------------- | -------------------------------------------------------------------------------------------------------------------------- |
| CPU weight    | `10` (Gateway: `100`); relative share under contention, not a cap                                                          |
| `memory.high` | Memory left after the Gateway's reserve, at least the [shared host-exec RAM allowance](/tools/exec#host-memory-protection) |
| `io.max`      | Non-rotational: 250 MiB/s each direction and 40,960 IOPS. Rotational or unknown: lower, sized from RAM                     |

The Gateway's reserve is one eighth of memory, or 1.5 times the Gateway's own memory
use if that is larger. Files that commands leave in a tmpfs such as `/tmp` or `/dev/shm`
count toward `memory.high` until they are deleted. If commands slow down in every
session without a `memory-limit` result, delete large leftover files there.

Disk IO is not capped when the state directory is on ZFS, tmpfs, overlayfs, or NFS,
which includes default Proxmox LXC containers. The Gateway then logs an
`IO ceiling skipped` warning.

To enable isolation on an older managed unit, run `openclaw doctor --fix` or
`openclaw gateway install --force`. For a custom unit, add the two `Delegate`
lines above. On Bun, isolating terminal (PTY) commands also requires `node` on
`PATH`.

Doctor and Gateway status name any missing controllers. Stock Ubuntu delegates
only `pids memory cpu`, so add a system-level drop-in:

```ini
# /etc/systemd/system/user@<uid>.service.d/override.conf
[Service]
Delegate=pids memory cpu io
```

Run `sudo systemctl daemon-reload`, then `systemctl --user daemon-reexec`, and
restart the Gateway; on Debian 13, reboot instead. If a controller is still
missing, reboot or check enclosing slices for settings such as
`DisableControllers=io`.

### Child-first OOM policy

When memory runs out, Linux kills OpenClaw's child processes first, so the Gateway
survives. This covers commands, terminals, MCP stdio servers, local model and
embedding services, and browsers that OpenClaw starts. Sandbox backends keep their own
policy.

To check a child, run `cat /proc/<child-pid>/oom_score_adj`; it should be `1000`. This
needs `/bin/sh` and a writable `/proc`. To turn it off for diagnosis, set
`OPENCLAW_CHILD_OOM_SCORE_ADJ` to `0`, `false`, `no`, or `off` in the child's
environment. The Gateway is then more likely to be killed.

With `OOMPolicy=continue`, only the killed child's session reports an error. If
children are killed repeatedly, raise the memory limit, reduce concurrency, or
add resource controls (systemd `MemoryMax=`, container memory limits).

## Related

- [Install overview](/install)
- [Linux server](/vps)
- [ChromeOS (Crostini)](/platforms/chromeos)
- [Raspberry Pi](/install/raspberry-pi)
- [Gateway runbook](/gateway)
- [Gateway configuration](/gateway/configuration)
