---
doc-schema-version: 1
summary: "Browser-based control UI for the Gateway (chat, activity, nodes, config)"
read_when:
  - You want to operate the Gateway from a browser
  - You want Tailnet access without SSH tunnels
title: "Control UI"
sidebarTitle: "Control UI"
---

The Control UI is a **Vite + Solid** single-page app served by the Gateway. It
speaks directly to the Gateway WebSocket on the same port.

## Open it

If the Gateway runs on the same computer, open
[http://127.0.0.1:18789/](http://127.0.0.1:18789/) (or
[http://localhost:18789/](http://localhost:18789/)). If the page does not load,
start the Gateway first: `openclaw gateway`.

<Note>
On native Windows LAN binds, Windows Firewall or organization-managed Group Policy can still block the advertised LAN URL even when `127.0.0.1` works on the Gateway host. Run `openclaw gateway status --deep` on the Windows host; it reports likely-blocked ports, profile mismatches, and local firewall rules that policy may ignore.
</Note>

The browser authenticates during the WebSocket handshake with one of:

- the configured shared secret in `connect.params.auth.token` or
  `connect.params.auth.password`; `gateway.auth.mode` selects the configured
  value (`gateway.auth.token` or `gateway.auth.password`)
- Tailscale Serve identity headers when `gateway.auth.allowTailscale: true`
- trusted-proxy identity headers when `gateway.auth.mode: "trusted-proxy"`

Paste the token or password into **Gateway secret**. A new browser also needs a
one-time device pairing. See
[Sign in with the Gateway secret](/web/control-ui/connect-and-pair#sign-in-with-the-gateway-secret)
and [Device pairing](/web/control-ui/connect-and-pair#device-pairing-first-connection).
Running the Gateway in Docker? See
[Using the Control UI browser](/install/docker#using-the-control-ui-browser).

## Gateway health notifications

Admins can open **Notifications → System** to check the running Gateway. A
[Node.js security recommendation](/install/node#check-your-version) is advisory:
it does not block updates and does not apply to Bun. Other alerts cover plugin
failures, unavailable channel credentials or message intake, exhausted reconnect
attempts, and a failed configuration file watcher. Turning off automatic reload
does not itself trigger an alert.

The Gateway reports overload after at least a minute of continuous event loop
pressure. Disk alerts apply to the volume holding Gateway state, not every mounted
disk. They appear below 5% free or 1 GiB, whichever is smaller, and clear at
7.5% free or 1.5 GiB, whichever is smaller. Allow a minute for a disk recovery
check with the Control UI visible.

Expand an alert to see the next step. When regular chat is available,
**Investigate** opens a new chat with a draft requesting read-only checks, and
**Plan a fix** drafts a request for a repair plan. Review or edit the draft before
sending it. Neither action sends a message or approves a change. Alerts clear
independently as the Gateway reports recovery.

## Serving settings

| Key                                        | Type    | Default              | Description                                                                                                                             |
| ------------------------------------------ | ------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `gateway.controlUi.enabled`                | boolean | `true`               | Serve dashboard pages and assets. Hot-applies: disabling stops serving the UI while bots and existing Gateway connections keep running. |
| `gateway.controlUi.basePath`               | string  | none (served at `/`) | URL prefix such as `/openclaw`. Changing it requires a Gateway restart.                                                                 |
| `gateway.controlUi.root`                   | string  | `dist/control-ui`    | Filesystem root for UI assets. Changing it requires a Gateway restart.                                                                  |
| `gateway.controlUi.experimental.templates` | boolean | `true`               | `false` hides [Templates](/web/control-ui/settings#templates) discovery and direct visits to its pages.                                 |

For other `gateway.controlUi.*` keys, see the
[configuration reference](/gateway/configuration-reference).

### Read-only configuration

When the Gateway starts with `OPENCLAW_CONFIG_READONLY=1` or
`OPENCLAW_NIX_MODE=1`, the Control UI shows **Gateway configuration is
read-only.** You can inspect configuration, but the Gateway refuses changes to
`openclaw.json`. **Dismiss** hides the banner in this browser for this Gateway
until the notice changes; it does not enable writes.

To replace the banner's instructions, set `OPENCLAW_CONFIG_READONLY_NOTICE` in
the Gateway's startup environment. End the plain-text notice with a space and an
absolute HTTP or HTTPS URL to add a **Learn more** link, for example
`Edit the deployment manifest and redeploy. https://example.org/gateway`.

## Browser requirements

Use Safari 26.2 or later on macOS 26.2, iOS 26.2, or iPadOS 26.2 or later, or
Chrome or Firefox released within the last six months (Chrome 147+ and Firefox
150+ in October 2026). Embedded web views need the same browser capabilities.

Browsers missing required features show an update screen before the dashboard
starts. In the native apps, **Open in browser** opens the current page in your
default browser. If that browser also shows the update screen, update the
browser or operating system.

## Pages

- <a id="device-pairing-first-connection" /><a id="insecure-http" /><a id="blank-control-ui-page" />[Connect and pair](/web/control-ui/connect-and-pair): sign in, pair a browser or phone, reach the UI over Tailscale or plain HTTP, and fix a blank page.
- <a id="command-palette-file-attachments" />[Sessions and sidebar](/web/control-ui/sessions-and-sidebar): sidebar, agent selector, session menus, command palette, the New session page, and the Systems workspace.
- [Chat](/web/control-ui/chat): composer, transcript rendering, run activity, rewind and fork, Talk, and hosted embeds.
- <a id="download-files" />[Panels and docks](/web/control-ui/panels): Details, Subagents, Processes, Files, Ask OpenClaw, the Home dock, the operator terminal, desktop, and the browser panel.
- [Settings](/web/control-ui/settings): identity, appearance, models, plugins, skills, devices, configuration, logs, updates, MCP, and meetings.
- [Offline and reconnect](/web/control-ui/offline-and-reconnect): what survives a dropped connection or Gateway restart.
- [Security model](/web/control-ui/security-model): connection permissions, content security policy, media route auth, and approval links.
- [Build and develop](/web/control-ui/development): build the UI and run the dev server against a Gateway.

Automations and Usage are covered in
[Managing automations](/automation/cron-jobs/managing-jobs#control-ui-automations-page)
and [Usage tracking](/concepts/usage-tracking#control-ui-usage-page).

<a id="feedback-and-bug-reports" />

## Feedback and support

To suggest a feature, open **Help** in the sidebar account menu and choose
**Suggest a feature**. The public GitHub form opens with only the title filled
in; OpenClaw does not submit it.

For setup help, use [official support](https://community.openclaw.ai/). For
security concerns, use
[private security reporting](https://github.com/openclaw/openclaw/security/policy).

## Related

- [Dashboard](/web/dashboard): open the dashboard and fix authentication
- [Health checks](/gateway/health): Gateway health monitoring
- [TUI](/web/tui): terminal user interface
- [WebChat](/web/webchat): browser-based chat interface
- [Codex session catalog and supervision](/plugins/codex-supervision): the Native Session Discovery settings surface
