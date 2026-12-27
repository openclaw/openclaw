---
name: openwork-mcp-integration
description: When wiring OpenWork into OpenClaw or another MCP client, pick local openwork-ui-mcp vs the cloud OAuth MCP, connect, and probe-verify.
---

# OpenWork MCP Integration

Goal: OpenWork capabilities reachable from OpenClaw (or another MCP client) through a verified MCP connection, using the simplest option that fits the request. Success = `openclaw mcp doctor <name> --probe` passes and the server's tools appear on the next turn.

## Choose the existing server before building anything

OpenWork (different-ai/openwork, built on OpenCode) already ships MCP surfaces; do not fork or hand-wrap a custom MCP server for them. Core outside `ee/` is MIT.

- **Local desktop control, no account:** the desktop app exposes a local bridge (default `http://127.0.0.1:52431`); the npm package `openwork-ui-mcp` wraps it as a stdio MCP server. Tools: `ui_status`, `ui_snapshot`, `ui_list_actions`, `ui_execute_action`. Actions include `session.list_sessions`, `session.read`, `session.send` (headless, without changing the visible UI) and `composer.set_text`/`composer.send`. Requirement: OpenWork desktop runs on the same host as the MCP process. Prefer this for "control my local OpenWork" requests.
- **Team skills/connectors in any agent:** remote MCP `https://api.openworklabs.com/mcp/agent` (Streamable HTTP, OAuth sign-in, free plan up to 5 users). Tools: `search_capabilities`, `execute_capability`, `list_skills`, `get_skill`. Needs an OpenWork account; choose this only when shared org capabilities are the point.
- **Self-hosted org control plane:** Den (`ee/`, source-available; free up to 5 users, otherwise subscription). A separate server-API "OpenWork Cloud MCP" package was documented as coming soon — re-check the docs before promising it.

## Connect to OpenClaw

Follow `docs/tools/mcp.md` in the serving installation for current behavior. Typical commands:

```bash
# local stdio
openclaw mcp add openwork-ui --command npx --arg -y --arg openwork-ui-mcp
# OpenWork on another host: run the MCP there over SSH stdio
openclaw mcp add openwork-ui --command ssh --arg user@openwork-host --arg npx --arg -y --arg openwork-ui-mcp
# remote OAuth
openclaw mcp add openwork --url https://api.openworklabs.com/mcp/agent --transport streamable-http
```

### OpenWork on a different host

The UI bridge is loopback-only and token-authenticated, and `openwork-ui-mcp` is a thin stdio→HTTP proxy: it must run on the host where the OpenWork **desktop app** runs. Headless `openwork-server`/web alone does not expose this bridge; the remote host needs the desktop app (GUI or virtual display). Prefer SSH stdio as above: the MCP process runs remotely, reads that host's discovery file, and no bridge port is exposed to the LAN. Requires SSH key auth from the Gateway host and Node/npx on the OpenWork host; verify with `openclaw mcp doctor <name> --probe` plus `ui_status`.

Bridge discovery (`packages/openwork-ui-mcp/index.mjs`): reads `openwork-ui-control.json` (`baseUrl` + `token`) from the app config dir (`~/.config/com.differentai.openwork/` on Linux). The env var `OPENWORK_UI_CONTROL_DISCOVERY` overrides the file path, so an alternative is a persistent `ssh -L` tunnel of the bridge port plus a local discovery file pointing at the tunnel. Keep the bridge token out of config literals and chat. Do not expose the bridge or an HTTP MCP wrapper on the LAN without authentication.

- Config writes go through the Gateway with owner approval; do not bypass approvals.
- OAuth sign-in is owner-only in a direct chat: `openclaw mcp login <name>` or the agent-initiated sign-in button; after sign-in the user sends another message to refresh tools.
- Saving a definition (or `mcp status` showing `authorized`) proves nothing about reachability. Verify with an actual call: `tool_search` for the server's tools, then invoke one cheap tool and read the payload. For the local server, `ui_status` must additionally report the bridge connected (desktop app running).
- `mcp doctor <name> --probe` and `mcp probe` need exclusive offline state ownership: while the Gateway runs they fail with "Cannot admit mcp.probe for MCP credentials and configuration … This command is offline-only", which says nothing about the server. Plain `openclaw mcp doctor <name>` and `openclaw mcp status` work while it runs and report `authorized`/`ok`.
- An OAuth sign-in that was abandoned before the browser consent leaves credentials bound to a placeholder; the callback then warns `Authorization server mismatch … "discoveryState was not available on the callback leg"` and the server stays unauthorized. One fully completed sign-in replaces them (log: `MCP OAuth credentials saved`). Treat such an earlier warning as history once a later call returns data; only reproduce before repairing.

## Read UI control state correctly

`ui_snapshot` status `off` ("Control mode is off") is the idle state, not a permission gate: the app enables control mode automatically when the first action executes (`control-provider.tsx` calls `setEnabled(true)` per execution). Do not hunt settings panels or docs for a control-mode toggle — run a harmless action (navigation or a query action via `ui_execute_action`) and confirm the snapshot status becomes `ready`.

- Actions with `requiresConfirmation` (e.g. `session.delete`, `session.group.remove`) open a native confirm dialog on the OpenWork desktop ("Allow Control Mode to …?") that only the person at that machine can accept; destructive operations need the user present, and `confirmed=true` alone does not skip the dialog.
- `composer.set_text`/`composer.send`/`composer.stop` are focus-bound (they target whichever pane is focused, never a session by id); `composer.send` shows `[disabled]` while that session is mid-turn. To message a specific session without changing the visible UI, use `session.send {sessionId, text}`; to read one, `session.read`.
- The bridge listens on a random loopback port per app launch; the discovery file is authoritative — never hardcode a port from docs or a previous session.

## Keep facts current

This product surface evolves. Before acting on remembered URLs, package names, or tool lists, confirm against the repo (`docs/mcp-ui-control-profile.md`, README) and https://openworklabs.com/connect. If sandbox `exec` cannot reach the web, use the Gateway-side `web_fetch`/`github_read` tools instead of assuming the site is down.
