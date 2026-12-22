---
summary: "Let an agent arrange the connected Control UI"
title: "Screen"
sidebarTitle: "Screen"
read_when:
  - You want an agent to split, focus, close, or navigate Control UI panes
  - You want an agent to show or hide the sidebar, terminal, or browser panels
  - You need to know which clients support the screen tool and whose screen it changes
---

The `screen` tool lets an agent arrange your Control UI: split panes, open panels, or switch
sessions. It cannot take screenshots or click on pages.

It works in the browser-based Control UI without setup. Compatible iOS and Android apps
support only [showing a desktop](#native-desktop-presentation). The Control UI you sent the
message from must still be connected. Otherwise the call fails with `UNAVAILABLE`.

Clients enable the tool with the `ui-commands` or `ui-desktop-commands` capability. See
[Gateway protocol](/gateway/protocol/rpc-methods#rpc-method-families).

## Actions

| Action                            | Effect                                     | Optional inputs                                         |
| --------------------------------- | ------------------------------------------ | ------------------------------------------------------- |
| `split_right`                     | Split the target session pane to the right | `sessionKey` (defaults to the current session)          |
| `split_down`                      | Split the target session pane downward     | `sessionKey` (defaults to the current session)          |
| `close_pane`                      | Close the target session pane              | `sessionKey` (defaults to the current session)          |
| `focus`                           | Focus the target session pane              | `sessionKey` (defaults to the current session)          |
| `navigate`                        | Open the target session                    | `sessionKey` (defaults to the current session)          |
| `sidebar_show` / `sidebar_hide`   | Show or hide the main sidebar              | -                                                       |
| `terminal_show` / `terminal_hide` | Show or hide the operator terminal panel   | `dock` (`bottom` or `right`) when showing               |
| `browser_show` / `browser_hide`   | Show or hide the browser panel             | `dock` (`bottom` or `right`) when showing               |
| `desktop_show` / `desktop_hide`   | Show or hide a remote desktop              | `environmentId`, `sessionKey`, `dock` (default `right`) |
| `portal_show` / `portal_hide`     | Show or hide a web application portal      | `portalId`, `sessionKey`, `dock` (default `right`)      |

`github_identity_settings` opens the agent's **Tools** settings so you can reconnect GitHub.
It needs the `ui-agent-github-settings` client capability. The agent never sees your
credentials. If the action is not available, open **Settings → Agents → Tools** yourself.

Every action accepts `user`, the `requester_profile.id` of the person whose screen should
change. It is required when several people have steered the turn.

To show an application:

- For a native application on an attached environment, use `desktop_show` with its
  `environmentId`.
- For a web application, open a portal for its port, then use `portal_show` with the returned
  `portalId`. While the application is starting, you can pass `environmentId` instead.

The view opens in that conversation's side panel. If you have moved to another conversation,
the command is ignored. Hiding a view does not stop its application.

`expanded: true` makes a panel fill the conversation pane, and `expanded: false` restores the
split view. When you set `expanded`, omit `dock` to keep the panel where it is. Without
`expanded`, `desktop_show` and `portal_show` open on the right unless you set `dock`.

```json
{ "action": "browser_show", "expanded": true }
```

A successful command returns `{ "ok": true }`.

## Native desktop presentation

Native apps that support it offer only `desktop_show` and `desktop_hide`. Showing a desktop
needs its `environmentId`:

```json
{ "action": "desktop_show", "environmentId": "gateway" }
```

Use `gateway` for the Gateway's desktop, `node:<nodeId>` for a paired Mac, Windows, or Linux
node, or the environment ID of a cloud desktop. The desktop opens view-only. To control it,
select **Take control**.

The app must be in the foreground on the conversation that asked. A successful result does not
prove that the desktop image has loaded.

## Routing and security

Commands change only the Control UI connection that sent the message. Other people's
dashboards and your other tabs do not change. `sessionKey` picks the session to act on, not
whose screen changes.

If that browser disconnects, or the turn did not start from a Control UI, the command fails
with `UNAVAILABLE`. Ask again from the open Control UI.

The `ui.command` RPC requires `operator.write`. Call it from a Control UI connection or an
agent turn started there. The tool cannot read the screen, click page content, or bypass
session and panel permissions.

## Related

- [Control UI](/web/control-ui)
- [Gateway protocol](/gateway/protocol/rpc-methods#rpc-method-families)
- [Browser tool](/tools/browser)
