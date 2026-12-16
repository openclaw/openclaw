---
summary: "Linux support + companion app status"
read_when:
  - Looking for Linux companion app status
  - Enabling camera, location, or notifications on a Linux node host
  - Planning platform coverage or contributions
  - Debugging Linux OOM kills or exit 137 on a VPS or container
title: "Linux app"
---

The Gateway is fully supported on Linux. Node is the primary, default, and
recommended runtime; Bun 1.4.4+ builds with WAL-reset-safe `node:sqlite` can run
OpenClaw as an explicit opt-in. Use `pnpm` rather than Bun for dependency
installation.

## Desktop companion

The OpenClaw Linux companion is a Tauri desktop app for local and remote
Gateways. On Windows, the native [Windows Hub](/platforms/windows#recommended-windows-hub)
is recommended; stable Windows downloads for this cross-platform
[Tauri app](/platforms/windows#backup-tauri-desktop-app) are paused. On Linux, it:

- automatically sets up a local Gateway for fresh installs, with manual local,
  discovered remote, direct URL, and SSH choices available if setup fails
- installs the OpenClaw CLI and runs fresh local installations on the bundled
  OpenClaw Bun fork, without requiring a global CLI install; release builds
  install their matching stable version, while development builds use
  Development for automatic setup
- exposes a qualified app-managed local CLI in new terminals before baseline or
  Gateway service setup, preserving existing terminal selections and profiles;
  a terminal PATH error leaves the CLI installed and reports the incomplete step
- attaches to a healthy Gateway before attempting service changes
- delegates install, start, stop, and restart operations to the CLI-managed systemd user service
- discovers nearby Bonjour Gateways and opens each Control UI in a route-scoped window, so several
  Gateway dashboards can stay connected and be used simultaneously
- opens the Gateway-served Control UI with its resolved authentication URL
- opens custodian onboarding after automatic local setup to prepare AI access
  and explain the selection; manual setup retains the explicit Models picker
- continues into guided onboarding after connecting a new model; onboarding can
  import detected Claude Code, Codex, or Hermes memories into the agent workspace
  (the same import stays available later under Settings → Import Memory)
- remains available from the system tray when its window is closed

The window controls share the dashboard's top row. Drag empty header space or a
session title to move the window, and double-click to maximize or restore it.
The thin strip below the top resize edge also moves the window. Minimize,
maximize/restore, and close sit at the top right; the window edges remain
resizable. Closing the main window leaves OpenClaw available in the system tray.
When connecting to an older Gateway whose dashboard does not support this layout,
the companion keeps the system title bar. Update the Gateway to enable the unified
window controls.

The local startup, setup, recovery, Gateway manager, and Quick Chat screens share
light and dark styling and follow system appearance changes while open. Connection
drafts, credential visibility, and Quick Chat replies stay intact. The connected
dashboard retains its own web UI appearance setting.

Remote setup and Connection Settings use one **Authentication** choice for token
or password. **Show credential** reveals the entered value; switching types clears
the draft and masks the new field. Press Enter or **Connect to Gateway** to connect.
In Connection Settings, blank credentials reuse the saved credentials for the same
endpoint.

### Chrome extension setup

The app prepares the local Chrome native helper at startup and after CLI
installation. Release builds reuse a matching CLI or install a version-matched
browser runtime under their own app-data directory. This download does not
create, check, refresh, or restart a Gateway service, replace its runtime, or
change the selected remote connection. It requires an internet connection.

Choose **Set Up Chrome Extension…** in the tray to retry setup and open the
official Chrome Web Store listing after native registration succeeds. Google
Chrome on Linux still requires **Add to Chrome** in the Store; the app does not
use enterprise force-install policies or reopen the Store at every startup.
Once enabled, supported host-local setups pair automatically without a copied
credential. A remote-only desktop connection still needs a browser node on this
computer to expose its tabs to the remote Gateway.

Development builds use an existing local CLI rather than downloading an
unrelated stable runtime. The Windows Tauri build does not provide this
runtime installer. See [Chrome extension](/tools/chrome-extension) for approval,
disconnection, and manual recovery.

### Desktop compatibility

The Tauri companion defaults to JIT: the pinned OpenClaw Bun fork plus its
matching OpenClaw package. Runtime admission, SQLite safety checks, and the
fork's disabled implicit package auto-install remain enabled. Windows Tauri
releases use the signed Windows fork from the shared pin for local setup; an
unsigned dry-run is not shippable. See
[Bun compatibility](/install/bun-compatibility).

To build an experimental AOT companion, set `OPENCLAW_DESKTOP_RUNTIME=aot` and
`OPENCLAW_DESKTOP_AOT_ARTIFACT` to a prebuilt
[standalone artifact](/install/standalone#desktop-app-artifacts). Keep its
executable, `manifest.json`, and runtime sidecar together. The Tauri build stages
that artifact without building the experimental compiler. The embedded manifest
selects the launch command, CLI, and Gateway runtime; the tray shows its flavor.
Set `OPENCLAW_DESKTOP_RUNTIME=jit` to switch the next build back. Release defaults
remain JIT.

The manual **Linux App** workflow accepts the same choice through
`desktop_runtime`. For AOT, also supply `aot_run_id` and `aot_artifact_name` from a
successful push or manually dispatched workflow in the same repository. The
artifact must target Linux x64 and contain the standalone files at its root.
Ordinary PR tests keep their JIT fixtures. AOT runtime qualification and native
plugin checks must cover the exact artifact you supply.

AOT supports glibc Linux x64/arm64 and Apple silicon macOS Tauri builds. It uses
the experimental OpenClaw Bun/WebKit forks. macOS Tauri builds require macOS 26.2
or later; AOT must be signed with hardened runtime and without `allow-jit`.
The native macOS app has a separate runtime owner and continues to default to
JIT.

Published AMD64 AppImages are built on Ubuntu 22.04 and require glibc 2.35 or
newer plus a `libstdc++` that provides `GLIBCXX_3.4.30`. Ubuntu 22.04 and
Debian 12 meet that ABI floor. RHEL 9 and Rocky Linux 9 ship glibc 2.34, so
they cannot run the published AppImage. Extracting the AppImage does not bypass
this requirement.

`.deb` installs stay owned by the system package manager; installing the download
does not add an APT repository. AppImages use the signed in-app updater.
After replacing an existing app with a different runtime build, choose
**Use bundled runtime…** in the tray or in **Gateways → Manage Gateways…** to
activate it for the local Gateway. GNOME shows the tray only with an
AppIndicator extension.
Updating the app alone does not replace an existing Gateway service. A successful
activation retains the previous runtime for recovery and keeps any runtime
still used by a running process.

Global shortcuts are available on X11. On Wayland, use the tray's **Quick Chat**
entry when your desktop provides a tray host; global shortcuts are unavailable.
Tray access is a shortcut fallback, not a native Wayland compatibility guarantee.

The Linux companion asks before allowing microphone capture in a Gateway
dashboard. Choose **Allow** in the native **Microphone access** dialog to use
voice input, or **Deny** to keep capture blocked.
The dialog identifies the requesting Gateway origin. Pending requests are
cancelled when the dashboard navigates or closes. Camera and screen capture
are not granted by this microphone prompt; embedded reading tabs and widgets
do not receive it. Browser secure-context requirements still apply: use HTTPS
or a loopback Gateway address.

[Talk mode](/nodes/talk) over the WebRTC transport requires WebRTC support in the
system WebKitGTK runtime. Gateway relay and provider WebSocket use Web Audio
for microphone input and require a compatible provider. To use the WebRTC
transport on a runtime without `RTCPeerConnection`, open the Gateway dashboard
in a WebRTC-capable browser.

The desktop connects as a Gateway operator and uses the local CLI to share this
computer's desktop with its Primary Gateway. Its app-owned node exposes desktop
streaming only. Other device commands belong to the [CLI node host](/cli/node) and its
[Linux Node plugin](/platforms/linux#node-capabilities).

The [native macOS app](/platforms/macos) and [Windows Hub](/platforms/windows)
are separate applications. Windows Hub is the recommended Windows app; stable
Windows Tauri downloads are paused. The macOS Tauri build remains an opt-in test bundle.
See the platform pages for requirements and capabilities.

### Gateway selection

Open **Gateways → Manage Gateways…** from the native app or tray menu to save a
direct URL or SSH connection. Choose **Add Gateway** or **Edit** to open the
connection form; **Back to Gateways** returns to the saved list and discards
unsaved changes. Under **Authentication**, choose token or password and enter a
credential only if needed. Saved credentials stay hidden; leave the field blank
to keep them for the same connection. Switching authentication types clears the
credential you have entered. SSH certificate pins are under **Advanced connection
settings**.

The dashboard's profile menu switches only its current window; Control-click
opens an additional window. Choosing a Gateway from the native menu focuses its
existing window without reloading it, while **Open … in New Window** creates an
independent one.

The Primary Gateway continues to own Quick Chat and the desktop connection.
Changing it requires the separate **Set as Primary** confirmation on a saved
token-authenticated connection. Other Gateway windows retain their own targets.
The companion remembers successful explicit selections, returns to Primary when
that saved connection is removed, and keeps credentials in the operating
system's credential store. Each saved Gateway keeps its own dashboard storage, so
an approved device pairing survives restarts. Removing the Gateway retires that
storage: saving it again pairs a new dashboard session, and the old storage is
deleted at the next launch. Linux requires an unlocked Secret Service, such as
GNOME Keyring or KWallet's Secret Service support.

An unavailable credential store shows a dismissible notice without blocking the
dashboard. Saved connections remain intact; use **Manage Gateways… → Try again**
after resolving the reported credential-store problem.

When a saved Gateway fails to load, the same window returns to its local
connection editor. Correcting the endpoint updates the remembered selection only
after the new dashboard loads successfully.

The macOS Tauri build is named **OpenClaw-Tauri** and keeps its saved connections
separate from the native **OpenClaw** app.

<a id="adopt-the-bundled-runtime" />

### Use the bundled runtime

On Linux, Windows, and macOS Tauri builds, fresh local setup installs the Gateway on the selected bundled runtime
through the standard CLI. The install guard requires the service to still
be absent. A service that appears during setup blocks that installation. The app's
runtime marker is informational and never authorizes automatic service changes.

For any existing Gateway that uses another runtime, choose **Use bundled
runtime…** in the tray menu or in **Manage Gateways**. This includes Node, an older bundled Bun after an
app update, and an operator-selected runtime. The confirmation shows the current
runtime. The CLI install checks that the service definition and runtime pin still
match what you confirmed before switching to the app's bundled runtime. If either
changed, the action refuses. A paused or stopped Gateway stays stopped; choose
**Start Gateway** before switching runtimes.

The app checks Gateway health after installation. On failure it shows the error
and a CLI command to return to the previous runtime. It does not automatically
restore a runtime. To return to Node, install a
[supported Node version](/install/node-compatibility) if needed, then run:

```sh
openclaw gateway install --force --runtime node
```

To return to a particular previous executable, use
`openclaw gateway install --force --runtime-path /absolute/path/to/node-or-bun`.
The CLI owns service installation. Successful activation also refreshes the
app-managed CLI launcher; independently installed CLI launchers remain under
their original owner.

Startup and app updates never change an existing Gateway service or runtime pin.
After an app update, the current service keeps its existing runtime until you
choose **Use bundled runtime…** again. Immutable app runtime directories are
retained, so updates never remove a runtime referenced by a service. Windows
Tauri uses this action to activate its updated JIT runtime too; Windows AOT is
unsupported. The macOS Tauri app remains separate from the
[native macOS app](/platforms/mac/bundled-gateway).

### Desktop sharing

Open **Settings → This computer → Capabilities → Desktop sharing** to change the
setting. The macOS Tauri build labels this section **This Mac**. Sharing starts
enabled; an existing `desktop.host.enabled: false` stays off until you explicitly
enable it in the app. Your choice persists across app restarts and is independent
of **Keep computer awake**.

Sharing requires a local OpenClaw CLI, including when your Gateway is remote,
and an authenticated local VNC server. On macOS, enable **Screen Sharing** in
System Settings. Approve the computer's desktop capability on the Primary Gateway
when requested, then open its desktop from **Systems**. See
[paired node desktops](/gateway/config-browser-ui-desktop#paired-node-desktops)
for authentication, pairing, and upgrade behavior.

The status row shows whether the app's desktop process is running or needs
attention. Pairing approval and the local VNC server must also be ready before
the desktop can open. Missing CLI or invalid configuration errors appear here.
Turning sharing off, changing Primary Gateway, or quitting the app stops the old
desktop connection. Closing the window to the tray keeps sharing active.

### First-run setup

With no saved OpenClaw configuration or Gateway profiles, the app starts local
setup automatically and opens custodian onboarding in the Control UI. The
custodian prepares available AI access and explains the selection and alternatives.
**Use a different Gateway** opens Manage Gateways, **Review permissions** opens
this computer's permissions, and **Open AI setup** opens Models.
When you finish setup and open chat with a new single agent, **Welcome to
OpenClaw** opens with a greeting from Molty. The agent has the lobster avatar
unless you supplied your own name during setup.

The card labels the local Gateway **This computer** and saved remote Gateways
by name; its native actions retain the selected Gateway's base path.

Automatic setup uses the same bundled runtime, installer, and CLI-managed service
as manual local setup. It never automatically joins a discovered Gateway. Existing
configurations and remote setups keep their current behavior. An unreadable saved
profile store or any automatic setup failure returns to the manual choices with
the error visible.

In manual setup, choose where your assistant should live:

- **On this computer** installs any missing local prerequisites and starts the
  Gateway as a systemd user service.
- **On another computer** connects to an existing Gateway. Select a discovered
  Gateway, enter its address under **Gateway URL**, or choose **SSH tunnel**
  and enter an SSH target such as `user@gateway-host`. The Gateway port defaults
  to `18789`.

If the remote Gateway requires authentication, expand **Gateway authentication**
and enter its token or password. Use one credential type, matching the remote
Gateway's configuration. Remote setup does not install or start a local Gateway
service; the remote host owns its model, provider credentials, and agent state.

Use HTTPS or `wss://` for public direct connections. Plain HTTP or `ws://`
should be limited to loopback, trusted private networks, and Tailnet hosts.
When the saved configuration includes `gateway.remote.tlsFingerprint`, select
**SSH tunnel** instead of a direct connection. The embedded browser cannot
enforce a certificate pin, so the app rejects direct connections before loading
the remote dashboard or exposing its credentials. Saved remote token and
password values can use environment- or file-backed SecretRefs; exec and
shared-store references must be resolved on their owning Gateway host.
SSH uses your existing OpenSSH authentication and host-key verification. See
[Remote access](/gateway/remote) for secure Gateway configuration.

After a manual connection succeeds, Models discovers AI access available to the
selected Gateway and shows it as a choice. Discovery does not import or copy an
account. On a fresh visit, the companion does not select, test, install, or save
a provider until you choose its action. Provider sign-in or API-key entry is
offered when needed, and a successful model response is required before opening
the agent. An already configured Gateway opens its normal dashboard after
verification; newly configured access continues into guided onboarding.

If the Gateway confirms that a live model test failed before saving the model
and credentials, close the error and retry or choose another connection.
An uncertain error keeps replacement setup blocked because settings may already
have been saved. Confirmed cancellation and requests rejected before setup
started can be retried immediately.

Models can resume an activation across a Gateway restart or app reopen
while its temporary recovery record is valid. Recovery stays bound to the same
Gateway, agent, and authentication. When the known activation target still
matches the selected model, OpenClaw verifies that exact model before continuing
guided onboarding rather than activating the provider again. For an unresolved
result, use **Verify & use selected model** to explicitly verify and adopt a
displayed model, or wait for the setup attempt's bounded window to end before
choosing **Check again**.
Recovery is not guaranteed after that record expires, browser storage becomes
unavailable or is cleared, or the Gateway, agent, or authentication changes.

Ollama automatic discovery uses eligible models already loaded in memory, not
all models installed on disk. To use an idle installed model, choose **Choose
connection** on its Ollama card, then **Local only**. See [Ollama](/providers/ollama).

For OpenAI, choose **ChatGPT Login** to use a ChatGPT or Codex subscription, or
**OpenAI API Key** for API billing. Browser sign-in completes on the Gateway
host. If that host is remote or its localhost callback cannot be reached,
choose **ChatGPT Device Pairing** from the additional sign-in options instead;
device pairing works without a localhost callback. See
[OpenAI](/providers/openai) and [OAuth](/concepts/oauth).

When the desktop app starts with a supported provider API key in its environment,
the Gateway service keeps that dedicated inference credential in an owner-only
environment file. Provider admin keys, GitHub tokens, and unrelated environment
variables are not copied into the service.

### Host sleep

Choose **Keep computer awake** in the native tray menu to prevent idle sleep
while the desktop companion is running, including when its windows are closed.
The setting is off by default and remembers your choice across app restarts.
Turning it off or quitting OpenClaw releases the keep-awake request. It does not
change your permanent power settings or unlock the computer. If the operating
system cannot honor a saved request, the menu marks the checked preference
**inactive** and reports the error. You can still uncheck it to turn the saved
preference off.

Linux uses GNOME’s session manager or an xdg-desktop-portal backend that supports
idle inhibition. Depending on the desktop, this can also prevent display dimming and automatic
locking; manual locking remains available. The optional macOS and Windows Tauri
builds prevent system idle sleep without requesting that the display stay on.

On systems with systemd-logind, the companion prepares a suspension lease for
its local Gateway before the host sleeps. After wake, it reconnects and resumes
the Gateway; remote Gateway routes are left untouched. If logind or the system
bus is unavailable, the sleep hook disables itself and the app continues
normally.

Stable releases built from `main` or their matching `release/YYYY.M.PATCH` branch
ship `.deb` and AppImage bundles as assets on the
[GitHub release](https://github.com/openclaw/openclaw/releases) for the tag,
named `OpenClaw-<version>-amd64.deb` and `OpenClaw-<version>-amd64.AppImage`,
with a `SHA256SUMS.linux-app.txt` checksum file next to them. Download the
`.deb` and install it with `sudo apt install ./OpenClaw-<version>-amd64.deb`,
or mark the AppImage executable and run it directly. The AppImage runtime
needs FUSE 2 (`sudo apt install libfuse2`, or `libfuse2t64` on Ubuntu 24.04+);
without it, run the AppImage with `APPIMAGE_EXTRACT_AND_RUN=1`.

Regular stable publication requests Linux bundles automatically after the
Gateway release becomes visible. Linux build, signing, and publication finish
independently. While those bundles are pending, the app updater continues to
offer the previous published Linux version through its original signed download.

Download only a release that contains the named Linux bundles and checksum
file; a new Gateway release alone does not prove a new Linux app is available.
The shipped updater still uses `releases/latest/download/latest.json`.
Independent `linux-stable` publication tooling is not a client endpoint or
download-link migration. That activation requires separate release approval and
signed installed-client proof; see [Linux companion publication](https://github.com/openclaw/openclaw/blob/main/.agents/skills/release-openclaw-maintainer/references/platform-publication.md#linux).

### Media codecs

The companion uses GStreamer plugins for audio and video playback.
WebM/VP9, Opus, Vorbis, and WAV normally work through `plugins-good`.
H.264/MP4, AAC, and MP3 require the `libav` and/or `plugins-bad` packages.
The `.deb` uses the host's plugins and declares all three packages as
dependencies. The AppImage bundles the GStreamer media framework and the
plugins required for those formats. For a source build or when rebuilding
either Linux bundle, install the packages and inspection tool explicitly:

```bash
sudo apt update && sudo apt install gstreamer1.0-libav gstreamer1.0-plugins-good \
  gstreamer1.0-plugins-bad gstreamer1.0-tools patchelf xdg-utils unzip
```

The packaging script stages only that media capability set before Tauri invokes
linuxdeploy. This prevents optional host plugins from adding unrelated system
libraries to the AppImage dependency closure.

The packaging flow provisions Tauri's five AppImage tools into a clean,
digest-pinned cache. After Tauri builds the AppImage, the finalizer re-verifies
that cache, removes bundled Wayland client libraries from the retained AppDir,
and rebuilds the artifact. WebKitGTK and Mesa then use one compatible host
stack.

You can also build the same bundles from a source checkout:

```bash
plugins=$(mktemp -d)
cache=$(mktemp -d)
trap 'rm -rf "$plugins" "$cache"' EXIT
export XDG_CACHE_HOME="$cache"
apps/linux/scripts/stage-appimage-gstreamer.sh "$plugins"
apps/linux/scripts/tauri-appimage-tools.sh prepare
apps/linux/scripts/tauri-appimage-tools.sh verify pre-build
export LDAI_RUNTIME_FILE="$(apps/linux/scripts/tauri-appimage-tools.sh runtime-path)"
(
  cd apps/linux/src-tauri
  GSTREAMER_PLUGINS_DIR="$plugins" \
    pnpm dlx @tauri-apps/cli@2.11.4 build --bundles deb,appimage \
      --config '{"bundle":{"createUpdaterArtifacts":false,"useLocalToolsDir":false}}'
)
apps/linux/scripts/finalize-appimage.sh \
  apps/linux/src-tauri/target/release/bundle/appimage
```

The `Linux App` workflow checks affected pull requests with Rust tests, native
builds, and the native inline-browser smoke; it does not build bundles for pull
requests. Manual runs build and upload the `.deb` and AppImage as the
`openclaw-linux-companion` workflow artifact; they do not publish a release.
See `apps/linux/README.md` in the repository for Linux build dependencies and
development commands.

### Raspberry Pi and low-memory desktops

For headless Gateway hosts, see the [Raspberry Pi swap setup](/install/raspberry-pi#setup)
and [managed service heap sizing](/platforms/linux#gateway-service-systemd).
The settings below apply to the desktop companion's WebKitGTK WebView.

If a source-built ARM64 companion shows a blank or frozen window on a Pi with
Mesa, quit the companion fully and try launching the installed binary with:

```bash
WEBKIT_DISABLE_DMABUF_RENDERER=1 WEBKIT_DISABLE_COMPOSITING_MODE=1 openclaw-desktop
```

These disable the DMA-BUF renderer and accelerated compositing. They were
[reported to help on Pi 5 with Debian 13 and WebKitGTK 2.52](https://github.com/openclaw/openclaw/issues/138279#issuecomment-5547961043);
results depend on the graphics stack. This does not imply official ARM64 release availability.

For memory pressure in the WebView, try a separate launch with
`JSC_useJIT=false openclaw-desktop`. Disabling JavaScriptCore's JIT may reduce
memory use at the cost of JavaScript performance. The linked Pi measurements
are single-host observations, not a guaranteed memory budget.

Keep these variables in the companion launcher rather than a shell profile or
Gateway service. For an AppImage, replace `openclaw-desktop` with its path.
Remove the variables to return to the default rendering and JIT behavior.

### Quick Chat

`Ctrl+Shift+O` opens a new session only in the focused dashboard. The companion
does not reserve this chord globally, so other foreground apps keep their own
shortcut behavior.

Open Quick Chat with `Ctrl+Shift+Space` or the **Quick Chat** tray item. The agent
chip shows the configured avatar, emoji, or monogram; select it to switch agents.
If the Gateway requires an explicit choice, pressing Return opens the picker and
keeps your draft. Choose an agent, then press Return to send. If the selected
agent changes before Quick Chat sends, it keeps your draft instead of sending
to a different agent. Check the updated chip, then press Return to send.
Messages use the selected agent's main session and honor global session scope.
The native Rust client owns a persistent Ed25519 device identity. It uses the
CLI handoff's shared token or password only to bootstrap pairing, then stores and
prefers the Gateway-issued device token on later connections. The identity and
device token live in the app config directory in a mode `0600` file; Quick
Chat's WebView receives neither credentials nor the WebSocket.

When the native connection is unavailable, Quick Chat shows **Gateway
unreachable — retrying** and disables send until reconnection. A remote device
that has reached the pairing phase shows **Approve this device in the dashboard
(Nodes)** instead, with a short device ID when the Gateway provides one. A
Gateway that requires a missing shared credential shows **Gateway requires a
credential — open the dashboard on the gateway host**; no pairing request is
waiting for approval in that state. Server-provided remediation guidance
replaces these fallback notices when it is more specific.
For TLS Gateways, the CLI hands the app the Gateway certificate's SHA-256
fingerprint; the native client pins that certificate and reports **Gateway TLS
trust failed — check the certificate fingerprint** separately from downtime.
Gateways whose shared secret is configured through a SecretRef omit it from the
CLI handoff. Existing paired installs keep working through their stored device
token, but a fresh install cannot create a pending pairing request under shared-secret
authentication without that bootstrap credential.
Setup-code and `bootstrapToken` redemption need dedicated product UI and remain
a follow-up; Quick Chat does not attempt either flow.

On X11, use the gear in Quick Chat to record or reset a custom shortcut. The
**Quick Chat shortcut** tray toggle enables or disables it without disabling the
plain **Quick Chat** tray item. Global shortcuts are not available on Wayland, so
the shortcut settings are hidden and the tray item remains the entry point.
After an accepted send, Quick Chat stays open and streams the selected agent's
plain-text reply above one bottom composer, with your submitted message alongside
the reply. Collapse the reply to keep a compact composer; expanding it restores
the live text and any widget contents. You can prepare the next draft while a
reply streams, then send it when the turn finishes. Return sends, Shift-Return
adds a newline, and `Ctrl+Enter` sends and opens the dashboard. **Open dashboard**
is also available beside the composer controls. Press `Esc` to dismiss the bar
and its reply.

If the connection drops before Quick Chat confirms your send, it keeps your
draft. If the queued message was canceled in another window, press Send after
reconnecting to send it again without editing it. Reconnecting alone does not resend it.
If the message had already started and was then stopped, pressing Send recovers
the stopped reply and clears the draft without starting another turn.
After a confirmed failure, press **Send** again to retry without editing the draft.

To stop a streaming reply, type `/stop` and press Return. Quick Chat clears the
composer once the Gateway acknowledges the command, including when there was
nothing to stop. It does not start a new reply. If the acknowledgment is lost
while stopping a reply started in Quick Chat, retrying the unchanged `/stop`
targets only that reply, not a newer turn. This also applies if the reply already
shows **Interrupted** when you first type `/stop` after reconnecting.
In a fresh Quick Chat window with no known reply, an unchanged stop retry reuses
the original receipt while the same Gateway retains it, rather than stopping a
newer dashboard reply. This recovery does not survive a Gateway restart or
receipt-cache expiry.
If Quick Chat says the conversation changed, open the original conversation in
OpenClaw to stop its reply.

If the connection drops mid-reply, Quick Chat shows **Interrupted** and keeps the
partial text. When Quick Chat reconnects to the same Gateway, it checks the completed
run result and the saved conversation for the complete reply. Side answers are
recovered while the Gateway still retains their result, without saving the side
exchange in conversation history. A recovered or newly delivered answer replaces
the partial text without resending your message or changing your next draft. If
Quick Chat cannot confirm the complete reply, the interruption notice stays visible.
If the reply is still streaming, a complete snapshot clears the interruption and
resumes the live reply. Your next draft stays editable and can be sent when that
reply finishes.
If the Gateway confirms that the turn finished silently, Quick Chat clears the
warning without adding a reply.
If the Gateway confirms that the reply was stopped, Quick Chat shows **Stopped**
instead of the connection warning. If another window stopped the reply while
you were offline, the saved partial replaces the text you last saw. If the Gateway
reports that the reply failed, Quick Chat shows the error and keeps your next draft.

## CLI and SSH alternative

The CLI remains the simplest option for a headless server or VPS. Use a manual
SSH tunnel when connecting without the Linux desktop companion:

1. Install [Node 24.16.0+ on 24.x or Node 26.1.0+](/install/node) with a
   WAL-reset-safe linked SQLite library. Node 26 is recommended. For security,
   Node 24.22.1+ on 24.x or Node 26.12.1+ is strongly recommended.
2. On npm 12 or npm 11.16+, run `npm i -g openclaw@latest --allow-scripts=openclaw`. On npm 11.15 and earlier, omit `--allow-scripts=openclaw`.
3. `openclaw onboard --install-daemon`
4. From your laptop: `ssh -N -L 18789:127.0.0.1:18789 <user>@<host>`
5. Open `http://127.0.0.1:18789/` and authenticate with the configured shared
   secret (token by default; password if `gateway.auth.mode` is `"password"`).

Full server guide: [Linux Server](/vps). Step-by-step VPS example:
[exe.dev](/install/exe-dev).

## Node capabilities

The bundled Linux Node plugin gives the CLI `openclaw node` service device capabilities without requiring the desktop app. Commands are advertised to the Gateway only when their capability is enabled and the required local tool exists.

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

Restart the node service after changing these settings. Availability is determined once per process and the node advertisement is rebuilt on restart.

The Gateway approves the node's command and capability surface separately from device pairing. On first start, or after enabling more capabilities, approve the pending surface:

```bash
openclaw nodes pending
openclaw nodes approve <requestId>
```

A node can be connected and device-paired while its effective `caps` and `commands` remain empty until this approval completes.

Camera devices must be readable by the service user, commonly through the `video` group. Camera clips use the default PulseAudio or PipeWire source when `includeAudio` is true; microphone audio exists only as that clip track, not as a standalone command. Location requires the node-service user to be permitted by the host's GeoClue policy.

`camera.snap` and `camera.clip` also require explicit Gateway arming through `gateway.nodes.commands.allow`. See [Camera capture](/nodes/camera) and [Location command](/nodes/location-command) for payloads, limits, and errors.

## Retired Linux Canvas

The bundled Linux Canvas bridge and its desktop Canvas window have been removed.
For inline widgets in the Control UI, use [`show_widget`](/tools/show-widget).
The separate [macOS widget panel](/platforms/mac/canvas) requires a connected
Mac and is render-only. These widget surfaces do not restore the former Linux
Canvas bridge.

## Install

- [Getting Started](/start/getting-started)
- [Install & updates](/install/updating)
- Optional: [Bun package workflow](/install/bun), [Nix](/install/nix), [Docker](/install/docker)

## Gateway service (systemd)

On Linux hosts without a supported service manager, run the Gateway in the
foreground or through your own supervisor, such as rc.d. `openclaw gateway status
--deep` reports **no supported service manager detected** and identifies a
remaining service unit as stale. That recorded unit does not select the status
check's configuration or port. Updates continue with a service warning; restart
your manually launched Gateway after the update. An unavailable user session bus
on a systemd host remains a separate service-access diagnostic.

Install with one of:

```bash
openclaw onboard --install-daemon
openclaw gateway install
openclaw configure   # select "Gateway service" when prompted
```

Repair or migrate an existing install:

```bash
openclaw doctor
```

`openclaw gateway install` renders a systemd **user** unit by default. Full
service guidance, including the **system**-level unit variant for shared or
always-on hosts, lives in the [Gateway runbook](/gateway#supervision-and-service-lifecycle).

Gateway start, stop, restart, and status use the user manager's unit paths,
including supported legacy profile names. A different `XDG_CONFIG_HOME` or stale
unit file in the shell's directory does not hide the manager's installed service.
The current unit name takes precedence over legacy names within the manager's
paths. When those paths cannot be queried, local definitions remain available
for inspection. Uninstall still verifies an implicitly selected legacy service
before removing it. Refreshing a discovered current or legacy profile service
updates that same file and its adjacent backup, rather than creating a second
copy in the shell's config directory.

Managed units escape literal paths automatically. In a custom unit, do not add
shell quotes around `WorkingDirectory=` or `EnvironmentFile=` paths, even when
they contain spaces. Use a separate `EnvironmentFile=` directive for each absolute
path; systemd ignores relative paths. Write `%%` for a literal percent sign.
`EnvironmentFile=` also accepts glob patterns, so escape literal glob characters
with a backslash. Managed working-directory paths must not end in spaces or
tabs: systemd 255 loses that trailing whitespace when starting the process.
OpenClaw rejects those paths rather than risk using a different directory;
choose a path without trailing whitespace.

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

Hand-written units do not inherit the adaptive heap sizing that `openclaw gateway install` writes for managed Gateway services. Prefer the managed installer, or set an explicit heap limit in the custom supervisor after accounting for native-memory headroom.

`TimeoutStopSec=330` covers the Gateway's five-minute cooperative drain plus teardown reserve. To inspect the current managed unit body, run `systemctl --user cat openclaw-gateway.service` (or `systemctl --user cat openclaw-gateway-<profile>.service` for a named profile).

Host shutdown also stops the enclosing `user@<uid>.service`. Its timeout can cut
short the Gateway's own drain; Ubuntu 24.04 ships a five-second limit in
`/usr/lib/systemd/system/user@.service.d/timeout.conf`. Doctor and Gateway status
warn when the effective user-manager timeout is below 90 seconds. This warning
does not trigger a Gateway reinstall or change host policy.

Inspect it with `systemctl show user@$(id -u).service -p TimeoutStopUSec`. To allow
more time, create `/etc/systemd/system/user@<uid>.service.d/zz-openclaw-stop-timeout.conf`:

```ini
[Service]
TimeoutStopSec=90
```

Use `330` to preserve the full Gateway drain, accepting a potentially longer host
shutdown. The drop-in name sorts after Ubuntu's `timeout.conf`; run
`sudo systemctl daemon-reload` and inspect the effective value again.

Enable it:

```bash
systemctl --user enable --now openclaw-gateway[-<profile>].service
```

## Memory pressure and OOM kills

### Agent exec resource isolation

On systemd 254+ with cgroup v2, managed Gateway units use `Delegate=yes` and
`DelegateSubgroup=gateway`. systemd places the launcher and Gateway in the
`gateway` leaf before they spawn children. This leaves the service cgroup empty,
as required before enabling controllers for sibling cgroups.

Runtime detection reads the process's own `/proc/self/cgroup` membership and
checks the delegated subtree's writable controls and available controllers.
Exec helpers discover the same kernel-owned policy; no environment setting
enables isolation. Without writable delegation, OpenClaw leaves the cgroup
layout unchanged and reports the missing prerequisite once at startup.

OpenClaw places host agent-exec process trees in the sibling `agent-exec` cgroup.
Placement follows the launch caller's typed execution intent: agent tool commands
and their PTYs enter `agent-exec`; Gateway-internal commands stay in `gateway`.
This includes managed worktree preparation, base refresh and hydration, Git
status and diff RPCs, and sandbox synchronization helpers. Executable names,
arguments, and cleanup ownership do not select the cgroup. Descendants inherit
their command's placement.

On Node, the Gateway's existing spawn broker launches supported child commands
and PTY helpers without forking the Gateway's large address space. Workspace
inventory and Git pack transfers write output files in the broker, including
bounded output, and remain Gateway-internal work. Durable-process
observation and cron command watchers retain that broker across detached timers
and queues. This changes the launch process, not execution intent: durable
`systemctl` helpers remain Gateway work, while durable commands themselves remain
independent systemd user services.

The `agent-exec` CPU weight is `10`, compared with the Gateway leaf's default `100`;
these are relative shares during contention, not a fixed CPU cap. Memory uses the
[shared host-exec budget](/tools/exec#host-memory-protection). Existing delegated
I/O installations retain their hierarchy and use sampled memory enforcement.
Before ordinary exec starts, the Gateway applies the full shared RAM allowance
as the aggregate `memory.high` soft limit, replacing the former quarter-capacity
throttle. This also reclaims file cache; the sampler owns command cancellation.
Operator-supplied service resource limits remain in effect.

When host exec finishes, OpenClaw reclaims cache from its empty session cgroup
before removing the directory. Cleanup checks both `cgroup.events` and
`cgroup.procs`; active sessions are left alone. Reclaim runs asynchronously, one
session at a time, with a 250 ms retry budget and 50 ms pauses between requests.
An individual kernel reclaim write can exceed that retry budget. If
`memory.reclaim` is unavailable, OpenClaw logs a warning and removes the empty
directory; its remaining cache stays charged to the parent. The shared
`unscoped` fallback and aggregate resource policy remain in place.

If a command finishes while a sibling, descendant, or its anchor still occupies
the leaf, OpenClaw watches `cgroup.events` and retries when it becomes empty.
There is one watch per leaf, capped at 256; watches close on removal or Gateway
shutdown. A shallow sweep after startup admission settles and on the existing
15-minute idle maintenance cadence catches old leaves, missed notifications,
and watch overflow. Each pass considers at most 256 leaves and rotates through
larger inventories. Active Gateway work can defer an idle pass. No process is
killed or moved to make a leaf empty.

The `agent exec cgroup cleanup: source=...` log reports `reclaimed`, `removed`,
`skippedPopulated`, `errors`, and current `watching` counts. `reclaimed` counts
leaves with a successful reclaim request, not bytes reclaimed; `removed` confirms
directory removal. A helper or daemon that remains alive keeps its leaf populated
and is intentionally skipped.

An aggregate `io.max` ceiling covers agent-exec IO on each device backing the
Gateway state directory. Non-rotational devices receive **250 MiB/s in each
direction and 40,960 read/write operations per second**, independent of RAM or
device count. Classification uses the logical device's `queue/rotational` value,
including md/dm devices, rather than separately throttling their members.
Rotational devices, or devices without that attribute, retain the conservative
I/O sizing basis divided by `600 * deviceCount` bytes per second in each
direction, with that rate divided by `4096` operations per second. The I/O sizing
basis remains the smaller of one quarter of effective host RAM and half the RAM
remaining after Gateway RSS; it does not limit command memory. These are
policy ceilings, not measured disk bandwidth. The non-rotational ceiling balances
agent IO throughput against Gateway WAL commit latency on btrfs, rather than
device utilization; the IOPS ceiling remains fixed at the measured 40,960.
For example, a 4 GiB I/O sizing basis on one SSD gives 250 MiB/s per direction; on a rotational device it
gives about 6.8 MiB/s. Half of any finite ancestor IO limit further caps each
corresponding rate. Gateway IO remains outside the exec ceiling. The policy is
applied at Gateway startup.

Enable this policy for an older managed unit with an explicit
`openclaw doctor --fix` or `openclaw gateway install --force`. Normal updates
preserve the existing delegation policy, including units without delegation;
shutdown-policy refreshes do not opt the unit in. For a custom unit,
add the two directives above and reload/restart it through its service owner.
Doctor and Gateway status name the controllers missing from a running Gateway.
If the user manager itself lacks a required controller (`cpu`, `io`, or `memory`),
a Gateway service drop-in cannot supply it. First check that the host supports
the controller and that no enclosing slice disables it. On stock Ubuntu,
`/usr/lib/systemd/system/user@.service` delegates only `pids memory cpu`, so the
user manager needs a system-level drop-in:

```ini
# /etc/systemd/system/user@<uid>.service.d/override.conf
[Service]
Delegate=pids memory cpu io
```

Keep the packaged controller list and add the missing controllers. After editing
the drop-in, run `sudo systemctl daemon-reload` and recheck the user manager's
`cgroup.controllers`.
If the running user manager now lists the newly delegated controller, you can
try `systemctl --user daemon-reexec` and then restart the Gateway instead. This
worked on systemd 252, 255, and 259; on Debian 13 with systemd 257 the user
manager still lacked the controller after the reload. If host support and the
new policy are in place but the controller is still absent, schedule a reboot.

If you haven't changed delegation, or the Gateway still lacks the controller,
inspect the Gateway unit and its enclosing slices. For example,
`DisableControllers=io` on `app.slice` prevents the Gateway from receiving
`io` even if the user manager lists it. A restart won't change that policy.

Without isolation, disk-heavy agent commands can still compete with the
Gateway; shared sampled memory protection remains. If
systemd is older than 254, cgroup v2 controllers are unavailable, or delegation
is not writable, the Gateway continues without this isolation and logs the
reason. Upgrade the host or adjust its delegation policy to enable it.
On Bun, isolating PTY commands also requires Node for the terminal helper. If
Node is unavailable, native PTY commands continue in the Gateway cgroup with a
partial-isolation warning; add `node` to `PATH` to isolate them.

### Child-first OOM policy

On Linux, the kernel picks an OOM victim when a host, VM, or container cgroup
runs out of memory. The Gateway is a poor victim because it owns long-lived
sessions and channel connections, so OpenClaw biases transient child
processes to be killed first when possible.

For eligible Linux child spawns, OpenClaw wraps the command in a short
`/bin/sh` shim that attempts to raise the child's own `oom_score_adj` to
`1000`, then `exec`s the real command. This is unprivileged: a process may
always raise its own OOM score.

The small spawn broker and service-child anchor avoid this extra shell exec:
they temporarily raise their own score around the native spawn, then restore it.
The child inherits `1000` before it can execute or fork descendants. If the
helper cannot adjust its score, it uses the shim. Direct launches and PTYs
keep the shim so the Gateway's own score never needs to change.

Covered child process surfaces:

- Supervisor-managed command children
- PTY shell children
- MCP stdio server children
- Managed local model and embedding service children
- OpenClaw-launched browser/Chrome processes (via the plugin SDK process runtime)
- The directory watch helper, and SQLite read-only helpers that the Gateway
  spawns directly. These helpers recover on their own: lost watches fall back
  to scans, and a reader that is killed fails only the reads it is serving.

The spawn brokers keep the Gateway's own score. A killed native-resource broker
leaves plugin native resources unusable until the Gateway restarts, and repeated
kills of the command broker use up its restarts. In both cases, a clean Gateway
restart is the better outcome.

Sandbox backend transports keep their prepared environment and inherited OOM
score instead of receiving this wrapper. Workload resource policy belongs to
the sandbox backend; ordinary host commands and PTYs retain the child-first bias.

The wrapper is Linux-only and skipped when `/bin/sh` is unavailable, or when
the child env sets `OPENCLAW_CHILD_OOM_SCORE_ADJ` to `0`, `false`, `no`, or
`off`.
Use this opt-out only for controlled diagnosis: it removes child-first OOM
protection and makes the Gateway more likely to be selected as the victim under
real memory pressure.

Managed local model and embedding services fall back to direct spawn when their
effective environment defines `SHELLOPTS`, `BASHOPTS`, a `BASH_FUNC_*` key, or
a reserved `OC_INTERNAL_OOM_EXEC_{BASH_ENV,ENV,CDPATH,PS4}` carrier. Exact
environment fidelity and shell startup safety take precedence in these cases,
so OpenClaw does not attempt to change `oom_score_adj`; use the verification
below to check the child's effective value.

Verify a child process:

```bash
cat /proc/<child-pid>/oom_score_adj
```

When the write succeeds, the expected value for covered children is `1000`.
If `/proc` is unavailable or unwritable, the child still runs without the OOM
bias, and the shim discards the error from the failed write. The Gateway
process itself keeps its normal score (usually `0`).

The systemd unit's `OOMPolicy=continue` keeps the Gateway service alive when
a transient child is selected by the OOM killer instead of marking the whole
unit failed and restarting all channels; the failed child/session reports its
own error.

This does not replace normal memory tuning. If a VPS or container repeatedly
kills children, raise the memory limit, reduce concurrency, or add stronger
resource controls (systemd `MemoryMax=`, container memory limits).

## Related

- [Install overview](/install)
- [Linux server](/vps)
- [ChromeOS (Crostini)](/platforms/chromeos)
- [Raspberry Pi](/install/raspberry-pi)
- [Gateway runbook](/gateway)
- [Gateway configuration](/gateway/configuration)
