---
title: "Portals"
summary: "Open an agent's development server in your browser through the Gateway"
read_when:
  - Showing a development server in the Control UI
  - Keeping a local app open in the Control UI across Gateway restarts
  - Expanding a portal or pinning it to the rail
  - Declaring workspace development servers for an agent
  - Troubleshooting portal access or live reload
---

A portal shows a web app that runs on the Gateway host, or on a cloud worker, in your browser. It proxies HTTP and WebSockets, so live reload works. Find portals in **Control UI → Portals**.

## Quick start

Ask the agent, for example "Start the app in a portal." It opens a portal for the app's port and starts the server in the background with `PORT` and `PUBLIC_URL` set.

If the Control UI runs on another machine, [set up remote access](#remote-access) first.

- The server keeps running after the agent replies. Closing the portal does not stop it.
- For a session on a cloud worker, the app runs on the worker. Stopping or replacing the worker closes its portals.
- An open portal does not prove that the app works. Check the page and live reload in your own browser.

## Remote access

| Setup                                                     | What to use                                               |
| --------------------------------------------------------- | --------------------------------------------------------- |
| Browser on the Gateway host                               | Nothing. The local URL works.                             |
| Browser on the same private LAN, Gateway bound to the LAN | Nothing. The returned URL uses the Gateway's LAN address. |
| Browser and Gateway on one tailnet                        | [Tailscale Serve](#managed-private-tailscale-serve)       |
| Your own HTTPS proxy                                      | [Wildcard reverse proxy](#private-wildcard-reverse-proxy) |

A tunnel or proxy that forwards only the Gateway port does not forward portals. Use returned URLs unchanged; replacing the host or port does not work.

### Managed private Tailscale Serve

When OpenClaw manages [Tailscale](/gateway/tailscale) for the Gateway, each portal gets its own private HTTPS port on the same hostname. No setup is needed.

Your tailnet ACLs or grants must allow that port, not only `443`. Portals use Serve, never Funnel, even when the Gateway uses Funnel.

### Private wildcard reverse proxy

Use a separate DNS name for portals, not the Gateway's hostname:

```json5
{
  gateway: {
    portals: {
      ingress: { domain: "preview.example.net", port: 18890 },
    },
  },
}
```

| Key                              | Type   | Description                                                                                   |
| -------------------------------- | ------ | --------------------------------------------------------------------------------------------- |
| `gateway.portals.ingress.domain` | string | Bare DNS suffix, without scheme, `*.`, path or port                                           |
| `gateway.portals.ingress.port`   | number | Local port on `127.0.0.1` that receives portal traffic. Not the app's port or the HTTPS port. |

This takes precedence over Tailscale Serve. Restart the Gateway, then set up your proxy:

1. Resolve `*.preview.example.net` to a private HTTPS address that your browser can reach, with a trusted wildcard certificate.
2. Forward port `443` to `http://127.0.0.1:18890` on the Gateway host. Keep the `Host` header, path, query and WebSocket upgrades. Turn off response buffering.
3. Restrict access to the wildcard name with network rules or an identity-aware proxy. The Gateway's own login does not protect it. Remove identity and credential headers that your proxy adds, so apps cannot read them.
4. Open a portal from the remote browser and check the page, assets and live reload.

OpenClaw does not manage your DNS, certificates or proxy. If the proxy runs on another machine, secure the path to the Gateway host yourself.

### Direct and local listeners

Without either setup, each portal listens on its own port, on the same interfaces as the Gateway. The URL uses the Gateway's LAN address when there is one, otherwise loopback. After a network change, reopen the portal.

If the Gateway uses TLS, portals use the same certificate. With a wildcard certificate, set `gateway.publicOrigin` so the portal has a hostname to use. That name must resolve to the Gateway.

A plain HTTP portal can be shown inside the Control UI only when both use the same scheme and hostname. Otherwise the page offers a new tab.

## Expand a portal and pin it to the rail

**Expand** lets a portal fill the content area. Select **Show all portals** or press `Escape` outside the app to go back.

**Pin** adds it to the rail with your other pinned pages. Drag it to move it, or use its context menu to unpin it. Pins are personal. A pin stays when the portal closes.

To bookmark a portal, use `/portals?portal=<id>` and add `&view=expanded` to expand it. Use the portal ID or its [permanent](#permanent-portals) name. If the name starts with `p` and a digit, put a dot before it (`.p3000`).

## Open a viewer from chat

You need a running portal with a viewer app that has its own file picker.
**Open viewer** opens the app without sending a file or selecting a chat
attachment. The recipient chooses a file on their device. Check the app before
choosing a file. A portal ID can point to a different app later, and the app
controls what happens to the file.

For **Telegram**, configure [Mini App access](/channels/telegram/mini-app).
The portal needs a separate HTTPS origin reachable from your device. In a DM
with the bot, the bot owner can send `/controlui portal p3000` and tap
**Open Portal**. Replace `p3000` with the running portal's ID. Repeat the
command for a fresh button. Don't forward the button or copy its link into a
message.

For **Slack** or **Discord**, use a [URL button](/plugins/message-presentation)
with a credential-free HTTPS Control UI bookmark. Recipients sign in themselves
and need write access to view the portal. Only use an address and portal ID
you can disclose to the channel and its link previews. If buttons aren't
supported, the URL can appear as text. Never use the app's launch URL, a
ticket, or a sign-in link.

This [message command](/cli/message) reports the planned send without sending
anything. Replace the target and example URL with your channel and Control UI
bookmark. Keep any Control UI base path. For Discord, use
`--channel discord --target channel:123` with your channel ID. Remove
`--dry-run` only when you're ready to send.

```bash
openclaw message send --dry-run --channel slack --target channel:C123 \
  --message "Open the viewer and choose a file on your device." \
  --presentation '{"blocks":[{"type":"buttons","buttons":[{"label":"Open viewer","action":{"type":"url","url":"https://control.example.org/portals?portal=p3000&view=expanded"}}]}]}'
```

## Permanent portals

To keep an app on the Gateway host available after restarts, without an agent, declare it in config:

```json5
{
  gateway: {
    portals: {
      permanent: {
        notes: { port: 8080, title: "Notes", description: "Team notes", path: "/" },
      },
    },
  },
}
```

| Field         | Required | Description                                            |
| ------------- | -------- | ------------------------------------------------------ |
| key           | yes      | Stable name: lowercase letters, digits, `-` and `_`.   |
| `port`        | yes      | Loopback TCP port of the app on the Gateway host.      |
| `title`       | no       | Title shown on the Portals page. Defaults to the port. |
| `description` | no       | Operator guidance shown beside the portal.             |
| `path`        | no       | Initial URL path. It must begin with `/`.              |

The port must differ from the Gateway port, the ingress port and other permanent portals. Changes restart the Gateway.

- The portal's name and ID stay the same, but its URL changes on every Gateway start. Pin it, or bookmark `/portals?portal=<name>&view=expanded`.
- If the app is not running, the portal shows a waiting page and retries.
- Closing it revokes its link. It stays closed until you select **Reopen** or the Gateway restarts. To remove it for good, delete the config entry.

## Declare development servers

Commit `.openclaw/portals.json` to the workspace to tell the agent which servers it can start:

```json
{
  "portals": [
    {
      "name": "web",
      "command": "pnpm dev",
      "cwd": ".",
      "port": 3000,
      "title": "App",
      "description": "Use the seeded test account."
    }
  ]
}
```

The Gateway never runs these commands itself.

| Field         | Required | Description                                        |
| ------------- | -------- | -------------------------------------------------- |
| `name`        | yes      | Stable name the agent uses to identify the server. |
| `command`     | yes      | Command the agent starts with background `exec`.   |
| `port`        | yes      | Local TCP port the application listens on.         |
| `cwd`         | no       | Working directory relative to the workspace root.  |
| `title`       | no       | Display title shown on the Portals page.           |
| `description` | no       | Operator guidance shown beside the portal.         |
| `path`        | no       | Initial URL path. It must begin with `/`.          |

## Application contract

- The app must listen on `PORT`, on IPv4 or IPv6 loopback.
- Use `PUBLIC_URL` when the app needs absolute URLs.
- Vite, Next.js and similar servers need no extra settings. `Host` is rewritten to the local address.
- Streaming responses, server-sent events and WebSockets work.

## Availability and configuration

Who can open portals:

- Agents need the `portal` tool. It is in `group:ui` and the `coding` profile, but not in `messaging` or `minimal`. [Tool policy](/gateway/config-tools) applies.
- Sandboxed sessions never get it. It is also blocked for HTTP `POST /tools/invoke`.
- Only the session owner can expose Gateway-host ports. Opening any host port over RPC requires `operator.admin`.
- Other people with write access to a conversation can use `portal` only for a dedicated worker attached to it, not for a shared machine or the Gateway host. Not available when a sandbox is required or the session's model is locked.

To turn portals off:

| Scope             | Setting                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------ |
| All agents        | `tools: { deny: ["portal"] }`                                                                    |
| One agent         | `agents.entries.<agentId>.tools: { deny: ["portal"] }`                                           |
| Permanent portals | Remove `gateway.portals.permanent`. Tool policy does not affect them.                            |
| Everything        | Set the environment variable `OPENCLAW_DISABLE_PORTALS=1` (default off) and restart the Gateway. |

### Attached workers

An agent can attach a temporary [Crabbox](/plugins/reference/crabbox) without moving the session. It runs the app through the Crabbox tool and passes the returned `environmentId` to `portal`. Stopping the attachment closes its apps and portals.

If the worker's node is offline or outdated, reconnect or update it and retry.

### API

| Method                                                               | Use                                                                                                                             |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `portal.open`                                                        | Open a Gateway-host port. Uses the Gateway-wide tool policy.                                                                    |
| `portal.list`                                                        | List portals. Closed permanent portals are under `closedPermanent`.                                                             |
| `portal.session.open`, `portal.session.list`, `portal.session.close` | Portals for a worker attached to a conversation. Pass `sessionKey` and `environmentId`. Need write access to that conversation. |

`publicUrl` is the app's address without a token. `url` includes the token. Callers with read access do not get `url`. Never build a URL from `listenPort`.

`exposure.kind` is `loopback-only` when only the Gateway host can open the URL, or `non-loopback`. `browserReachability` is always `unverified`: the Gateway cannot tell whether your browser can reach it.

Agents can show a portal in the chat side panel with `screen(action="portal_show", portalId="<id>")`. The result says `blocked`, `new-tab-required` or `unverified`. None of these prove that the app rendered.

## Security model

<Warning>
A portal URL with its token is a shareable link. Anyone who has it and can reach the address can use the app, even after the person who opened it loses access. Do not put it in logs, screenshots or `PUBLIC_URL`. Close the portal to revoke it.
</Warning>

- Portals end when you close them, when the session is reset or deleted (for attached workers), when the worker stops, and when the Gateway restarts.
- If the Gateway is bound to a LAN or tailnet address, direct portal ports are open on that network too.
- Each portal has its own origin and serves only the chosen app, never Gateway data. Workers are not exposed to the network.
- The app never sees the portal token or Gateway cookies.
- Your app's cookies get a name prefix that is removed before they reach the app. Code in the browser that reads or writes cookies must allow for this. Cookies it sets without the prefix never reach the app.
- Without wildcard ingress, portals share a hostname, so browser code in one app can read another app's cookies unless they are `HttpOnly`. Use `HttpOnly` for sensitive cookies.
- Apps that set `SameSite=Lax` or `SameSite=Strict` may fail to sign in inside the Control UI. Open them in a new tab.

<a id="limitations" />

## Troubleshooting

### The portal shows a 502 waiting page

The app is not listening on that port, or its worker is disconnected. The page retries by itself. Check the background process, check that the server uses `PORT`, and check that the worker is connected.

### The portal is not reachable from this browser

| Symptom                                 | Fix                                                                                |
| --------------------------------------- | ---------------------------------------------------------------------------------- |
| Loopback URL, but the Gateway is remote | Set up [remote access](#remote-access), or open it on the Gateway host.            |
| Tailscale URL times out                 | Check that your browser is on the tailnet and that ACLs allow the port in the URL. |
| DNS or TLS error on a wildcard URL      | Check the wildcard DNS record and certificate.                                     |
| Unknown host                            | Keep the original `Host` header in your proxy. Reopen the portal if it was closed. |
| Page loads, but live reload fails       | Forward WebSocket upgrades, turn off buffering, and check `PUBLIC_URL`.            |
| New tab works, but the preview does not | Check your proxy's login page, frame policies and browser cookie settings.         |

Then select **Retry**. If the portal's URL changed, restart the app with the new `PUBLIC_URL`.

### A worker session has no portal tool

Update the worker's node. If the session runs on an SSH-based worker, portals are not supported. Move the session back to the Gateway with `sessions.move`.

### Close a portal

Ask the agent to close it, or use the close button in **Control UI → Portals**.

## Related

- [Tailscale](/gateway/tailscale)
- [Remote access](/gateway/remote)
- [Background processes](/gateway/background-process#worker-environments)
- [Cloud workers](/gateway/cloud-workers)
