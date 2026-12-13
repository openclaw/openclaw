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

Use the green window button to enter native full screen. The Dashboard's sidebar
and chat controls remain available at the top of the window. Leaving full screen
restores the normal titlebar and window controls.

To stay in full screen when you press **Escape** with the Dashboard focused,
quit the Mac app, run this command and reopen the app.

```sh
defaults write ai.openclaw.mac openclaw.keepFullScreenOnEscape -bool true
```

Escape still works in chat and menus. Use the green window button to leave
full screen. To restore the default behaviour, repeat the steps with `-bool false`.
For a named profile, replace `ai.openclaw.mac` with `ai.openclaw.mac.profile.<name>`.

While the Dashboard loads, its empty canvas follows the native window's appearance.
Once the page paints, the Dashboard's selected theme supplies its background.

The full native chat accepts image attachments through its picker, paste, and
drag and drop. Assistant-generated images render inline through short-lived
Gateway artifact URLs and open in a larger preview; iOS and macOS share the same
bounded image model and renderer.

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

The Node-based CLI and Gateway need a [supported Node version](/install/node)
on an operating system supported by that runtime. Official Node 24 and Node 26
macOS binaries are built for macOS 13.5 or later, the oldest release Node
supports. Older macOS releases may still run them but are not supported. Running
the CLI on an older Mac does not make the native app compatible with that macOS
version. For Macs below the native app's macOS requirement, install the CLI and
Gateway with the [installer script](/install#recommended-installer-script).

Building from source also requires the toolchain listed in
[macOS developer setup](/platforms/mac/dev-setup#prerequisites).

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
[macOS dev setup](/platforms/mac/dev-setup).

If the app reports **OpenClaw app update required**, the app's bundled runtime
cannot read the local state schema. Choose **Open Downloads** and install a
compatible app for your Gateway's release channel. If a compatible build is not
available yet, keep your state and credentials intact and wait for the matching
installer. Running Doctor with the older app's CLI cannot downgrade the schema.

## First run

Install and launch **OpenClaw.app**. On a fresh installation with no saved Gateway
or configuration, a progress window appears while the app prepares its bundled
runtime, starts a Gateway on **This Mac**, and opens the dashboard's onboarding conversation. It never joins
a discovered Gateway automatically. The window shows the current step and closes
once the dashboard is ready. Reconnecting the dashboard during this handoff keeps setup in the same
window, and **Review permissions** continues in the dashboard. Choose **Set up manually** to use native
setup instead.

The dashboard connects your AI, shows what it selected, and offers alternatives.
You can choose another Gateway or review this Mac's permissions from the setup
card. OpenClaw then guides the remaining setup (memory import, channels, and
permissions) in the same conversation. Grant macOS permissions any time from
**Dashboard → Settings → This Mac → Permissions**.

If runtime preparation, Gateway startup or authentication, or dashboard loading
fails, the same window switches to the relevant native setup step with the error. An
older Gateway without automatic AI setup opens the native AI picker instead.
Native setup remains available from the menu for manual recovery: choose
**This Mac** or enter an existing Gateway's address, prepare the local runtime
when needed, then select an AI connection to run its live model check.
Native setup keeps the current page visible when runtime readiness removes the
installation step from the flow.

Existing installations and remote connections keep their saved setup. Native AI
detection only presents available connections; it checks and activates one after
you select it. After verifying a primary model, OpenClaw opens agent chat in your chosen view
(native or dashboard), ready for your first message. A utility-only model
opens **Ask OpenClaw** to add a primary model. A verified existing model opens
the normal dashboard without replacing the configured route.

Automatic setup preserves an existing configured model. Otherwise it tries saved
OpenClaw auth profiles, a stored Codex login, a Claude CLI login, `OPENAI_API_KEY`,
`ANTHROPIC_API_KEY`, then eligible loaded models in Ollama, LM Studio, or
llama.cpp. It activates the first connection that passes a live completion. If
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

Choose **Navigate → Systems** to open the embedded Dashboard's machine inventory,
including desktops and active workers.

**This Mac → Capabilities → Desktop sharing** is enabled by default. It exposes
this Mac's existing Screen Sharing service in **Systems**, independently of
**Computer Control** and **Keep computer awake**. Enable Screen Sharing in
**System Settings → General → Sharing** and approve the node's desktop capability
when requested. Existing explicit disable settings stay off after an update;
changing the Mac setting reconnects the node automatically. See
[paired node desktops](/gateway/config-browser-ui-desktop#paired-node-desktops).

Enabling sensitive capabilities opens a native confirmation with **Cancel** as
the default. Closing or replacing the Dashboard page cancels pending consent;
request the change again from the current page.

## Connection

Choose **Connection…** to open the small native window even when the Gateway
is unreachable. Its **Connection** tab contains local Gateway status, remote/SSH
options, Tailscale, and discovery; **Gateways** manages saved Gateway profiles.
A **Debug** tab appears while the developer toggle in **This Mac → Developer**
is enabled. The same toggle enables **Inspect Element** in the Dashboard and
widget panel context menus; changes apply to open windows without restarting.
**About OpenClaw** selects the **About** tab in this window, with the app version,
build information, and resource links. **Copy Build Info** copies the full version,
commit, and build timestamp. About works offline.

If the app-managed local Gateway is missing, outdated, or broken, the Connection
tab offers **Install Gateway**, **Update Gateway**, or **Repair Gateway**. The
action opens the existing setup prompt, shows installation progress, and checks
the Gateway afterward. You can retry here after cancelling an earlier prompt.
For an incompatible Gateway newer than the app, **Set Up Gateway** lets you review
the setup choice. Independently managed Gateways retain their own update workflow.

App-local settings (permissions, Quick Chat, voice, updates) live in
Dashboard → Settings → This Mac and require a Gateway release that includes those pages.
The Connection tab's **Open Dashboard Settings** button opens that Dashboard.

## Updates

Open **Dashboard → Settings → Updates → This Mac** to turn automatic app updates
on or off, choose **Check for Updates…**, and see the installed app version and
build. The page explains when updates are unavailable, including while a named
app profile is active.

If the primary Gateway connection rejects the app's protocol version, the app
shows an update alert and keeps the explanation in its connection status.
Remote setup and connection checks show the same guidance inline. The message names the app
release and both protocol versions, and tells you which side needs updating:
run `openclaw update` on an older Gateway host, or install a newer Mac app from
the [download options](#download). A rejected handshake may not report the
Gateway's release version; the app marks that information as unavailable.
Different release numbers alone do not trigger this alert.

The dashboard update card names what the app will update:

- **Update Mac app + Gateway** means the signed app owns the local launchd
  Gateway. Sparkle updates the app first; after relaunch, the app automatically
  updates and restarts its Gateway at the matching version, then verifies the
  connection.
- **Update Gateway** means the app is connected to a remote Gateway, a manually
  managed local Gateway, or another install the app does not own. The button
  runs that Gateway's normal update flow instead of changing the Mac app.

Either button asks for confirmation first. The card hands the update to the app
only after you choose **Update Mac app and restart**, so a misclick never starts
Sparkle.

A failed coordinated update stays in its setup-style window with retry,
[update guide](/install/updating), and Discord actions. Automatic repair never
downgrades a newer Gateway or overrides an `extended-stable` channel pin.

Onboarded, update-enabled launches also check the app-owned runtime when the
post-update receipt is missing, stale, or unreadable. Current runtime ownership
and version determine the work; receipts preserve interrupted progress and
notification deduplication. Pending welcome notifications wait for current
runtime verification. Same-version reconciliation without an app-update receipt
does not send another welcome.

An interrupted update from an older Mac app may refer to its managed CLI package,
not the currently selected Gateway or node service. The app verifies ownership
and repairs that package before reconciling the selected runtime. A newer
package is preserved without downgrading it; any separately needed service
update still records its own recovery progress.

After a successful update, the app finds the most recently human-used,
top-level direct webchat session and gives that agent a one-time update event. Heartbeat
and cron activity do not affect this choice. The agent can then welcome you back
from the conversation you were most likely using. In remote mode, a separately
installed, app-managed node service retains its own runtime update and recovery
flow; the app skips the notification when the remote Gateway is older than the
app. The app's private node worker updates with the app bundle itself.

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
authentication, or the active managed Tailscale Serve address when Tailscale
identity is enabled. Serve does not require `gateway.publicOrigin`. Complete
the sign-in inside the dashboard window if that profile has no saved browser
session; your existing Gateway profile then
owns the displayed identity and chat attribution. The native device connection
keeps its configured transport, including SSH, and its credentials are not sent
to the public dashboard or sign-in provider. Shared-secret Gateways without a
personal sign-in route continue to use the shared owner profile.
While managed Serve is starting or recovering, for example after Tailscale
restarts, the dashboard falls back to the shared owner profile. When the Serve
route returns, the Gateway asks connected clients to reconnect, and the
dashboard goes back to the Serve sign-in address and your own profile.

Open windows for saved Gateway profiles follow sign-in route changes after a
reconnect. An unchanged route keeps the current dashboard and its navigation.

The account card at the bottom-left of the dashboard shows your name and the
current Gateway and its primary status. A single subtitle below
your name explains planned suspension and restart, reconnect, and recovery. An
outbox count covers unresolved messages for this Gateway, including messages
needing review; it does not promise that every message will send automatically.
Open the card's **Gateway** section to switch Gateways,
Command-click or Control-click a Gateway to open it in another window, or choose
**Gateway settings…**. **Set as primary…** appears when the current Gateway can
be promoted. These controls are available even with only one saved Gateway.

Opening the embedded dashboard at its default Chat landing restores the last
page you visited, such as **Usage**, for that Gateway origin. Explicit session
links and navigation requests take precedence over the remembered page, and
first-run model setup still runs when needed.

In the macOS app's embedded dashboard, clicking an external web link opens it as a **Mac tab** in the **Browser** tab of the chat side panel. On non-chat routes, it opens in the shell-level Browser dock. While Settings is open, external links open in the default browser because the Browser panel is hidden. WebKit renders Mac tabs natively, alongside **Agent browser tabs** backed by the Gateway-controlled browser. Older Control UI bundles that still send the legacy `inline` link request open the default browser; current bundles open Mac tabs through the native Browser bridge.

Use the tab strip to select or close a page, the URL bar to navigate, and the back, forward, reload, stop, and **Open in Default Browser** controls to manage the active Mac tab. Stop keeps the current page, including when the next navigation is still starting. When a page fails to load, the tab keeps the address you tried and shows the error with a **Reload** button that retries it. If a page's content keeps quitting, the tab reloads it automatically at most twice, then shows the failure and waits for **Reload**. Opening the same link again reuses its existing tab, including a retained original URL after an initial redirect. Mac tabs belong to each window and survive chat session switches. **Annotate** and **Inspect** capture a one-shot snapshot of a Mac tab for sharing page context with the agent. Navigating that tab to a different URL discards the capture and restores its live view. The window's titlebar back/forward controls and trackpad swipes navigate dashboard history; the Browser panel's controls navigate the active page.

With the page focused in a **Mac tab**, press **⌘F** or **Ctrl+F** to find text in that page. **Return** moves to the next match, **Shift+Return** moves to the previous one, and **Escape** closes the find bar and returns focus to the page.

The titlebar controls follow the app sidebar: while it is expanded, back/forward sit at its right edge next to the sidebar toggle; while it is collapsed, they make way for a search button (opens the command palette) and a new-session button.

Drag the empty space beside the side-panel tabs to move the window. The full height of the header is available, and the draggable space follows tabs as they are added, removed, or resized. Tabs and header buttons keep their normal click and tab-reordering behavior.

Mac tabs stay visible when a menu or hover card opens elsewhere in the dashboard. If a menu overlaps the Browser pane or a modal dialog opens, the live page temporarily hides. The command palette leaves a dimmed, non-interactive image of the page behind it. Dismiss the palette to return to the same live page without reloading it.

Drag the empty header space or title in the docked OpenClaw chat panel to move the app window. Its dock-position and close buttons remain clickable.

Right-click an external link in the dashboard to choose **Open in Browser Panel**, **Open in Default Browser**, or **Copy Link**. Modified clicks still open the default browser. New-window links inside a Mac tab open another Mac tab; pointer-activated downloads hand off to the default browser. Responses WebKit cannot display hand off only for pointer-activated main-frame navigation; other non-displayable responses are cancelled silently. Regular browser-hosted Control UI pages keep their normal link and context-menu behavior unless you enable the Browser panel link preference.

## Import browser logins

Choose **Import browser logins** in **Dashboard → Settings → This Mac → Browser** to discover Chrome-family profiles and open the import banner. First launch, automatic setup, and passive dashboard refreshes do not inspect other apps' browser data before you request this feature. macOS may ask for access when discovery starts. Choose a profile from the banner's **Import** control (Touch ID may be required); progress and the imported-cookie count appear inline, and only cookies are copied into an isolated managed profile — passwords never leave the source browser. Dismissing the banner records the choice; the same Settings action can re-open it. See [Browser](/cli/browser) for the underlying import flow and the `browser.allowSystemProfileImport` gate.

Switching away from Local mode hides the import banner and discards pending status or banner results. An import already sent to the local Gateway may still finish there; switching modes does not undo copied cookies. Returning to Local mode lets you request a fresh offer from **Settings → This Mac → Browser**.

## Sync cookies to a remote computer

Import copies cookies once into a profile on the same Mac. When your Gateway and agent browser run on a **separate computer** (a dedicated box, a headless Linux host, or a cloud container), turn on cookie sync so this Mac keeps that remote browser signed in to the sites you choose.

Open **Dashboard → Settings → This Mac → Browser**. Cookie sync is **off by default** and is available only in remote mode with an external CLI on this Mac. Turn on cookie sync, add the sites you want kept in sync to the **Domains** allowlist (for example `github.com` and `accounts.google.com`), and set the **Target profile** that receives them (the managed profile name on the remote Gateway, `imported` by default). A status row shows whether sync is running.

If a pending addition would restore a domain removed in another Dashboard window, it is discarded. Review the updated list and add the intended domains again.

While enabled, the app supervises the [`openclaw browser cookie-sync --watch`](/cli/browser#cookie-sync-to-a-remote-gateway) command against the connected Gateway. Cookies are decrypted locally on this Mac (one macOS Keychain or Touch ID prompt per session) and pushed to the remote profile over the app's existing encrypted Gateway connection; only the domains on the allowlist are ever sent, and cookie values are never written to logs. An empty allowlist syncs nothing. As with import, some Google sessions use device-bound session credentials (DBSC) that stay tied to this Mac and may still require re-authentication after sync; for those sites, drive the browser on the Mac itself through the [browser node proxy](/cli/browser#remote-browser-control-node-host-proxy) instead.

## Choose a Gateway mode

| Mode   | Use it when                                                                    | Detail page                                        |
| ------ | ------------------------------------------------------------------------------ | -------------------------------------------------- |
| Local  | This Mac should run the Gateway and keep it alive with launchd.                | [Gateway on macOS](/platforms/mac/bundled-gateway) |
| Remote | Another host runs the Gateway; this Mac controls it over SSH, LAN, or Tailnet. | [Remote control](/platforms/mac/remote)            |

The app's Mac node uses its bundled private runtime in both modes. Only setup
and management of an app-owned local Gateway require the separate CLI install.
Remote mode and attachment to an independently managed local Gateway skip that
installation. Optional cookie sync still requires an external CLI on this Mac,
and an existing separate node service keeps its own CLI lifecycle.
See [Gateway on macOS](/platforms/mac/bundled-gateway) for manual recovery.

## What the app owns

Native code owns device-local capabilities and the Connection window; the
Dashboard owns all settings UI. Device preferences stay on this Mac, while the
embedded Dashboard asks the app to read or change them and open native permission,
shortcut, microphone-test, or browser-import panels.

- Menu bar status, notifications, health, WebChat, and the floating Quick Chat bar.
- macOS permission prompts for screen, microphone, speech, automation, and accessibility.
- One Mac node that combines the native widget panel, camera/screen capture, notifications,
  location, and computer control with the CLI node host's system, browser,
  plugin, skill, and MCP commands.
- Exec approval prompts for Mac-hosted commands.
- App-context execution for approved shell commands, preserving the app's macOS
  permission attribution while the CLI runtime owns shared node policy.
- Remote-mode SSH tunnels or direct Gateway connections.

For native `system.run`, the app augments its inherited `PATH` with its preferred
tool folders, including Homebrew and `~/.local/bin`, regardless of whether it
opens from Finder, the Dock, or login startup. It discovers these folders once
on first use and reuses them for approval and execution without loading shell
startup files. Relaunch the app after changing tool installation folders;
installing a tool into an already listed folder needs no restart. Request-level
`PATH` overrides remain blocked. The CLI and separately managed node services
keep their own environment configuration.

In the embedded Control UI, **Dashboard → Settings → Notifications** shows the app's native
notification permission instead of browser push because the app delivers notifications natively.

The app does **not** replace the Gateway or general CLI docs. Gateway
configuration, providers, plugins, channels, tools, and security live in their
own docs.

## macOS detail pages

| Task                                     | Read                                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------------------- |
| Install or debug the CLI/Gateway service | [Gateway on macOS](/platforms/mac/bundled-gateway)                                          |
| Keep state out of cloud-synced folders   | [Gateway on macOS](/platforms/mac/bundled-gateway#state-directory-on-macos)                 |
| Debug app discovery and connectivity     | [Gateway on macOS](/platforms/mac/bundled-gateway#debug-app-connectivity)                   |
| Understand launchd behavior              | [Gateway on macOS](/platforms/mac/bundled-gateway)                                          |
| Fix permissions or signing/TCC issues    | [macOS permissions](/platforms/mac/permissions)                                             |
| Detect the Mac you most recently used    | [Active computer presence](/nodes/presence)                                                 |
| Connect to a remote Gateway              | [Remote control](/platforms/mac/remote)                                                     |
| Read menu bar status and health checks   | [Menu bar](/platforms/mac/menu-bar), [Health checks](/platforms/mac/health)                 |
| Use the embedded chat UI                 | [WebChat](/platforms/mac/webchat)                                                           |
| Use voice wake or push-to-talk           | [Voice wake](/platforms/mac/voicewake)                                                      |
| Present hosted widgets in the Mac panel  | [Widget panel](/platforms/mac/canvas)                                                       |
| Host PeekabooBridge for UI automation    | [Peekaboo bridge](/platforms/mac/peekaboo)                                                  |
| Configure command approvals              | [Exec approvals](/tools/exec-approvals), [advanced details](/tools/exec-approvals-advanced) |
| Inspect Mac node commands and app IPC    | [macOS IPC](/platforms/mac/xpc)                                                             |
| Capture logs                             | [macOS logging](/platforms/mac/logging)                                                     |
| Build from source                        | [macOS dev setup](/platforms/mac/dev-setup)                                                 |
| Browse and install skills from the app   | [Skills in the macOS app](/platforms/mac/skills)                                            |

## Related

- [Platforms](/platforms)
- [Getting started](/start/getting-started)
- [Onboarding](/start/onboarding) - the macOS app's first-run flow: where the Gateway runs, runtime install, and connecting a provider
- [Gateway](/gateway)
- [Exec approvals](/tools/exec-approvals)
