---
summary: "Install and use the OpenClaw macOS menu bar app"
read_when:
  - Installing the macOS app
  - Deciding between local and remote Gateway mode on macOS
  - Looking for macOS app release downloads
title: "macOS app"
---

The macOS app is the OpenClaw **menu bar companion**: native tray UI, macOS
permission prompts, notifications, WebChat, voice input, a hosted-widget panel,
and Mac-hosted node tools such as `system.run`.

Use **Quick Chat** for a Spotlight-style main-session composer without opening a full window. Press Option-Space (⌥Space) by default, choose it from the menu bar menu, or record another shortcut in **Dashboard → Settings → This Mac → App**.

The native chat accepts image attachments through its picker, paste, and drag
and drop. Assistant-generated images render inline and open in a larger preview.

Only need the CLI and Gateway? Start with [Getting started](/start/getting-started).

## Requirements

**OpenClaw.app requires macOS 26.2 (Tahoe) or later starting with 2026.10.10**
(including builds from `main`). This also applies to its native `openclaw-mac`
helper. Releases **2026.10.3** through **2026.10.9** (including the pinned
**2026.10.3** installers below) declare a minimum of macOS 15.0 for both.

[Voice Wake and push-to-talk](/platforms/mac/voicewake#requirements) have a
separate requirement: macOS 26.2 or newer in **2026.10.10** and later releases
(and builds from `main`), and macOS 26 or newer in **2026.10.3** through
**2026.10.9**.

The CLI and Gateway need a [supported Node version](/install/node). Official
Node 24 and Node 26 macOS binaries support macOS 13.5 or later. For Macs below
the native app's requirement, install the CLI and Gateway with the
[installer script](/install#recommended-installer-script).

Building from source also requires the toolchain listed in
[macOS developer setup](https://github.com/openclaw/openclaw/blob/main/contributing/platforms/mac/dev-setup.md#prerequisites).

## Download

Download a macOS installer from the published **2026.10.3** release (declared minimum: macOS 15.0):

| Your Mac                              | Installer                                                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Apple Silicon                         | [Apple Silicon DMG](https://github.com/openclaw/openclaw/releases/download/v2026.10.3/OpenClaw-2026.10.3-arm64.dmg) |
| Intel                                 | [Intel DMG](https://github.com/openclaw/openclaw/releases/download/v2026.10.3/OpenClaw-2026.10.3-x86_64.dmg)        |
| Either architecture, or you're unsure | [Universal DMG](https://github.com/openclaw/openclaw/releases/download/v2026.10.3/OpenClaw-2026.10.3.dmg)           |

These download links are pinned to **2026.10.3**; **2026.10.9** is the last
macOS app release that declares macOS 15.0. For newer builds (starting with
**2026.10.10**, macOS 26.2 or later is required) or ZIP archives, see
[OpenClaw GitHub releases](https://github.com/openclaw/openclaw/releases).
Some releases only ship CLI, evidence, or Windows assets. If the newest release
has no macOS app asset, use the newest one that does, or build from source with
[macOS dev setup](https://github.com/openclaw/openclaw/blob/main/contributing/platforms/mac/dev-setup.md).

If the app reports **OpenClaw app update required**, its bundled runtime cannot
read the local state schema. Choose **Open Downloads** and install a compatible
app for your Gateway's release channel, or wait for one; keep your state and
credentials intact. The older app's Doctor cannot downgrade the schema.

## First run

Install and launch **OpenClaw.app**. On a fresh installation with no saved
Gateway or configuration, a progress window prepares the bundled runtime, starts
a Gateway on **This Mac**, and opens the dashboard's onboarding conversation. It
never joins a discovered Gateway automatically. Choose **Set up manually** to use
native setup instead.

The dashboard connects your AI, shows what it selected, and offers alternatives.
From the setup card you can choose another Gateway or review this Mac's
permissions. OpenClaw then guides memory import, channels, and permissions in the
same conversation. Grant macOS permissions any time from
**Dashboard → Settings → This Mac → Permissions**.

If runtime preparation, Gateway startup or authentication, or dashboard loading
fails, the window switches to the matching native setup step with the error. An
older Gateway without automatic AI setup opens the native AI picker. Native setup
is also available from the menu: choose **This Mac** or enter an existing
Gateway's address, then select an AI connection to run its live model check.

Existing installations and remote connections keep their saved setup. After
verifying a primary model, OpenClaw opens agent chat in your chosen view (native
or dashboard). A utility-only model opens **Ask OpenClaw** to add a primary model.

Automatic setup preserves an existing configured model. Otherwise it tries saved
OpenClaw auth profiles, a stored Codex login, a Claude CLI login, `OPENAI_API_KEY`,
`ANTHROPIC_API_KEY`, then eligible local models in Llama, Ollama, LM Studio,
or llama.cpp. It activates the first connection that passes a live completion. If
none works, it installs or enables the official Codex plugin and uses its login
or asks you to sign in with ChatGPT. Apple Foundation Models is never selected
as the primary model, and native Claude/Codex conversation discovery stays off.

When setup reuses Codex, the card says **Using your existing Codex login ·
sessions shared with Codex**. Codex owns authentication and token refresh in the
Gateway user's `CODEX_HOME` (or `~/.codex`); OpenClaw does not copy the OAuth
tokens. Choose **Use a separate login** on the card to sign in to an isolated
OpenClaw agent home. You can also change providers or sign in separately through
**Model Setup**. See [Codex login and isolation](/start/onboarding#codex-login-and-isolation).

For the CLI/Gateway setup path, use [Getting started](/start/getting-started).
For permission recovery, use [macOS permissions](/platforms/mac/permissions).

To add another Gateway for dashboard and chat access, open
**Connection… → Gateways → Add Gateway** and enter its hostname or HTTPS address.
Cloudflare Access Gateways let you sign in with your personal account in the
default browser. You can also start from **Get the apps → Open in Mac app** on
the Gateway's website. See [browser sign-in](/platforms/mac/remote#connect-with-your-browser).

Choose **Settings…** from the menu bar or press Cmd-, to open Dashboard settings.
**This Mac** contains app preferences, local capabilities, browser login import,
cookie sync, and permissions. Device voice controls appear under
**Settings → Talk → This Mac**, and app update preferences under
**Settings → Updates → This Mac**. These device controls appear only in the
macOS app's embedded Dashboard, not in an ordinary browser.

Choose **Navigate → Systems** to open the machine inventory, including desktops
and active workers.

**This Mac → Capabilities → Desktop sharing** is on by default. It exposes this
Mac's Screen Sharing service in **Systems**, separately from **Computer Control**
and **Keep computer awake**. Enable Screen Sharing in
**System Settings → General → Sharing** and approve the node's desktop capability
when requested. See
[paired node desktops](/gateway/config-browser-ui-desktop#paired-node-desktops).

Enabling a sensitive capability opens a native confirmation with **Cancel** as
the default. Closing the Dashboard page cancels a pending confirmation.

## Connection

Choose **Connection…** to open the small native window even when the Gateway
is unreachable. Its **Connection** tab contains local Gateway status, remote/SSH
options, Tailscale, and discovery; **Gateways** manages saved Gateway profiles.
The developer toggle in **This Mac → Developer** adds a **Debug** tab and enables
**Inspect Element** in the Dashboard and widget panel context menus.
**About OpenClaw** opens the **About** tab with version and build information;
**Copy Build Info** copies the version, commit, and build timestamp.

If the app-managed local Gateway is missing, outdated, or broken, the Connection
tab offers **Install Gateway**, **Update Gateway**, or **Repair Gateway**. For an
incompatible Gateway newer than the app, **Set Up Gateway** lets you review the
setup choice. Independently managed Gateways keep their own update workflow.

App-local settings (permissions, Quick Chat, voice, updates) live in
**Dashboard → Settings → This Mac** and need a Gateway release that includes
those pages. **Open Dashboard Settings** in the Connection tab opens them.

Local Gateway authentication supports literal credentials, environment references,
and `file` SecretRefs in `gateway.auth.token` or `gateway.auth.password`. File
providers support JSON pointers and `singleValue` mode, using the same private-file,
ownership, size, and timeout requirements as the
[SecretRef contract](/gateway/secrets/secretref-contract#provider-config).
An explicit reference that cannot be resolved does not fall back to another token
or password. Native local authentication does not execute `exec` providers or read
`store` providers.

For a matching local Gateway service, file paths use its configured environment
and working directory. An alternate config or state directory does not borrow
credentials from the default service. File credentials are resolved asynchronously
for each connection snapshot; correcting a file takes effect on the next resolution.

## Updates

Open **Dashboard → Settings → Updates → This Mac** to turn automatic app updates
on or off, choose **Check for Updates…**, and see the installed app version and
build. The page explains when updates are unavailable, including while a named
app profile is active.

If the Gateway rejects the app's protocol version, the app shows an update alert
that names both protocol versions and which side needs updating: run
`openclaw update` on an older Gateway host, or install a newer Mac app from the
[download options](#download). Different release numbers alone do not trigger
this alert.

The dashboard update card names what the app will update:

- **Update Mac app + Gateway** means the signed app owns the local launchd
  Gateway. Sparkle updates the app first; after relaunch, the app automatically
  updates and restarts its Gateway at the matching version, then verifies the
  connection.
- **Update Gateway** means the app is connected to a remote Gateway, a manually
  managed local Gateway, or another install the app does not own. The button
  runs that Gateway's normal update flow instead of changing the Mac app.

Either button asks for confirmation first; Sparkle starts only after you choose
**Update Mac app and restart**.

A failed coordinated update stays in its setup-style window with retry,
[update guide](/install/updating), and Discord actions. Automatic repair never
downgrades a newer Gateway or overrides an `extended-stable` channel pin.

After a successful update, the agent in your most recently used direct webchat
session gets a one-time update event so it can welcome you back. The app skips
this when a remote Gateway is older than the app.

Sparkle follows the Gateway's `update.channel` setting. `beta` and `dev` opt in
to beta app builds; `extended-stable` accepts only extended-stable app releases,
so it stays quiet when no matching app release exists. `stable`, missing, and
unknown values stay on stable app builds.

## Open dashboard links

For a saved Gateway added with [browser sign-in](/platforms/mac/remote#connect-with-your-browser),
the dashboard uses that profile's Keychain-backed personal session. You do not
need a second sign-in inside the embedded browser. **Reconnect** in
**Connection… → Gateways** renews an expired session.

For a remote Gateway with identity-aware authentication, the app opens the
dashboard at its sign-in address: HTTPS `gateway.publicOrigin` for trusted-proxy
authentication, or the managed Tailscale Serve address when Tailscale identity is
enabled (Serve does not require `gateway.publicOrigin`). Sign in inside the
dashboard window if the profile has no saved browser session. The native device
connection keeps its configured transport, including SSH, and its credentials are
not sent to the dashboard or sign-in provider. Shared-secret Gateways without a
personal sign-in route use the shared owner profile, as does a Serve Gateway
while Serve is starting or recovering.

The account card at the bottom-left shows your name, the current Gateway, its
status, and an outbox count of unresolved messages. Its **Gateway** section
switches Gateways, opens one in another window (Command-click or Control-click),
and offers **Gateway settings…** and, when available, **Set as primary…**.

The default Chat landing restores the last page you visited for that Gateway,
such as **Usage**. Explicit session links take precedence.

In the embedded dashboard, an external web link opens as a **Mac tab** in the
**Browser** tab of the chat side panel, or in the Browser dock on non-chat
routes. While Settings is open, links open in the default browser. Mac tabs sit
alongside **Agent browser tabs**, which the Gateway-controlled browser backs.

- Use the tab strip, URL bar, and back, forward, reload, stop, and
  **Open in Default Browser** controls to manage the active Mac tab. Titlebar
  back/forward and trackpad swipes navigate dashboard history instead.
- A failed load keeps the address and shows **Reload**. A page whose content keeps
  quitting reloads automatically at most twice.
- Opening the same link again reuses its tab. Mac tabs belong to each window and
  survive chat session switches.
- **Annotate** and **Inspect** capture a snapshot of a Mac tab to share page
  context with the agent. Navigating that tab away discards the capture.
- Press **⌘F** or **Ctrl+F** in a focused Mac tab to find text. **Return** and
  **Shift+Return** move between matches; **Escape** closes the find bar.
- Right-click an external link for **Open in Browser Panel**,
  **Open in Default Browser**, or **Copy Link**. Modified clicks and
  pointer-activated downloads use the default browser.
- Drag the empty header space beside the side-panel tabs, or in the docked chat
  panel, to move the window.

Regular browser-hosted Control UI pages keep their normal link behavior unless
you enable the Browser panel link preference.

## Import browser logins

Choose **Import browser logins** in **Dashboard → Settings → This Mac → Browser** to discover Chrome-family profiles. OpenClaw does not read other apps' browser data until you request this; macOS may ask for access. Choose a profile from the banner's **Import** control (Touch ID may be required). Only cookies are copied, into an isolated managed profile; passwords never leave the source browser. See [Browser](/cli/browser) for the import flow and the `browser.allowSystemProfileImport` gate.

Import is available in Local mode. Switching modes does not undo cookies already copied.

## Sync cookies to a remote computer

Import copies cookies once into a profile on the same Mac. When your Gateway and agent browser run on a **separate computer** (a dedicated box, a headless Linux host, or a cloud container), turn on cookie sync so this Mac keeps that remote browser signed in to the sites you choose.

Open **Dashboard → Settings → This Mac → Browser**. Cookie sync is **off by default** and is available only in remote mode with an external CLI on this Mac. Turn on cookie sync, add the sites you want kept in sync to the **Domains** allowlist (for example `github.com` and `accounts.google.com`), and set the **Target profile** that receives them (the managed profile name on the remote Gateway, `imported` by default). A status row shows whether sync is running.

While enabled, the app runs [`openclaw browser cookie-sync --watch`](/cli/browser#cookie-sync-to-a-remote-gateway) against the connected Gateway. Cookies are decrypted locally (one macOS Keychain or Touch ID prompt per session) and sent over the existing encrypted Gateway connection. Only allowlisted domains are sent, and cookie values are never logged. An empty allowlist syncs nothing. As with import, some Google sessions use device-bound session credentials (DBSC) that stay tied to this Mac and may still require re-authentication after sync; for those sites, drive the browser on the Mac itself through the [browser node proxy](/cli/browser#remote-browser-control-node-host-proxy) instead.

## Choose a Gateway mode

| Mode   | Use it when                                                                    | Detail page                                        |
| ------ | ------------------------------------------------------------------------------ | -------------------------------------------------- |
| Local  | This Mac should run the Gateway and keep it alive with launchd.                | [Gateway on macOS](/platforms/mac/bundled-gateway) |
| Remote | Another host runs the Gateway; this Mac controls it over SSH, LAN, or Tailnet. | [Remote control](/platforms/mac/remote)            |

The app's Mac node uses its bundled runtime in both modes. Only an app-owned
local Gateway and cookie sync need the separate CLI install. See
[Gateway on macOS](/platforms/mac/bundled-gateway) for manual recovery.

## What the app owns

Device preferences stay on this Mac; the embedded Dashboard shows the settings
UI and asks the app to open native permission, shortcut, microphone-test, or
browser-import panels.

- Menu bar status, notifications, health, WebChat, and the floating Quick Chat bar.
- macOS permission prompts for screen, microphone, speech, automation, and accessibility.
- One Mac node that combines the native widget panel, camera/screen capture, notifications,
  location, and computer control with the CLI node host's system, browser,
  plugin, skill, and MCP commands.
- Exec approval prompts for Mac-hosted commands.
- App-context execution for approved shell commands, preserving the app's macOS
  permission attribution while the CLI runtime owns shared node policy.
- Remote-mode SSH tunnels or direct Gateway connections.

For native `system.run`, the app adds tool folders such as Homebrew and
`~/.local/bin` to its `PATH` without loading shell startup files. Relaunch the
app after changing tool installation folders. Request-level `PATH` overrides are
blocked.

In the embedded Control UI, **Dashboard → Settings → Notifications** shows the app's native
notification permission instead of browser push because the app delivers notifications natively.

## macOS detail pages

| Task                                     | Read                                                                                                      |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Install or debug the CLI/Gateway service | [Gateway on macOS](/platforms/mac/bundled-gateway)                                                        |
| Keep state out of cloud-synced folders   | [Gateway on macOS](/platforms/mac/bundled-gateway#state-directory-on-macos)                               |
| Debug app discovery and connectivity     | [Gateway on macOS](/platforms/mac/bundled-gateway#debug-app-connectivity)                                 |
| Understand launchd behavior              | [Gateway on macOS](/platforms/mac/bundled-gateway)                                                        |
| Fix permissions or signing/TCC issues    | [macOS permissions](/platforms/mac/permissions)                                                           |
| Detect the Mac you most recently used    | [Active computer presence](/nodes/presence)                                                               |
| Connect to a remote Gateway              | [Remote control](/platforms/mac/remote)                                                                   |
| Read menu bar status and health checks   | [Menu bar](/platforms/mac/menu-bar), [Health checks](/platforms/mac/health)                               |
| Use the embedded chat UI                 | [WebChat](/platforms/mac/webchat)                                                                         |
| Use voice wake or push-to-talk           | [Voice wake](/platforms/mac/voicewake)                                                                    |
| Present hosted widgets in the Mac panel  | [Widget panel](/platforms/mac/canvas)                                                                     |
| Host PeekabooBridge for UI automation    | [Peekaboo bridge](/platforms/mac/peekaboo)                                                                |
| Configure command approvals              | [Exec approvals](/tools/exec-approvals), [advanced details](/tools/exec-approvals-advanced)               |
| Inspect Mac node commands and app IPC    | [macOS IPC](/platforms/mac/xpc)                                                                           |
| Capture logs                             | [macOS logging](/platforms/mac/logging)                                                                   |
| Build from source                        | [macOS dev setup](https://github.com/openclaw/openclaw/blob/main/contributing/platforms/mac/dev-setup.md) |
| Browse and install skills from the app   | [Skills in the macOS app](/platforms/mac/skills)                                                          |

## Related

- [Platforms](/platforms)
- [Getting started](/start/getting-started)
- [Onboarding](/start/onboarding) - the macOS app's first-run flow: where the Gateway runs, runtime install, and connecting a provider
- [Gateway](/gateway)
- [Exec approvals](/tools/exec-approvals)
