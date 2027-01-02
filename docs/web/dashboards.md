---
summary: "Session dashboards: agent-built widgets, boards, tabs, and flexible task layouts"
read_when:
  - Using or explaining session dashboards in the Control UI
  - Deciding what agents can do on a board and what needs an operator grant
title: "Session Dashboards"
---

Every thread in the Control UI can have a **dashboard**: a grid of live widgets
that your agent builds for you. There is nothing to set up.

Choose **Dashboard** in the side panel to open the current thread's board. The
first pinned widget also opens it, unless a plugin pinned its own full-page
board. The board survives `/new` and `/reset`.

On iPhone, tap the chat title and choose **Dashboard**. A plugin panel can make
this shortcut available before you pin a widget if the Gateway advertises
`control-ui-dashboard-panels`. With older Gateways or a custom Control UI,
the shortcut still opens saved boards. On Android,
open **Chat actions → Dashboard**, then use **+** to choose a panel.

## Find your dashboards

Open `/dashboards` to browse threads that have dashboards. Search by thread or
author, filter by author, and sort by recent activity or title. Select a card to
open its thread. If the list fails to refresh, choose **Retry**.

You see the same boards on every device that connects to the Gateway. Your layout
choices stay in the browser.

## Arrange your task

| Control                                                   | Effect                                                                 |
| --------------------------------------------------------- | ---------------------------------------------------------------------- |
| **Swap** (task toolbar)                                   | Exchange the main view and the active side-panel tab.                  |
| **Layout** (task toolbar)                                 | Move the side panel left, right, or below. Drag the divider to resize. |
| **Focus** (task toolbar)                                  | Give the main view the full area.                                      |
| **Expand** (beside **×**), or click the **Dashboard** tab | Give the side-panel tab the full area.                                 |
| **Restore split**                                         | Return to the earlier layout.                                          |

These controls keep your chat draft and widget state. Reloading the page restarts
widgets. Closing the Dashboard tab does not delete the board; reopen it from the
panel's **+** menu.

**Set the opening view.** Choose **Layout → Use current view as default** in the task
menu to open this session with the current dashboard view, for everyone. A person's own
**Focus** or **Restore split** choice takes precedence. A link with
`?dashboard=expanded` opens the dashboard fullscreen for that visit only.

To open the session in Chat by default again, close the Dashboard panel. In the
session menu, choose **View → Open in Chat by default** on desktop or
**Advanced → Open in Chat by default** on a phone. This changes the opening view
for everyone and keeps the saved dashboard layout. Closing the panel alone only
changes your view.

## Build a dashboard by asking

For text, metrics, tables, charts, or links, ask for a **native report**. The agent
updates its data when you ask. For custom interaction, ask for an HTML widget. See
[Native dashboard reports](/tools/show-widget#native-dashboard-reports).

Watch Patrick Erichsen build an OpenClaw 2.0 release dashboard from one prompt:

<iframe
  style={{ width: "100%", height: "auto", aspectRatio: "16 / 9", border: 0, borderRadius: "8px" }}
  src="https://www.youtube-nocookie.com/embed/gHyBueWideg"
  title="Build an OpenClaw Dashboard with One Prompt"
  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
  referrerPolicy="strict-origin-when-cross-origin"
  allowFullScreen
></iframe>

Ask your agent for what you want to see:

> Create a widget named revenue-graph: an interactive bar chart of monthly
> revenue. Add "Bars" and "Trend" buttons that switch views. Pin it to my
> dashboard.

The agent shows an HTML widget in chat first. To pin it yourself, hover over it and
choose **Pin to dashboard**. Widgets have stable names, so you can later ask "update
revenue-graph with June's numbers".

## The board

- **Move and resize.** Drag widgets by their handle. Resize by handle, or pick a size
  in the widget menu. On narrow boards, widgets stack at full width.
- **Height.** HTML widgets fit their content. Resizing fixes the height; choose **Auto
  height** to undo that.
- **Tabs.** A board can have several tabs, each with its own layout. Tabs that do not
  fit are under **More dashboard tabs**.
- **Full-width widgets.** When a tab has one full-width widget, its controls move to the
  task toolbar's **…** menu. In the iPhone and iPad app, they stay in the widget bar.

If a change fails, the board shows the error. Retry from the widget menu.

### What your agent can do

Your agent can do the same with its tools. Ask, for example, "show the finance tab and
expand the dashboard".

| Tool call                                             | Effect                                                                                                                         |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `show_widget`                                         | Create or refresh a report or HTML widget. To update one, use `pin: true`, the same `name`, and new `widget_code` or `report`. |
| `dashboard`                                           | Add plugin widgets; move, resize, and remove widgets; manage tabs.                                                             |
| `dashboard` with `action: "focus_tab"`                | Show a tab.                                                                                                                    |
| `dashboard` with `action: "set_presentation"`         | Show the dashboard now, with `presentation: "split"` or `"expanded"`.                                                          |
| `dashboard` with `action: "set_default_presentation"` | Set the opening view for everyone. `action: "read"` returns it as `defaultPresentation` (`"split"` when unset).                |

`focus_tab` and `set_presentation` need an open Control UI. Without one, they return
`UNAVAILABLE`.

To replace a widget with a different kind, remove it first. API clients can save the
opening view with `sessions.patch`: `boardFace: "dashboard"` and `boardPresentation`.
Set `boardPresentation: null` to restore the default.

A plugin can pin its own full-page board with `board.widget.put`,
`placement: { size: "full" }`, and `presentation: "full-bleed"`. Alone on its tab, it
fills the dashboard beside chat. In the iPhone and iPad app, it fills the space below
its widget bar unless someone picked another size.

## Show a website fullscreen

Ask your agent:

> Put <https://status.example.com> on this dashboard, expand it to fill the task,
> and pin this session in the sidebar as Status.

The built-in **Website** widget loads the live site in your browser. It uses the
site's own sign-in and your browser's cookie policy. The site gets no Gateway access.

The agent creates it with the `dashboard` tool:

```json
{
  "action": "widget_put",
  "name": "status",
  "title": "Status",
  "pluginKind": "session:website",
  "props": { "url": "https://status.example.com" },
  "size": "full"
}
```

URLs must use HTTPS, contain no username or password, and be at most 2048 characters.
The Control UI and Gateway hostnames are refused, on any port.

Some websites refuse embedding or need a separate tab for sign-in. If the frame stays
blank, use **Open website**.

## Share a browser dashboard with your agent

Ask for a **Browser dashboard** when you want your agent to read and use the same page
that you see:

> Open this HTTP status app as a fullscreen dashboard. Pin this session as
> Service Status, and use that same page when I ask you to change its filters.

The page runs in a browser that OpenClaw manages, so HTTP apps work too. It does not
have the cookies from your phone or laptop. To show the browser beside chat without
saving a widget, use the
[Browser side panel](/web/control-ui/panels#browser-panel).

The agent creates the widget through `dashboard`:

```json
{
  "action": "widget_put",
  "name": "service-status",
  "title": "Service Status",
  "pluginKind": "browser:dashboard",
  "props": { "url": "http://status.example.com" },
  "size": "full"
}
```

It then uses the `browser` tool with the widget name. `act` and `navigate` accept the
same `dashboard` value:

```json
{ "action": "snapshot", "dashboard": "service-status", "refs": "aria" }
```

The browser tab stays open when you hide the dashboard. Use **Stop browser** to release
it and **Resume browser** to open it again. Resume loads the saved URL; unsaved page
state is lost. Agents use `browser` with `action: "close"` or `"open"`. Removing the
widget closes the tab.

### Session writer access

| Who                                                                                           | Browser used                                                                                               |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Administrators                                                                                | The `openclaw` managed profile and its sign-ins. Set `props.profile` to use another local managed profile. |
| Other session writers (`operator.write`, or `operator.sessions.write` for their own sessions) | A **Session browser** with its own cookies and storage, for that session and widget.                       |

Attached personal browsers, node browsers, and remote profiles are not supported.

A Session browser supports navigation, inspection, screenshots, and interaction. It has
no profile management, file transfers, or cookie administration. It closes when you
reset or delete the session, remove the widget, or restart the Gateway. The Gateway
keeps at most 64; remove unused browser widgets if you reach the limit.

A Session browser is not a sandbox. It isolates only this dashboard, not the agent's other
browser tools. Sessions that require a sandbox or have a locked model cannot use a Session browser.

## What widgets are allowed to do

HTML widgets run in a sandbox. Widgets that only render need no approval and have no
network access. A widget that needs more must declare it:

- **Network** (`net`): fetch data from the HTTPS origins it declares.
- **Gateway data** (`data`): read-only feeds such as sessions, usage, or cron status.
  The widget never gets your token.
- **Automation** (`actions`): run a specific cron job.
- **Prompt** (`prompt`): send messages into your thread without asking on each click.

Plugins can add their own feeds and actions.

The [session permission mode](/gateway/permission-modes) decides what happens:

| Mode            | Result                                                          |
| --------------- | --------------------------------------------------------------- |
| **Full access** | Granted at once.                                                |
| **Auto-review** | An AI reviewer decides. Anything it does not allow is rejected. |
| **Ask me**      | You see an **Allow** / **Reject** card.                         |
| **Read only**   | Rejected.                                                       |

Without a session mode, the configured exec approval policy applies. Changing a widget's
HTML needs a new decision.

Your agent is told quietly about your widget interactions, such as filters you clicked.

## MCP apps on the board

You can pin interactive MCP apps from chat like any widget. They have no access to
server tools until you grant it.

<a id="a2ui-widgets" />
<a id="retired-widget-formats" />

## Retired Workspaces

<Warning>
Before you run `openclaw doctor --fix`, save any documents, data, and widget assets from the retired Workspaces plugin. Doctor deletes its files under `<stateDir>/workspaces`. They are not converted to dashboards.
</Warning>

A2UI widgets are also retired. Doctor backs up the agent database and then deletes them.
Ask your agent to recreate them as [HTML widgets](/tools/show-widget). See
[migration repairs](/gateway/doctor/config-migrations#retired-a2ui-widgets).

## Good to know

- Resetting a thread that has a board asks for confirmation and keeps the board.
- Deleting a thread deletes its board.
- For the security design, see
  [Dashboard Architecture](https://github.com/openclaw/openclaw/blob/main/contributing/web/dashboard-architecture.md).

## Related

- [Show widget tool](/tools/show-widget)
- [Control UI](/web/control-ui)
- [Browser tool](/tools/browser-control)
