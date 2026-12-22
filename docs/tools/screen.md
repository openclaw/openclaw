---
summary: "Let an agent arrange the connected Control UI"
title: "Screen"
sidebarTitle: "Screen"
read_when:
  - You want an agent to split, focus, close, or navigate Control UI panes
  - You want an agent to show or hide the sidebar, terminal, or browser panels
  - You need the ui.command capability and requester routing contract
---

The `screen` tool lets an agent arrange the browser-based Control UI. It is a
typed layout and navigation surface, not screenshot capture or browser
automation.

The full tool is exposed when the originating client advertises the
`ui-commands` capability. Compatible iOS and Android builds advertise
`ui-desktop-commands` for the narrower desktop presentation surface described
below. The selected person's requesting Control UI must still be
connected when the tool runs; otherwise the Gateway returns `UNAVAILABLE`.

A client advertises `ui-commands` in the `caps` array it sends during the
Gateway connect handshake (see
[Gateway protocol](/gateway/protocol/rpc-methods#rpc-method-families)). The
bundled Control UI advertises it already, so there is nothing to turn on there.
A client that advertises neither capability is never offered `screen`, so the tool is
absent rather than failing at call time.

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

`github_identity_settings` opens the current agent's **Tools** settings in the
requesting browser so the operator can reconnect GitHub. It requires the
`ui-agent-github-settings` client capability. Authorization stays in the existing
Control UI flow; no credentials or authorization codes enter model context.
After reconnecting, the agent can check `github_identity_status` again. When the
client or tool policy does not support this action, open **Settings → Agents →
Tools** manually.

Every action accepts optional `user`, the person's verified `requester_profile.id`
from the Control UI message's conversation context. When several people have
steered the turn, `user` is required; the agent chooses the person who asked or
asks them if it is unclear.

For a native application running on an attached environment, use `desktop_show`
with its `environmentId`. For a web application, open a portal for the server's
port, then use `portal_show` with the returned `portalId`. The selected view opens
in that conversation's side panel, only while the person is viewing that
conversation. Session-targeted panel commands never navigate: if the person has
moved to another conversation or page, the command is ignored rather than
replayed when they return. Use `navigate` only when the person asks to switch
conversations. Hiding a view does not stop its application, close the portal, or
release the environment.

Panel show actions accept `expanded: true` to fill the conversation pane and
`expanded: false` to restore split view. Expansion keeps the selected panel, its
tabs, and its dock. For desktop and portal presentation changes, omit `dock` to
retain the existing dock; showing either panel without `expanded` still defaults
to the right sidebar.

```json
{ "action": "browser_show", "expanded": true }
```

The desktop panel and computer tools address the same environment. `screen`
only presents it; computer tools perform clicks, typing, and screenshots.

An environment can appear before provisioning finishes. Desktop shows startup
progress and connects when that exact machine becomes available. `portal_show`
can take `environmentId` while its application is starting; replace it with the
application's `portalId` when ready. A pending Portal never opens another
application from the portal list.

A successful command returns `{ "ok": true }` after the Gateway sends
the typed `ui.command` event to the requesting browser.

## Native desktop presentation

Native clients that advertise `ui-desktop-commands` expose only `desktop_show`
and `desktop_hide`. This requires a compatible app build as well as Gateway
support. A show command requires the exact `environmentId` source ID:

```json
{ "action": "desktop_show", "environmentId": "gateway" }
```

Use `node:<nodeId>` for a paired Mac, Windows, or Linux node, and the observed
cloud environment ID for an attached desktop. The native shell presents its
existing view-only desktop viewer. The human chooses **Take control** explicitly.
This route is for requests to see a desktop; it does not create or answer a
required-action question. A dispatched command confirms delivery to the requesting
connection, not that authentication or the first visible image has completed.

The command is consumed only by the requesting foreground conversation on the
current Gateway connection. Session changes, backgrounding, and reconnects do
not replay it. Desktop authentication, pairing, provider setup, OS permissions,
and Android's refusal of fingerprint-pinned embedded pages remain unchanged.

## Routing and security

Commands change only the selected person's requesting Control UI connection. Other
people's dashboards and your other tabs keep their current view. `sessionKey`
chooses the target session; it does not choose the recipient. Panel commands
leave the foreground conversation and page unchanged; navigation is a separate
action.

The Gateway captures the browser target when it accepts the message and keeps
it with queued turns and worker execution. If that browser disconnects or the
turn has no Control UI target, the command fails with `UNAVAILABLE`. Ask again
from the open Control UI; the command never falls back to a broadcast.

People with matching permissions can steer the same turn. Each participant
keeps their own captured browser target; `user` can select only the turn's owner
or an accepted participant. A queued or rejected steer does not add a participant.
If the selected person's access has changed, they must ask again.

Standalone RPC and MCP callers that previously used `ui.command` to broadcast
must invoke it from a requesting Control UI connection or an agent turn started
there. Without that browser target, they now receive `UNAVAILABLE`, even if
other dashboards are connected. This intentionally replaces the legacy
broadcast contract.

The Gateway RPC requires `operator.write`. The tool can change presentation
state only: it cannot read pixels, take screenshots, click arbitrary page
content, or bypass the permissions of the selected session and operator
panels.

## Related

- [Control UI](/web/control-ui)
- [Gateway protocol](/gateway/protocol/rpc-methods#rpc-method-families)
- [Browser tool](/tools/browser)
