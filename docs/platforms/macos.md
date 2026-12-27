---
summary: "Install and use the OpenClaw macOS menu bar app"
read_when:
  - Installing the macOS app
  - Deciding between local and remote Gateway mode on macOS
  - Looking for macOS app release downloads
title: "macOS app"
---

The macOS app is the OpenClaw **menu bar companion**. It shows status, handles
macOS permissions and notifications, offers chat and voice input, and lets agents
use this Mac as a node.

Turn on [Quick Chat](/platforms/mac/webchat#quick-chat-bar) in
**Dashboard → Settings → This Mac → App** to open a small composer with Option-Space (⌥Space).

Only need the CLI and Gateway? Start with [Getting started](/start/getting-started).

## Requirements

Minimum macOS versions:

| Release                                          | App and `openclaw-mac` | [Voice Wake and push-to-talk](/platforms/mac/voicewake#requirements) |
| ------------------------------------------------ | ---------------------- | -------------------------------------------------------------------- |
| **2026.10.10** and later, and builds from `main` | macOS 26.2 (Tahoe)     | macOS 26.2                                                           |
| **2026.10.3** through **2026.10.9**              | macOS 15.0             | macOS 26                                                             |

On older Macs, install the CLI and Gateway with the
[installer script](/install#recommended-installer-script). They need a
[supported Node version](/install/node); official Node 24 and Node 26 binaries
support macOS 13.5 or later.

## Download

Download the **2026.10.3** release (minimum: macOS 15.0):

| Your Mac                              | Installer                                                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Apple Silicon                         | [Apple Silicon DMG](https://github.com/openclaw/openclaw/releases/download/v2026.10.3/OpenClaw-2026.10.3-arm64.dmg) |
| Intel                                 | [Intel DMG](https://github.com/openclaw/openclaw/releases/download/v2026.10.3/OpenClaw-2026.10.3-x86_64.dmg)        |
| Either architecture, or you're unsure | [Universal DMG](https://github.com/openclaw/openclaw/releases/download/v2026.10.3/OpenClaw-2026.10.3.dmg)           |

**2026.10.9** is the last release that supports macOS 15.0. For newer builds or ZIP
archives, see [OpenClaw GitHub releases](https://github.com/openclaw/openclaw/releases).
If the newest release has no macOS app, use the newest one that does, or build
from source with
[macOS dev setup](https://github.com/openclaw/openclaw/blob/main/contributing/platforms/mac/dev-setup.md).

If the app reports **OpenClaw app update required**, it is too old to read your
local state. Choose **Open Downloads** and install a compatible app, or wait for
one. Keep your state and credentials; the older app cannot downgrade them.

## First run

Install and launch **OpenClaw.app**. On a fresh installation, it starts a Gateway
on **This Mac** and opens onboarding in the dashboard, which connects your AI and
guides memory import, channels, and permissions. It never joins a discovered
Gateway automatically. Choose **Set up manually** for native setup, which also
opens if automatic setup fails.

Automatic setup keeps a model you already configured. Otherwise it uses the first
connection that answers a live test, in this order: saved OpenClaw auth profiles,
a stored Codex login, a Claude CLI login, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
then local models in Llama, Ollama, LM Studio, or llama.cpp. If none works, it
installs or enables the Codex plugin and uses its login or asks you to sign in
with ChatGPT.

When setup reuses Codex, the card says **Using your existing Codex login ·
sessions shared with Codex**. OpenClaw does not copy the tokens from `CODEX_HOME`
(or `~/.codex`). Choose **Use a separate login** for an isolated one. See
[Codex login and isolation](/start/onboarding#codex-login-and-isolation).

To add another Gateway, open **Connection… → Gateways → Add Gateway**, or choose
**Get the apps → Open in Mac app** on its website. See
[browser sign-in](/platforms/mac/remote#connect-with-your-browser).

## Settings

Choose **Settings…** from the menu bar or press Cmd-, to open Dashboard settings.
These pages appear only in the app's embedded Dashboard:

- **This Mac**: app preferences, capabilities, browser login import, cookie sync,
  and [permissions](/platforms/mac/permissions)
- **Talk → This Mac**: voice controls
- **Updates → This Mac**: app updates
- **Notifications**: the app's native notification permission

**This Mac → Capabilities → Desktop sharing** is on by default. It shows this Mac's
Screen Sharing service under **Navigate → Systems**. Enable Screen Sharing in
**System Settings → General → Sharing** and approve the node's desktop capability.
See [paired node desktops](/gateway/config-browser-ui-desktop#paired-node-desktops).

## Connection

**Connection…** opens a native window that works even when the Gateway is
unreachable:

- **Connection**: local Gateway status, remote/SSH options, Tailscale, and
  discovery. If the app-managed Gateway needs attention, it offers **Install
  Gateway**, **Update Gateway**, **Repair Gateway**, or **Set Up Gateway**.
- **Gateways**: saved Gateway profiles.
- **About**: version and build information, with **Copy Build Info**.
- **Debug**: appears after you turn on **This Mac → Developer**, which also enables
  **Inspect Element** in the Dashboard.

## Updates

Open **Dashboard → Settings → Updates → This Mac** to turn automatic updates on or
off or **Check for Updates…**. Updates are unavailable while a named app profile is
active.

The dashboard update card names what it will update:

- **Update Mac app + Gateway**: the app owns the local Gateway. The app updates
  first, then updates and restarts its Gateway.
- **Update Gateway**: you use a remote Gateway or one you manage yourself. Only
  that Gateway is updated.

A failed update offers retry and the [update guide](/install/updating). Repair never
downgrades a newer Gateway or overrides an `extended-stable` channel pin.

If the app and Gateway use different protocol versions, an alert says which side
needs updating: run `openclaw update` on an older Gateway host, or
[install a newer app](#download). Different release numbers alone are fine.

App updates follow the Gateway's `update.channel`. `beta` and `dev` get beta app
builds, `extended-stable` gets only extended-stable app releases, and any other
value gets stable builds.

## Open dashboard links

A saved Gateway added with [browser sign-in](/platforms/mac/remote#connect-with-your-browser)
opens its dashboard already signed in. Use **Reconnect** in
**Connection… → Gateways** to renew an expired session.

For a remote Gateway with trusted-proxy authentication, the dashboard opens at
HTTPS `gateway.publicOrigin`; with Tailscale identity, at its Tailscale Serve
address. Gateways without a personal sign-in use the shared owner profile.

The account card at the bottom-left shows the current Gateway and unresolved
outgoing messages. Use it to switch Gateways or open one in another window
(Command-click or Control-click).

External links open as a **Mac tab** in the chat side panel's **Browser** tab,
next to the **Agent browser tabs** that the Gateway controls. Links in Settings
open in the default browser.

- Right-click a link for **Open in Browser Panel**, **Open in Default Browser**, or
  **Copy Link**.
- **Annotate** and **Inspect** share a snapshot of a Mac tab with the agent.
  Navigating away discards it.
- Press **⌘F** or **Ctrl+F** in a Mac tab to find text.

## Import browser logins

Choose **Import browser logins** in **Dashboard → Settings → This Mac → Browser** and pick a Chrome-family profile. macOS or Touch ID may ask for access. Only cookies are copied, into an isolated managed profile; passwords never leave the source browser. Import works in Local mode only, and switching modes does not remove copied cookies. See [Browser](/cli/browser) for details and the `browser.allowSystemProfileImport` gate.

## Sync cookies to a remote computer

When your Gateway and agent browser run on a **separate computer**, cookie sync keeps that browser signed in to sites you choose. It is **off by default** and needs remote mode and an external CLI on this Mac.

In **Dashboard → Settings → This Mac → Browser**, turn on cookie sync, add sites to the **Domains** allowlist (for example `github.com` and `accounts.google.com`), and set the **Target profile** on the remote Gateway (`imported` by default). An empty allowlist syncs nothing.

The app runs [`openclaw browser cookie-sync --watch`](/cli/browser#cookie-sync-to-a-remote-gateway). Cookies are decrypted on this Mac (one Keychain or Touch ID prompt per session) and sent over the Gateway connection. Values are never logged. Some Google sessions are tied to this Mac and may still ask you to sign in again; for those sites, use the [browser node proxy](/cli/browser#remote-browser-control-node-host-proxy).

## Choose a Gateway mode

| Mode   | Use it when                                                                    | Detail page                                        |
| ------ | ------------------------------------------------------------------------------ | -------------------------------------------------- |
| Local  | This Mac should run the Gateway.                                               | [Gateway on macOS](/platforms/mac/bundled-gateway) |
| Remote | Another host runs the Gateway; this Mac controls it over SSH, LAN, or Tailnet. | [Remote control](/platforms/mac/remote)            |

## What the app owns

The app runs one Mac node that combines the widget panel, camera and screen
capture, notifications, location, and computer control with the CLI node host's
system, browser, plugin, skill, and MCP commands. Approved commands run with the
app's macOS permissions.

For `system.run`, the app adds tool folders such as Homebrew and `~/.local/bin` to
`PATH` without loading shell startup files. Relaunch the app after changing tool
folders. Requests cannot override `PATH`.

## macOS detail pages

- [Keep state out of cloud-synced folders](/platforms/mac/bundled-gateway#state-directory-on-macos)
- [Debug app connectivity](/platforms/mac/bundled-gateway#debug-app-connectivity)
- [Permissions and signing/TCC issues](/platforms/mac/permissions)
- [Active computer presence](/nodes/presence)
- [Menu bar](/platforms/mac/menu-bar) and [health checks](/platforms/mac/health)
- [WebChat](/platforms/mac/webchat)
- [Voice wake and push-to-talk](/platforms/mac/voicewake)
- [Widget panel](/platforms/mac/canvas)
- [Peekaboo bridge](/platforms/mac/peekaboo)
- [macOS IPC](/platforms/mac/xpc)
- [macOS logging](/platforms/mac/logging)
- [Skills in the macOS app](/platforms/mac/skills)

## Related

- [Apple client timeouts](/platforms/apple-timeouts)
- [Platforms](/platforms)
- [Onboarding](/start/onboarding)
- [Gateway](/gateway)
- [Exec approvals](/tools/exec-approvals)
