# OpenClaw for Linux and Windows

The desktop app is a Tauri v2 shell for Linux and Windows, supporting local and remote OpenClaw Gateways. It discovers nearby Gateways over Bonjour, installs the CLI when local setup needs it, delegates local Gateway service management to `openclaw gateway`, opens the selected Gateway's Control UI, and stays available in the system tray.

On Windows, the native [Windows Hub](https://docs.openclaw.ai/platforms/windows#recommended-windows-hub)
is the recommended desktop app. Stable Windows downloads for this cross-platform
Tauri app are paused; see [Windows](#windows) for source-build requirements.

On macOS, the Tauri build is named **OpenClaw-Tauri** so it can be installed alongside the native **OpenClaw** app. It retains its separate bundle identity when updated and requires macOS 26.2 or later.

Dashboard widgets and browser panels load inside the app. Browser tabs belong to their conversation and support back, forward, reload, stop, snapshots, element inspection, and saving the current page or asset. Opening the same address in a conversation reuses its tab; other conversations keep their own tabs. Popups opened by a browser tab stay in that conversation.

Reading tabs share a private browser session, isolated from the dashboard's native commands and authentication scripts. Closing every reading tab, switching Gateways, or quitting the app ends that private session. Reloading the dashboard retains its tabs. Sign-in links and **Open in browser** continue to use your system browser.

Startup, setup, connection recovery, Manage Gateways, and Quick Chat share the
web UI's typography and light/dark palettes. They follow system appearance changes
while open, preserving connection drafts, credential visibility, and Quick Chat
replies. The connected dashboard retains its own web UI appearance setting.

Quick Chat places the latest reply above a single bottom composer. Its disclosure
button collapses the reply while retaining streamed text, widget contents, and
the next draft. Return sends; Shift-Return adds a newline. The next draft remains
editable while a reply streams, and sending becomes available when that turn
finishes. `/btw` and `/side` answers appear in this same temporary reply area without
entering conversation history. **Open dashboard** opens the Primary Gateway's full interface.

During remote setup or in Connection Settings, choose token or password under
**Authentication**. **Show credential** reveals only what you entered; changing
authentication types clears that draft and masks the new field. Press Enter or
**Connect to Gateway** to connect. Leave credentials blank in Connection Settings
to reuse saved credentials for the same endpoint.

SSH targets accept a hostname or IPv4 address with an optional port, such as
`operator@host:2222`. For IPv6, use `operator@2001:db8::beef` without a port,
or brackets when including one: `operator@[2001:db8::beef]:2222`. Bracketed
IPv6 without a port uses the SSH configuration's default, just like a hostname.

The tray's **Stop Gateway** and **Restart Gateway** actions request graceful shutdown. Running work can delay completion; **Start Gateway** brings a stopped local Gateway back online.

After a connection drops, the companion keeps reconnecting while the service state is unknown. **Start Gateway** remains available only for a confirmed stopped service.

The companion uses a unified title bar that blends into the dashboard. Drag the
empty header space, a session title, or the thin strip below the top resize edge
to move the window. Double-click those areas to maximize or restore it; buttons
and editable content keep their normal behavior. The window edges still resize.
Linux and Windows builds place minimize, maximize/restore, and close at the top
right. macOS test builds retain native traffic lights at the top left. Closing
the main window keeps the companion in the tray; closing a separate discovered
Gateway window closes that window.
While a page loads, redirects outside the dashboard, or opens a modal dialog,
Linux and Windows keep the system title bar available until the companion's
controls can receive input again.
Dashboards opt into the unified title bar only when their UI supports its layout
and modal handling. Older Gateways keep the system title bar and their existing
dashboard controls; update the Gateway to enable the unified layout.

Published AMD64 AppImages are built on Ubuntu 22.04 and require glibc 2.35 or
newer plus a `libstdc++` that provides `GLIBCXX_3.4.30`. Ubuntu 22.04 and
Debian 12 meet that ABI floor. RHEL 9 and Rocky Linux 9 ship glibc 2.34, so
they cannot run the published AppImage. Extraction does not bypass this
requirement.

The AppImage keeps its bundled libraries for the companion and WebKit helpers. Host CLI tools and SSH ProxyCommand programs use the host libraries; non-AppImage launches preserve the user's library path.

See [Desktop compatibility](https://docs.openclaw.ai/platforms/linux#desktop-compatibility)
for package updates, desktop limitations, and native-app distinctions.

New Session uses `Cmd+N` on macOS and `Ctrl+N` on Linux and Windows
only while its dashboard is focused. Web browsers keep `Cmd+Shift+O` or
`Ctrl+Shift+O`. Quick Chat keeps the separate global
`Cmd+Shift+Space` or `Ctrl+Shift+Space` shortcut, including when another app is
in front.

New Quick Chat shortcut assignments cannot use either New Session chord. An
existing saved `Cmd+N` or `Ctrl+N` Quick Chat binding keeps its behavior after
upgrading; change it in Quick Chat's shortcut settings to use that chord for
New Session instead.

## Chrome setup bridge

The selected main dashboard can explicitly inspect, install, or verify Chrome
setup on the computer running the companion, including when the dashboard's
Gateway is remote. Loading the dashboard does not run setup. Chrome retains its
extension installation approval; the companion does not ask for a pairing key.

The dashboard adapter is
`window.webkit.messageHandlers.openclawDeviceSettings.postMessage({type: "chrome-extension-setup", action})`,
where `action` is `inspect`, `install`, or `verify`. Its Promise resolves directly
to the CLI setup JSON, including pending and blocked results, and
rejects on transport, invalid-action, or CLI execution errors. It shares the
existing native browser document token, origin/path, and generation checks;
reading tabs and other dashboard windows do not receive this bridge.

The adapter invokes only
`openclaw browser extension setup --action ACTION --json --wait-ms 1000`
through the companion's local CLI owner. Profile selection is left to the CLI so
a saved profile is not overridden. Callers cannot choose commands, paths,
profiles, or URLs. Platform bootstrap support comes from the CLI result rather
than the app platform: a Windows app build alone does not establish that native
host bootstrap is supported or verified.

## Native setup actions

Before the Control UI boots, the selected main dashboard receives
`window.__OPENCLAW_NATIVE_SETUP__`. Its `currentGateway` follows the native
Gateway selection, labeling the local Gateway **This computer** and remote
Gateways by their saved name. `openGateways` opens Manage Gateways;
`reviewPermissions` and `openAiSetup` open `settings/device/permissions` and
`settings/model-setup`, preserving the Gateway base path.

The capability uses the existing native device-settings transport and its
document token, origin/path, and generation checks. Reading tabs receive no
access. Failed actions show the dashboard's native notice.

## ClawHub review links

The Tauri companion accepts these identity-only links:

- `openclaw://plugins/install?name=<package>`
- `openclaw://skills/install?name=<skill>`
- `openclaw://templates/install?name=<package>`

Names are lowercase package identities (optionally `@owner/name`), at most 214
UTF-8 bytes. Skills preserve the canonical `@owner/slug` identity; supported
unscoped skill names also remain unscoped. Encode the name as one query value.
The links reject credentials, ports, fragments, extra query parameters, traversal
in names, and other actions. Invalid or unrelated links only focus the app;
`openclaw://dashboard` retains its existing dashboard behavior.
The existing Tauri plugin supplies parsed URLs, so these checks apply after URL
normalization; original path dot segments and empty userinfo are not available
to the handler. Package-name traversal is rejected after query decoding.

Review opens in the **main window's currently selected, ready Gateway**, retaining
its base path, trusted authentication fragment, and existing authentication
session. External-link fragments remain rejected. It reuses the Gateway window
navigation owner: plugins open `/plugins/ch_<base64url-name>`, skills open
`/skills?clawhub=<encoded-name>`, and Templates open
`/templates/packages/<encoded-name>`. Links cannot select a Gateway, supply
authentication, install a package, or enable anything. If the main dashboard is
not ready (including cold startup), connect first and open the link again; the
link itself does not start connection or setup work. Installation and consent
remain in the Gateway's review UI.

This is shared Tauri source support for Linux and the Windows backup app, not
verification of OS URL dispatch or a live Linux/Windows install flow. It does not
describe or verify the separate native Windows Hub.

## Omarchy

The optional Omarchy 4 bar plugin provides agents, sessions, and quick prompts.
With the matching desktop app running, it uses the app’s Primary Gateway and
keeps a single visible OpenClaw icon. See [Omarchy support](https://docs.openclaw.ai/platforms/omarchy)
for installation, app handoff, shortcuts, and troubleshooting.

## Windows

For the recommended native app, use [Windows Hub](https://docs.openclaw.ai/platforms/windows#recommended-windows-hub).
Windows Tauri publication is paused in `.github/workflows/linux-app-release.yml`: regular
releases do not currently ship the Windows x64 NSIS installer or publish the
`windows-stable` channel. Opt-in desktop-test bundles can still include a Windows
test installer. The setup notes below describe Windows builds, not an available
stable download. Installer Authenticode signing is opt-in through the
release workflow's Foundation Azure signing job; no credentials are needed for
non-publishing builds.

Local setup seeds the private Windows Bun runtime and delegates service
installation and health checks to `openclaw gateway`. Builds include the core CLI
and Codex staged from the same source commit. System Node.js and npm are not required.
Release jobs pass `RELEASE_TAG` and its verified `RELEASE_SHA`; staging rejects a
release identity that disagrees with the package version or source commit.
The managed launcher is `%USERPROFILE%\.openclaw\bin\openclaw.cmd`; app actions
execute Bun directly, without interpreting arguments in a command shell.
`OPENCLAW_DESKTOP_CLI` can select an existing development CLI.

Production runtime admission requires a matching Windows entry in the pinned
OpenClaw Bun release with `authenticodeSigned: true` and `testOnly: false`.
When a pin has no Windows entry, local setup reports an actionable missing-runtime
error while remote Gateways remain available. The pin must include the signed
Windows fork release before shipping local setup. Unsigned dry-run binaries
are never admitted by production builds.

Build on Windows with Rust's MSVC toolchain, Visual Studio C++ build tools, and
the repository's Node/pnpm development tools:

```powershell
pnpm install
cd apps/linux/src-tauri
pnpm dlx @tauri-apps/cli@2.11.4 build --bundles nsis --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

The Tauri hook stages the Windows runtime. When its signed pin is unavailable,
it stages an unavailable sentinel so the app can still build and connect remotely.
See [Windows setup and troubleshooting](https://docs.openclaw.ai/platforms/windows).

## Linux prerequisites

Debian and Ubuntu development packages:

```bash
sudo apt update
sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file unzip \
  libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev \
  patchelf xdg-utils
```

Install a current stable Rust toolchain with `rustup`.

## Media codecs

The companion uses GStreamer plugins for audio and video playback.
WebM/VP9, Opus, Vorbis, and WAV normally work through `plugins-good`.
H.264/MP4, AAC, and MP3 require the `libav` and/or `plugins-bad` packages.
The `.deb` uses the host's plugins and declares all three packages as
dependencies. The AppImage bundles the GStreamer media framework and the
plugins required for the formats above. For a source build or when rebuilding
either Linux bundle, install the packages and inspection tool explicitly:

```bash
sudo apt update && sudo apt install gstreamer1.0-libav gstreamer1.0-plugins-good \
  gstreamer1.0-plugins-bad gstreamer1.0-tools patchelf xdg-utils
```

The packaging script stages only that media capability set before Tauri invokes
linuxdeploy. This prevents optional host plugins from adding unrelated system
libraries to the AppImage dependency closure.

The packaging flow provisions Tauri's five AppImage tools into a clean,
digest-pinned cache. After Tauri builds the AppImage, the finalizer re-verifies
that cache, removes bundled Wayland client libraries from the retained AppDir,
and rebuilds the artifact. WebKitGTK and Mesa then use one compatible host
stack.

## Develop and build

On Linux, microphone requests from the active Gateway dashboard open a native
consent dialog. The default is **Deny**; **Allow** permits that audio request.
Camera and display capture are not granted by this prompt. Navigation or closing
the dashboard cancels a pending prompt. [Talk](https://docs.openclaw.ai/nodes/talk)
over the WebRTC transport requires a WebRTC-capable browser runtime. Gateway
relay and provider WebSocket use Web Audio for microphone input and require a
compatible provider. The regression below verifies microphone consent.

Run the native microphone regression with a display (synthetic capture devices
only; no real microphone is recorded):

```bash
cd apps/linux/src-tauri
cargo test --locked --bin openclaw-desktop microphone_linux::tests::webkit_microphone_consent -- --ignored --test-threads=1
```

The companion frontend is static HTML, CSS, and JavaScript. Install repository dependencies once
before building:

```bash
pnpm install
node apps/linux/scripts/stage-runtime.mjs
cd apps/linux/src-tauri
cargo run
cargo build
```

The app uses `OPENCLAW_DESKTOP_CLI` when set. Otherwise it checks `~/.openclaw/bin/openclaw`, then `openclaw` on `PATH`.

Desktop notifications use each platform's system notification service. macOS uses Apple's User Notifications framework; Windows uses native system toasts and Linux uses the desktop notification service through `notify-rust`. On macOS, test notifications from a signed `.app` bundle: a direct `cargo run` stays unbundled, so the app disables notifications instead of initializing Apple's framework with no bundle identity.

On macOS, a test launch with an isolated `HOME` or `CFFIXED_USER_HOME` can make
the user's default keychain unavailable to that process. The saved-Gateway notice
describes the app's launch environment; it does not mean the Mac has no login
keychain. Keep credential-free tests isolated and treat saved-Gateway storage as
unavailable in that fixture. Do not restore the user's keychain or redirect the
test to real credentials to silence the notice. For an installed app, quit and
reopen it from Finder to use the normal login environment. If the configured
keychain is still unavailable, check its configuration in Keychain Access before
attempting any repair.

For real managed-service smoke tests, use a disposable OS account with its
normal account home directory (`HOME`). Core deliberately denies native-service authority
when `HOME` or the profile's state directory is relocated. A temporary `HOME`
alone therefore cannot prove Gateway installation or runtime switching.

### Inline browser live regression on Linux

The existing first-run driver also exercises real native WebKit browser views
against a synthetic Gateway. In addition to the driver's AT-SPI, Xvfb, and D-Bus
packages, install `xdotool` for pointer input. With an unbundled development binary:

```bash
xvfb-run -a -s '-screen 0 1280x1024x24' dbus-run-session -- \
  /usr/bin/python3 apps/linux/tests/first_run.py \
  apps/linux/src-tauri/target/debug/openclaw-desktop --inline-browser
```

This scenario checks real pointer input to the dashboard and native child,
element inspection, PNG snapshots, navigation history, and dashboard reload
persistence. It then uses the app's dashboard deep link to replace the dashboard
in the same process and verifies that a new browser tab works, saves the fixture
bytes through the native chooser, and cancels a second save. The driver owns
an isolated temporary HOME, loopback fixture, and read-only fixture CLI; no real
Gateway or account is used. Add `--artifacts-dir DIRECTORY` to retain native
screenshots and JSON results
outside the repository. Screenshot capture also requires ImageMagick.

### Saved remote reconnect on Linux

Run this check as a non-root user with WebKit sandboxing enabled. It starts a
private desktop session and a loopback Gateway fixture. The native app starts
twice with the same saved configuration. Only the test credential changes.
Each launch has to finish native sign-in, display the current result and leave
the saved SecretRef intact.

Install the repository dependencies and the Linux build packages above. On
Ubuntu, add `libatspi2.0-dev`, `pkg-config`, `at-spi2-core`, `libatk-adaptor`,
`xvfb`, `xauth`, `dbus-x11`, `imagemagick` and `fonts-dejavu-core`. The
driver builds its AT-SPI probe in the temporary home. Keep the OpenClaw CLI
out of `/usr/bin` and `/bin`.

```bash
(cd apps/linux/src-tauri && cargo +stable build --locked --bin openclaw-desktop)
proof=$(mktemp -d)
xvfb-run -a -s '-screen 0 1280x1024x24' dbus-run-session -- \
  node apps/linux/tests/remote-connection-smoke.mjs \
  apps/linux/src-tauri/target/debug/openclaw-desktop \
  --artifacts-dir "$proof" --source file --credential token
```

Repeat with `--source env --credential password` for environment rotation.
Use `--label before` or `--label after` to distinguish builds in the same
directory. Both runs enforce the same checks. A rerun replaces the JSON report
for that label, source and credential even on interruption. Inspect only the
screenshots named in the current report. Invalid arguments or missing desktop
prerequisites exit with status 2, and a failed check exits with status 1.
The driver removes its temporary profile and uses
only synthetic credentials. For a quick protocol check, run
`node --test apps/linux/tests/test-remote-connection-smoke.mjs`.

### Inline browser live regression on Windows

Start an isolated candidate app with a loopback WebView2 debugging endpoint and
load its loopback Gateway dashboard. Once the dashboard is ready, run this from
the repository root using the repository's supported Node version:

```powershell
node apps/linux/scripts/test-inline-browser.mjs --endpoint http://127.0.0.1:9223
```

The script uses the real dashboard bridge and native child WebViews. It serves
synthetic pages on a separate loopback port and checks navigation, SPA history,
conversation ownership and deduplication, popups, shared browser cookies,
presentation scopes, snapshots, element inspection, dashboard reload persistence,
and cleanup. It does not launch the app, change Gateway settings, or contact
external sites. It closes only the tabs and scopes created by its run.

Use `--dashboard-url http://127.0.0.1:PORT/` to select the candidate dashboard when
multiple local dashboards are open. JSON results and PNG snapshots go to a unique
OS temporary directory; `--output DIRECTORY` selects another proof location.
Keep these generated proofs outside the repository.

Add `--hold` to retain the synthetic pages for native screenshots and save-dialog
checks. Create the printed `continue` file or press Ctrl+C to finish cleanup.
Native visibility and download dialogs still need this UI verification; the
automated scope checks verify the child viewport dimensions and retained tabs.
The script exits nonzero on assertion or cleanup failure. `--help` describes all
options without connecting to the app.

### Native title bar regression on Linux

The first-run driver can exercise window movement and controls through real X11
pointer input. Install `openbox`, `wmctrl`, `xdotool`, `x11-utils`, and
ImageMagick alongside the driver's Xvfb, D-Bus, and AT-SPI dependencies, then run:

```bash
xvfb-run -a -s '-screen 0 1440x1000x24' dbus-run-session -- \
  /usr/bin/python3 apps/linux/tests/first_run.py \
  apps/linux/src-tauri/target/debug/openclaw-desktop --window-chrome \
  --artifacts-dir /tmp/openclaw-window-chrome-proof
```

The driver creates an isolated HOME and desktop session. It checks drag geometry,
double-click maximize/restore, caption buttons, corner resizing, and closing to
the tray. Screenshots and observed window geometry remain in the artifact
directory. This X11 proof does not replace testing a Wayland compositor.

### Native Gateway switching regression on Linux

The same isolated driver covers saved connections, window reuse, restart
selection, and failed-connection recovery. Install `gnome-keyring` alongside the
native title bar test dependencies, then run:

```bash
xvfb-run -a -s '-screen 0 1440x1080x24' dbus-run-session -- \
  /usr/bin/python3 apps/linux/tests/first_run.py \
  apps/linux/src-tauri/target/debug/openclaw-desktop --gateway-switch \
  --artifacts-dir /tmp/openclaw-gateway-switch-proof
```

The driver owns its temporary HOME and Secret Service. It verifies that ordinary
window selection leaves the Primary configuration unchanged. The Linux App
workflow runs this scenario and retains its screenshots and results.

Use `--gateway-onboarding` in place of `--gateway-switch` to exercise automatic
local installation with a synthetic installer and the shared Control UI setup
card with synthetic provider results. Build that card fixture first:

```bash
node scripts/run-node-package-bin.mts vite build --config apps/linux/tests/fixtures/vite.onboarding.config.ts
```

The scenario clicks the card's native actions and verifies window controls and
Gateway authority under a non-root path. It uses the same isolated fixtures and
also runs in the Linux App workflow.
Stage the verified runtime with `node apps/linux/scripts/stage-runtime.mjs`
before `cargo build --locked`. The driver copies the compiled app's runtime
resources into its private Cargo layout and exercises the real Bun launcher
against a synthetic CLI/service, including explicit runtime activation.

## First-run setup

On Linux and Windows, a fresh install with no saved OpenClaw configuration or
Gateway profiles starts local setup automatically. It uses the same CLI installer,
bundled runtime, and Gateway service owners as **On this computer**, then opens
the Control UI's custodian onboarding. Release builds select their matching stable
version; development builds use their staged source package. Nearby Gateways are
never joined automatically.

Builds with an embedded JIT or AOT runtime install that bundle. Setup shows the
app version and runtime flavor instead of a release-channel picker, including
development builds. Update the desktop app to change its bundled version. Builds
without an embedded runtime retain the Stable, Beta, and Development choices.

The custodian prepares available AI access and explains what was selected. Its
**Use a different Gateway**, **Review permissions**, and **Open AI setup** actions
open Manage Gateways, this computer's permissions, and Model Setup respectively.
Existing configurations and saved remote connections keep their current startup
behavior. If automatic setup fails, the app shows the error alongside the existing
local and remote choices so you can retry or connect elsewhere. Windows uses
the bundled Windows runtime and CLI-owned service setup.

The manual setup screen explains what OpenClaw can do and asks where your
assistant should live:

- **On this computer** installs the CLI when needed and runs fresh Linux and Windows
  installations on the bundled OpenClaw Bun fork, then starts the Gateway through
  the platform's service owner. Release builds install their matching stable
  version; development builds use the staged source package.
- **On another computer** connects to an existing Gateway without installing or
  starting a local Gateway service. Select a nearby discovered Gateway, enter a
  Gateway URL directly, or choose **SSH tunnel** and enter `user@gateway-host`.
  Expand **Gateway authentication** to provide either the Gateway token or its
  password when the remote host requires one.

Public direct connections must use HTTPS or secure WebSockets. Plain HTTP or
WebSockets are appropriate only for loopback, trusted private networks, or a
Tailnet. If the Gateway configuration specifies a TLS certificate fingerprint,
choose **SSH tunnel**: the embedded browser cannot enforce certificate pins, so
the app safely refuses direct connections instead of exposing your credentials.
Saved remote credentials support literal values and environment- or
file-backed secret references; exec and shared-store references must be
resolved on their owning Gateway host. SSH connections use your existing
OpenSSH configuration and host-key verification; keep the remote Gateway bound
to loopback when possible. See the
[remote access guide](https://docs.openclaw.ai/gateway/remote) for Gateway
authentication and network requirements.

The remote **Primary Gateway** dashboard uses the native app's approved operator
identity and granted permissions, so it does not require a second device approval.
The native connection must be ready before its dashboard can authenticate. Saved
Gateways that are not Primary keep their independent browser sign-in; local
Gateways continue to use the CLI's dashboard sign-in handoff.

Use **Connection Settings** in the native tray menu to edit a remote connection.
Opening settings reads only the saved address and transport settings; it does not
resolve credentials, and token and password fields stay empty. **Retry** reconnects
to the saved remote Gateway with freshly resolved credentials without rewriting
configuration or installing or starting a local service. Opening the remote
dashboard does not prove Gateway availability or successful authentication; check
the dashboard for HTTP errors, authentication prompts, and Gateway readiness.

### Switching Gateways

Use **Gateways → Manage Gateways…** in the app or tray menu to save a direct URL
or SSH connection. **Add Gateway** and **Edit** open a focused connection form;
**Back to Gateways** returns to the saved list and discards unsaved changes.
Choose token or password under **Authentication** and enter a credential only
when needed. The credential starts masked; use **Show credential** to inspect
what you entered. Switching authentication types clears the entered credential.
For SSH connections, the optional TLS fingerprint is under **Advanced connection
settings**.

Saved credentials stay in this app's system credential store and are never
filled into the editor. Leave the credential field blank to retain the saved
credentials for the same endpoint.

If the credential store is unavailable, the app keeps the dashboard open and
shows one dismissible notice. Saved connections remain intact. Resolve the
reported credential-store problem, then use **Manage Gateways… → Try again** to load
them again.

The dashboard's profile menu switches the current window to a saved Gateway.
Command-click or Control-click opens another window. The native **Gateways** menu
opens or focuses an existing Gateway window without reloading its current page;
**Open … in New Window** creates an independent window. Successful explicit
selection is remembered across app restarts. Removing a selected Gateway returns
the main window to Primary and closes that Gateway's other windows.

Each saved Gateway keeps its own dashboard storage, so an approved device pairing
survives switching and restarts. Removing a saved Gateway retires that storage:
saving the same address again starts a new dashboard session that pairs again,
and the old storage is deleted the next time the app starts.

If a saved Gateway cannot load, its window returns to the local connection editor
so you can correct the address or credentials. An edited endpoint becomes the
remembered selection only after its dashboard loads successfully.

Selecting a dashboard does not change the **Primary Gateway**, Quick Chat, or the
desktop connection. **Set as Primary** is a separate, confirmed action for saved
token-authenticated connections. Primary reconnects leave independently selected
Gateway windows alone. **Connection Settings** continues to edit the Primary
connection. Saved Tauri connections are separate from the native macOS app's
saved connections and browser sign-in sessions.

After connecting through manual setup, Model Setup discovers AI access available to the selected
Gateway and shows it as a choice. Discovery never imports or copies an account,
and the companion never selects, tests, installs, or saves a provider until you
click its action. The list includes supported installed providers and official
provider plugins available from OpenClaw's managed plugin catalog. Installing a
official provider plugin continues directly to that provider's authentication
form without a capability approval prompt. Other plugins require capability
review before installation. Successful verification may require a
Gateway restart before the new model becomes available.

The custom endpoint option supports OpenAI- and Anthropic-compatible services.
For a local Gateway, it opens the guided endpoint setup. For a remote
Gateway, run `openclaw onboard --auth-choice custom-api-key` on the Gateway host as directed by the setup
message; custom-provider secrets must be entered on their owning host. The
desktop companion does not copy remote provider secrets to this computer.

During manual setup, Model Setup also asks whether existing native Claude and Codex
conversations should appear in OpenClaw. This is discovery only, not an import
or copy. The option starts unchecked; declining disables both native session
catalogs. Existing installations keep their current catalog behavior during an
upgrade.

Once you choose AI access, Model Setup follows the provider's normal review and
verification flow. A temporary connection loss resumes the admitted setup
wizard on the same Gateway and account without repeating installation or the last answer.
After a completed activation requests a restart, setup can resume verification
of that same model. If an unfinished wizard is no longer available, setup shows
a recovery message instead of repeating authentication automatically. **Check again**
refreshes the current setup; if a model was saved, you can explicitly verify and use it. Gateway
failures retain their detailed recovery message so setup can identify
authentication, network, service, or restart problems.

For OpenAI, **ChatGPT Login** uses a ChatGPT or Codex subscription, while
**OpenAI API Key** uses API billing. When the Gateway runs on another host and
its browser callback is not reachable, choose **ChatGPT Device Pairing** from
the additional sign-in options.

## Gateway runtime

Fresh local setup installs the Gateway on the app's selected runtime through the
CLI: the pinned OpenClaw Bun fork for JIT builds, or the standalone executable for
AOT builds. The install carries an `--expected-runtime-pin`
guard with `definition: null`, so it refuses if a service has appeared since
setup observed no service. The app records an informational marker; it never uses
that marker as permission to change a service automatically.

On Linux, Windows, and macOS, **Use bundled runtime…** appears in the tray whenever the existing Gateway uses
another runtime, including Node, an older bundled runtime, or an operator-selected
runtime. The action shows the current runtime and asks for confirmation. It
passes that observation's service definition and runtime pin to the CLI's
`--expected-runtime-pin` guard, which refuses an intervening service or pin
change. The CLI also rechecks that an existing service is running after acquiring
its mutation lock. A paused or stopped Gateway stays stopped; choose **Start
Gateway** before switching runtimes.

After the install, the app checks Gateway health. A failed health check shows
the error and a CLI command to return to the previous runtime; it does not
automatically reinstall it. To return to Node, install a supported Node version
if needed, then run `openclaw gateway install --force --runtime node`. To select
a particular previous executable, use
`openclaw gateway install --force --runtime-path /absolute/path/to/node-or-bun`.

Startup and desktop updates leave existing Gateway services and runtime pins
unchanged, including services previously installed by the app. After an app update
provides a new runtime or changes flavor, choose **Use bundled runtime…** again to
switch. The CLI owns service installation; the native macOS app remains separate.
Successful activation also refreshes the app-managed CLI launcher. Independently
installed CLI launchers remain under their original owner.
After successful activation and Gateway health checks, the app records the
previous selection in its existing managed launcher marker and collects obsolete
runtime seeds. It keeps the current and previous selections, the launcher's
runtime and package, paths referenced by the installed service or its runtime pin,
and seeds containing live executables. Failed activations never collect seeds.
Unreadable references or process inventories defer collection, as do independent
CLI launchers without a managed marker for the rollback selection.

## Updates

The companion checks the latest GitHub release shortly after launch and from **Check for Updates** in the tray menu. AppImage installs download and verify the signed update in place, then wait for **Restart to update**. Package-managed installs such as `.deb` stay owned by the system package manager and link to the release download page instead of replacing installed files. The Windows updater is configured for `windows-stable`, but publication to that channel is paused. When a Windows update is available, it verifies the Tauri signature, downloads the update first, and runs its installer only after **Restart to update**. The macOS test build uses the separate opt-in desktop-test channel and self-updates like the AppImage build.

All desktop platforms offer numbered correction releases such as `2026.9.3-1`
as updates to `2026.9.3`.

If the Windows installer cannot launch, the companion stays open, reports the error, and keeps the downloaded update available for another **Restart to update** attempt.

While a newer Gateway release waits for its Linux app, the latest release keeps
the previous published Linux updater manifest. Its original version, signature,
and download URL stay intact. Successful Linux publication advances that
manifest without letting an older build replace a newer available update.

The shipped endpoint remains `releases/latest/download/latest.json`, and
package-managed installs still link to the existing release page. The
`linux-stable` publication channel does not change those client defaults.
Changing them requires separate release-owner approval and signed
installed-client migration proof.

## Desktop sharing

**Settings → This computer → Desktop sharing** controls this companion's desktop
viewer on Linux and Windows. The macOS Tauri build calls that settings page
**This Mac**. Sharing defaults to enabled once the local CLI is available and
its settings can be resolved. An authored `desktop.host.enabled: false` remains
an opt-out until you explicitly change the native setting. The native choice
is saved in the companion's existing system credential store.

The companion starts a desktop-only CLI node for the Primary Gateway, including
when the settings page has never been opened. Approve its device and desktop
capability requests on that Gateway when prompted. **Running** confirms the
local sharing process is active; opening the viewer also requires approved
pairing and an authenticated local Screen Sharing/VNC server. On macOS, enable
**System Settings → General → Sharing → Screen Sharing**. Linux and Windows use
an authenticated VNC server reachable on loopback. The viewer reports setup or
authentication errors when you open it.

Turning sharing off or quitting the companion closes its desktop relay and
joins its process tree. Changing Primary retires the old node before starting
the replacement. Each logical Gateway and local config profile has its own node
identity; recovery of an SSH tunnel retains that identity when its local port
changes. Computer Control and Keep computer awake retain their separate
settings and permissions.

The CLI remains the owner of local configuration, including `$include` files.
The companion reads its resolved setting and passes the resolved config path
to the node. Missing CLI support, invalid config, and failed startup appear in
**Desktop sharing status** with a recovery message. If an off preference cannot
be saved, sharing stops for this run and the status warns that the previous
saved choice may return after restarting the app.

## Keep computer awake

Enable **Keep computer awake** beside **Start at Login** in the native tray menu
to prevent idle sleep while this companion is running. It starts off and remembers
your choice across restarts using the companion's existing system credential
store. The checkmark shows the saved preference. If a saved request cannot be
restored, the menu says **Keep computer awake (inactive)** and reports an error;
you can still uncheck it without retrying the unavailable power service. A new
enable request is saved only after the native request succeeds.
Turning it off or quitting releases the request. Closing the dashboard to the
tray does not release it.

If the shared Saved Gateways credential store cannot be read at startup, the
connection UI reports that problem once and Keep computer awake stays off for
this run. The saved preference is preserved. An explicit toggle that cannot save
its preference reports **Saved Gateways**; native power-service errors report
**Keep computer awake**.

Linux uses GNOME’s native session inhibitor when available, or another desktop’s
xdg-desktop-portal idle inhibitor, such as KDE’s backend. A working session or
portal backend that supports idle inhibition is required; a
logind sleep-delay inhibitor alone is not a keep-awake implementation. Desktop
idle inhibition may also keep the display from dimming and delay automatic
locking. Windows and the macOS Tauri build inhibit system idle sleep without
requesting that the display stay on. Manual locking, manual sleep, and lid-close
behavior remain under the operating system's control. This option does not wake
or unlock a computer and does not replace the Gateway's sleep preparation.

If turning the option off cannot save the preference, idle sleep is still allowed
for this run, but the error warns that the saved choice may enable it again after
a restart. The checked menu item is marked **inactive**; restore access to the
credential store and uncheck it again to save the off preference.

## Quick Chat widgets

Quick Chat advertises the Gateway `inline-widgets` capability and renders hosted `show_widget` results in isolated child WebViews. The parent Quick Chat WebView is the only one granted Tauri commands; widget WebViews match no capability and therefore have no IPC access. Quick Chat accepts only assistant-message widget previews under the capability-scoped `/__openclaw__/canvas/documents/` route, blocks navigation away from the original document, uses nonpersistent WebViews, and keeps stable widget instances while switching among multiple previews. Connections that require a custom Gateway TLS leaf pin remain text-only because the platform WebView cannot bind that pin. Like the other native clients, Quick Chat does not expose the Control UI `sendPrompt` bridge.

Retrying an unchanged Quick Chat draft after a connection error reuses its original request key to prevent duplicate sends while the Gateway and agent remain unchanged. If the Gateway confirms the turn already completed, Quick Chat attempts to recover the matching reply from bounded session history instead of resending it. A display-clipped prompt does not block recovery when its turn identity remains intact. Quick Chat asks the Gateway whether the original run finished silently when history has neither a complete reply nor displayable output for that run. Intact tool activity and separately identified posts in the same session still allow this check, including posts with clipped display text. A complete, intact final for the original run recovers the turn even when its text is empty. If there is no such final, an unidentified assistant record can hide the missing reply and blocks the silent receipt check. Truncated records identified as part of the original reply keep the draft available. Confirmed silence clears the draft. If recovery fails, the draft stays available and retrying it on the same Gateway only retries recovery. Widget previews can refresh access after reconnecting to the same configured Gateway, but switching Gateways prevents old previews from using the new connection's access, even after switching back to the original URL.

Quick Chat pins its native request identity before sending, so activity from other runs cannot evict its buffered reply while the acknowledgment is pending. If an earlier retry prefix was already lost, a complete snapshot or recovered history can restore it; otherwise Quick Chat reports incomplete text instead of silently completing an empty reply.

## Installer resource

The Rust build assembles the repository's `scripts/install-cli.sh` and shared
`scripts/install-policy.sh` into the fallback `install-cli.sh` resource. The app
never keeps a forked copy. Embedded-runtime builds install their staged CLI;
platforms without an embedded runtime retain the script-owned installer path.

Tauri build/dev hooks stage the runtime through `apps/linux/scripts/stage-runtime.mjs`
and the shared `scripts/lib/openclaw-bun.json` pin. Linux x64/arm64 use the same
admitted fork release as the native macOS app and CI. Build-time downloads
verify the release checksums, committed hashes, executable architecture, and fork
revision. The app copies verified resource bytes to an immutable directory under
`~/.openclaw/tools/desktop-runtime`; services never reference a temporary AppImage
mount. Healthy runtime activations reclaim unused immutable directories under the
retention policy above. On Linux, Node remains installation/build tooling.
Fresh local setup also selects the bundled runtime for the app-installed CLI launcher.

Linux resources carry a fixed `OPENCLAW-BUN-RUNTIME-V1` header so linuxdeploy
cannot rewrite the pinned ELF executable. Installation strips that header and
verifies the original executable hash. The packaged ABI scanner also decodes
the resource and checks its architecture and symbol versions against the
AppImage's existing compatibility floor.

macOS Tauri stages its own runtime, separately from the native macOS app.
Windows stages its signed fork payload from the same
pin; release builds install the CLI through Bun. Unsigned dry-run builds are not
eligible. See [Bun](https://docs.openclaw.ai/install/bun) for runtime
admission and the shared pin's repin gates.

JIT builds on Linux, Windows, and macOS stage the same source commit's core
package and official Codex plugin, including the target's Codex executable.
Fresh local setup copies this prepared package into the verified, immutable
runtime directory and creates the managed CLI launcher without contacting npm.
This first copy can take several minutes on a fresh computer. Setup waits for
the newly installed Gateway to become healthy before opening its dashboard.
Release builds validate the tag identity and retain the same complete package
contract, so switching back from AOT does not need a second CLI installation.
The staged build identity makes plugin install, update, and
Doctor prefer the bundled Codex copy through the same source-plugin owner as
the native macOS app. The desktop app owns updates to this core package: rebuild
or update the desktop app to refresh it. Previous runtime directories remain
available to existing services.

### Select JIT or experimental AOT

`OPENCLAW_DESKTOP_RUNTIME=jit|aot` is the single build-time flavor switch; the
default is `jit`. It applies to the Tauri build/dev hook and direct
`stage-runtime.mjs` runs. The embedded manifest records the flavor, launch shape,
and verified file inventory. Seeding, CLI installation, Gateway activation,
retention, and the displayed bundled-runtime label consume that manifest.

An AOT build consumes an already built standalone directory. It never builds the
experimental compiler or recompiles OpenClaw as part of the ordinary app workflow:

```bash
OPENCLAW_DESKTOP_RUNTIME=aot \
OPENCLAW_DESKTOP_AOT_ARTIFACT=/absolute/path/to/standalone-aot \
  node apps/linux/scripts/stage-runtime.mjs

cd apps/linux/src-tauri
OPENCLAW_DESKTOP_RUNTIME=aot \
OPENCLAW_DESKTOP_AOT_ARTIFACT=/absolute/path/to/standalone-aot \
  pnpm dlx @tauri-apps/cli@2.11.4 build --bundles app \
  --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

The example bundles a macOS app; use `--bundles deb,appimage` and the AppImage
preparation below on Linux. Build the standalone from the matching OpenClaw source
version and target, including standalone Gateway service support. Keep its
`manifest.json`, executable, and `runtime/` together. Staging checks their digests
and preserves source, compiler, build, and capability provenance. It does not
modify the input artifact. A version match alone is not qualification of a new
source commit or compiler.

AOT is experimental and requires the OpenClaw AOT-capable Bun/WebKit forks. This
desktop flavor supports Linux glibc x64/arm64 and macOS Apple silicon; macOS Intel
uses JIT. The macOS app floor is 26.2. AOT signatures must use hardened runtime
without `allow-jit` or `allow-unsigned-executable-memory`. Qualify native plugins,
fetched plugins, and child runtimes on each exact signed artifact. Linux artifacts
must meet the AppImage's glibc 2.35 / GLIBCXX_3.4.30 floor; packaging cannot lower
the ABI requirements of a compiler or native addon. See
[Standalone builds](https://docs.openclaw.ai/install/standalone) for capabilities
and compiler limits.

Linux arm64 C2 testing has reproduced delayed desktop-node shutdown: quitting
can require the app's 30-second forced-stop fallback. Linux AOT is not yet
production-qualified. Keep JIT for production and verify shutdown on each new
candidate; successful startup and chat do not establish complete qualification.

For the **Linux App** workflow, select `desktop_runtime: aot`, supply `aot_run_id`
from a successful push or manually dispatched workflow in this repository and
`aot_artifact_name`. The artifact must target Linux x64 and have the standalone
files at its root. Runtime selection applies only to the packaging step;
ordinary native test fixtures and release builds remain JIT. Flip the build
input back to `jit` to produce a JIT app; after replacing an existing app,
activate its runtime through **Use bundled runtime…**. Both
JIT-to-AOT and AOT-to-AOT updates keep old runtime directories while a service or
rollback selection references them.

The native macOS app does not read `OPENCLAW_DESKTOP_RUNTIME`. Its future
integration can consume the same per-architecture standalone contract, choosing
AOT for `darwin-arm64` and JIT for `darwin-x64` at the macOS 26.2 app floor. Its
runtime owner must perform that separate cutover; no native app default changes
with this Tauri feature.

## Icons

The icon sources of truth live next to the PNGs: `icons/icon.svg` (transparent
claw mark, used by the tray) and `icons/icon-tile.svg` (claw mark on the dark
brand tile, used for the app and package icons). Regenerate the committed PNGs
with librsvg:

```bash
cd apps/linux/src-tauri/icons
rsvg-convert -w 32 --keep-aspect-ratio icon.svg -o 32x32.png
magick 32x32.png -background none -gravity center -extent 32x32 PNG32:32x32.png
rsvg-convert -w 128 -h 128 icon-tile.svg -o 128x128.png
rsvg-convert -w 256 -h 256 icon-tile.svg -o 128x128@2x.png
rsvg-convert -w 512 -h 512 icon-tile.svg -o icon.png
magick icon.png -define icon:auto-resize=256,128,64,48,32,16 icon.ico
rsvg-convert -w 36 -h 36 tray-template.svg -o tray-template.png
```

macOS gets its own tray asset, `icons/tray-template.svg`. AppKit template images
are drawn from the alpha channel alone, so a colored or edge-to-edge opaque icon
arrives in the menu bar as a featureless blob; the template source is a
silhouette with the eyes knocked back out of it. Its geometry mirrors the native
macOS app's `CritterIconRenderer` at rest so both clients wear the same face, and
the 36px render is the 2× backing store for the 18pt slot `tray-icon` scales
menu bar images into. Non-Apple platforms keep the full-color `32x32.png`.

## Packaging

Build a `.deb` and AppImage locally (the same command manual CI runs):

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

Bundles land in `target/release/bundle/{deb,appimage}/`.

The `Linux App` workflow checks affected pull requests with Rust formatting,
`cargo test --locked --all-targets` on Linux and macOS, and the packaged runtime
ABI scanner's unit tests. It also runs the native Linux inline browser smoke
under Xvfb, including pointer input, snapshots, dashboard replacement, and native
save/cancel, and uploads the synthetic screenshots and JSON results as the
`linux-inline-browser` proof artifact. Automatic local onboarding and failed
Gateway startup use the debug candidate compiled with the synthetic CLI. The
failure scenario must run before packaging replaces those runtime resources with
the real core package. Bundles, packaged first-run choices, and AppImage runtime
checks remain manual dispatch checks.

Run `node --test apps/linux/tests/test-packaged-runtime-smoke.mjs` to check
ABI limits and runtime manifests without building an AppImage. The packaged
smoke uses Node for extraction, ABI checks, playback and launch probes. Its
first-run UI check also needs the system Python AT-SPI bindings. Use `--skip-ui`
only for a local run that deliberately omits that check.

Manually dispatch `Linux App` on the branch to validate packaging before a
release. It retains all pull-request checks, builds the `.deb` and AppImage,
runs packaged first-run choices and the packaged AppImage runtime smoke, and
uploads the bundles as the `openclaw-linux-companion` workflow artifact. This
validation does not publish a release.

## Releases

Regular stable publication automatically requests Linux and Windows bundles after the
GitHub release becomes visible. `OpenClaw Release Publish` and `OpenClaw Release
Button` both use the same Linux release owner; the request can finish before
the build, signing, and publication do. Their summaries report Linux as pending
until its own assets verify. Beta prereleases and extended-stable publication do
not request Linux bundles.

For independent recovery, manually dispatch `Linux App Release Request` from `main`. Provide the existing
stable release tag in `tag`; prerelease tags are rejected because their semver
suffix breaks Debian upgrade ordering. Enable the optional
`desktop-test-bundles` input only when unsigned macOS test bundles
are needed.

A successful request automatically triggers `Linux App Release`. It builds from
the validated release tag SHA and attaches the bundles to that tag's GitHub
release with a `SHA256SUMS.linux-app.txt` checksum file. The tag commit must be
reachable from `main` or its matching `release/YYYY.M.PATCH` branch; numeric
correction tags use the base version's release branch.

Linux release requests run one at a time. Default Linux-only retries verify and
reuse an existing complete AppImage, Debian package, signed updater manifest,
and checksum set. Partial or mismatched existing assets require targeted
publication recovery; the workflow does not rebuild or overwrite them. An
optional desktop-test run also refuses to replace published Linux bytes, so
recover missing desktop assets separately when Linux has already published.

The publication helper records an immutable `OpenClaw-<version>-linux.json`
beside the bundles, then advances the fixed `linux-stable` channel and mirrors
it to the latest Gateway release. Reusing complete public bundles still runs
unfinished channel publication; it does not rebuild or replace those bundles.
The control release is prerelease/non-latest and requires explicit
initialization by an authorized Linux publication, never by ordinary PR validation.

Core finalization remains independent of Linux readiness. After finalization,
a detached mirror-only request catches up the legacy endpoint. A dispatch is
not a successful mirror: cancellation, queue overflow, timeout, or readback
failure leaves a visible degraded result for reconciliation. See the
[Linux publication contract](https://github.com/openclaw/openclaw/blob/main/.agents/skills/release-openclaw-maintainer/references/platform-publication.md#linux).

The website selects desktop assets at build time. After publication, rebuild
`openclaw.ai` through its existing deployment owner and verify the deployed Apps
card's Linux version and both download links.
