---
summary: "What the macOS menu bar, Gateways menu, and status icon show"
read_when:
  - Finding an action in the macOS menu bar or Dock menu
  - Reading the menu bar status and badges
title: "Menu bar"
---

The menu bar shows what your agents are doing and gives quick access to chat, sessions,
and Gateways.

**Open Dashboard** and the Gateway windows use the **Web** experience by default. To use
native chat windows, enable **Native experience (Experimental)** under **Dashboard →
Settings → This Mac → App**. See [WebChat](/platforms/mac/webchat). Cmd-N opens a new
session. Shift-Cmd-N opens another window for the frontmost Gateway, and
Shift-Cmd-W closes the focused window.

## What is shown

- **Status row:** current agent work, such as `Main · <activity>` or `Other · <activity>`. When idle, it shows [health](/platforms/mac/health). With several Gateways, it also names the primary one.
- **Context:** a submenu of recent sessions. Each row has token use, age, a preview, thinking and verbose toggles, and reset, compact, and delete actions.
- **Usage:** provider usage and cost, when available. **Today** and the daily chart use the Mac's local time zone.
- **Devices:** paired devices only.
- **Automations:** the number of enabled jobs and up to eight upcoming ones. Manage them in the Dashboard's **Cron Jobs** page.
- **Gateways:** appears with two or more Gateways. Select a row to open that Gateway. Hold Option for **Set as Primary…**.
- **Quick Chat:** opens the [floating composer](/platforms/mac/webchat#quick-chat-bar).
- **Settings…** (Cmd-,): opens Dashboard settings.
- **Connection…:** opens the native Connection window, which works even when the Gateway is unreachable. See [Connection](/platforms/macos#connection).
- **About OpenClaw:** version, build information, links, and **Copy Build Info**.

## Gateways menu

The app's main **Gateways** menu lists the primary Gateway, **This Mac** when it also hosts one, then saved Gateways, with Command-1 through Command-9. Each card shows health, version, endpoint, latency, and open windows. Browser sign-in profiles also show when their session expires.

- Select a card to open that Gateway or bring its window to the front. Hold Option, or press Option-Command with the digit, to open another window.
- **Manage Gateways…** opens **Connection → Gateways**.
- Cards refresh only while the menu is open. **unreachable** shows the last successful contact time.

Right-click the Dock icon for **Open Dashboard**, **Settings…**, and the same Gateway list.

Status dots show the connection of open Dashboard windows: green is connected, red is an error, and gray means no result yet. The checkmark marks the front window's Gateway, which can differ from the **Primary** one.

<a id="state-model" />
<a id="iconstate-enum-swift" />

## Activity badges

The main session always has priority. If it is idle, the icon shows the most recently active other session, with a muted badge. For the other icon states, see [Menu bar icon](/platforms/mac/icon).

| Activity                   | Badge (SF Symbol)                  |
| -------------------------- | ---------------------------------- |
| Running a command (`bash`) | `chevron.left.slash.chevron.right` |
| Reading a file             | `doc`                              |
| Writing a file             | `pencil`                           |
| Editing a file             | `pencil.tip`                       |
| Attaching a file           | `paperclip`                        |
| Other tools and jobs       | `gearshape.fill`                   |

## Debug override

To preview an icon state, turn on **Dashboard → Settings → This Mac → Developer**. Then open **Connection… → Debug → Icon override** and choose `System (auto)`, `Idle`, `Working: main`, or `Working: other`.

## Related

- [macOS app](/platforms/macos)
- [Menu bar icon](/platforms/mac/icon)
- [Usage tracking](/concepts/usage-tracking)
