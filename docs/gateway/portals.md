---
title: "Portals"
summary: "Expose agent-run development servers to the operator through the Gateway"
read_when:
  - Showing a development server in the Control UI
  - Keeping a local app open in the Control UI across Gateway restarts
  - Expanding a portal or pinning it to the rail
  - Declaring workspace development servers for an agent
  - Troubleshooting portal access or live reload
---

Portals expose a development server running on the Gateway host or a node-backed cloud worker to the operator's browser. They proxy HTTP and WebSockets for live reload and appear in **Control UI → Portals**.

Opening an arbitrary Gateway-host port requires admin authority and a configured
tool policy that allows `portal`. A conversation preview uses that conversation's
access, tool policy, and attached worker. An `environmentId` alone doesn't grant
access. API callers use `portal.session.open` with the conversation's `sessionKey`
and `environmentId`; a refused worker target never falls back to the Gateway host.
Explicit permanent portals still open from Gateway configuration.

## Quick start

Ask the agent to open a portal:

- "Show me in a portal."
- "Start the app in a portal."

The agent opens a portal for the application's port, then starts the development server with a background `exec` call. Opening a portal allocates its proxy route; it does not inject environment variables into your server. The agent sets `PORT` (the port it opened) and `PUBLIC_URL` (the returned token-free `publicUrl`, including its initial path) in that `exec` command's own environment, so the app binds the expected port and generates correct absolute URLs.

For a session on a node-backed cloud worker, including the bundled Crabbox provider, the development server runs on the worker. Each portal connection receives its own single-use ticket, which the enrolled node redeems over a TLS-pinned WebSocket to the Gateway before connecting to the selected loopback port. This uses the existing authenticated node channel without exposing the worker to inbound traffic or creating an SSH tunnel. Stopping or replacing the worker closes its portals.

A background development server continues running after the agent finishes its
reply. Later turns in the same worker environment can inspect or stop it with
`process`. Closing the portal only closes the proxy; it does not stop the server.
See [Worker background processes](/gateway/background-process#worker-environments)
for process lifetime and capacity details.

An agent can also use a temporary Crabbox attached to its existing conversation
without moving the session's primary workspace. It passes the attachment's
`environmentId` to the `portal` tool. When `screen` is exposed for the current
turn, it uses `portal_show` with the returned `portalId` to request that exact
preview in the chat side panel; `browser_show` opens the agent Browser panel,
not the app preview. Without `screen`, use **Control UI → Portals** instead of
claiming a side panel was opened. Commands for the app run through the Crabbox
tool on that environment. Its managed background processes survive completed
turns; stopping the attachment closes its apps and portals. The portal retains the same separate-origin network and
access contract described below.

Opening a route does not prove that the application is running or that a remote
browser can reach it. The service includes machine-readable `exposure` facts in
open and list results:

- `kind: "loopback-only"`: the published URL or direct listener is restricted to
  the Gateway host. This remains valid for local use, including apps running on a
  worker, but an unrelated remote browser needs private portal ingress or a
  reachable direct listener.
- `kind: "non-loopback"`: the route is not known to be loopback-only. This does
  **not** establish DNS, TLS, firewall, authentication, or browser access.
- `browserReachability: "unverified"`: allocating or listing a route never proves
  access from the requesting viewer. Omission is not proof of reachability either.

Verify transport and app rendering from the **requesting viewer** in
**Control UI → Portals**, including the page, assets, and live reload. A worker/Gateway fetch
or browser test is useful app diagnostics, not viewer delivery proof. A panel
request, transport response, authentication page, or waiting page does not by
itself prove that the application rendered. Report blocked or unverified states
with the concrete limitation rather than claiming delivery.

`screen(action="portal_show", portalId="<returned id>")` returns
`delivery: "dispatched"` plus a presentation diagnosis from the requesting Control UI:

- `blocked`: a concrete limitation such as `remote-ingress-required` or
  `network-unreachable`.
- `new-tab-required`: this HTTP preview needs a top-level launch for its cookies.
- `unverified`: transport alone does not establish application rendering. A
  `network-reachable` response may be a login, waiting, or error page;
  `probe-blocked` means browser policy prevented the network probe. Missing client
  feedback or a disconnected viewer also stays unverified.

The observation is scoped to the requesting connection and selected portal, not
other tabs or users. An eight-second observation timeout does not close the app
or portal. Inspect the application separately before claiming a working preview.

Use the returned URLs unchanged; replacing their scheme, hostname, or port with
the Gateway's address does not create an ingress route.

## Remote access

Prefer managed private [Tailscale Serve](/gateway/tailscale) when the operator and
Gateway share a tailnet. Otherwise, configure the private wildcard ingress below.
A tunnel or reverse proxy that exposes only the Gateway endpoint does not expose
application portals.

### Managed private Tailscale Serve

With managed Gateway Tailscale ingress active, each portal gets its own private
Serve HTTPS port on the managed hostname. The portal owns a foreground route
claim until it closes. Closing it, losing its claim, stopping its worker, or
restarting the Gateway withdraws the route. Existing routes owned by other
applications are not adopted or cleared for portals.

Portal routes use **Serve, never Funnel**, even when the Gateway uses Funnel.
The operator's browser must be on the tailnet. Gateway access on port `443` does
not prove access to the portal's separate HTTPS port: restrictive tailnet grants
or ACLs must permit the port in the returned URL. OpenClaw does not edit those
policies. Portal bearer authentication remains required; Gateway identity-header
authentication does not grant portal access.

### Private wildcard reverse proxy

Use a dedicated DNS namespace such as `preview.example.net`, separate from the
Gateway and Control UI hostnames. Configure one private HTTPS wildcard route, not
one manual route per application:

```json5
{
  gateway: {
    portals: {
      ingress: { domain: "preview.example.net", port: 18890 },
    },
  },
}
```

`domain` is a bare DNS suffix, without a scheme, wildcard prefix, path, or port.
`port` is the dedicated ingress listener's TCP port on `127.0.0.1`, not the
application port or the external HTTPS port. Apply this Gateway configuration
with a Gateway restart. When configured, wildcard ingress takes precedence over
managed portal Serve routes.

Set up the operator-owned reverse proxy as follows:

1. Resolve `*.preview.example.net` to a private HTTPS edge reachable by the
   operator's browser. Provision a browser-trusted TLS certificate covering that
   wildcard. Do not make the preview namespace publicly accessible by default.
2. Terminate HTTPS on port `443` and forward requests to
   `http://127.0.0.1:18890` on the Gateway host. Preserve the original `Host`
   header, full request path and query, and WebSocket upgrades. Disable response
   buffering for streaming responses. Do not strip a path prefix or forward to
   the Gateway's ordinary HTTP port.
3. Keep the edge private using network access controls or an explicit
   identity-aware access policy covering the wildcard. Keep the loopback backend
   inaccessible to untrusted hosts. Authentication for the Gateway hostname does
   not automatically protect the preview wildcard. Remove edge-injected identity
   and credential headers before forwarding to the backend. The portal strips
   Tailscale, Cloudflare Access, and configured Gateway identity headers, but cannot
   identify every other custom authentication edge's headers. Application
   `Authorization` headers are preserved unless configured as Gateway identity headers.
4. Open a portal and verify the exact returned HTTPS URL from the remote browser,
   including assets, navigation, and WebSocket live reload. A host-local fetch or
   successful Gateway connection is not this verification.

OpenClaw does not install DNS records, issue certificates, configure the reverse
proxy, or copy Gateway access policies to this namespace. A proxy on another
machine needs a separately secured path to the loopback backend; that path is
not created by this setting. Edge login pages or third-party cookie restrictions
may prevent iframe loading even when a new tab works.

Each portal receives a random per-lifetime hostname under the configured suffix.
Only active portal hostnames route to applications; unknown or closed hostnames
cannot select local ports or Gateway APIs. Closing a portal removes its mapping
and active connections. The shared ingress listener belongs to the Gateway;
the external wildcard DNS, certificate, and proxy remain operator-owned across
portal closures and Gateway restarts.

### Direct and local listeners

Without configured wildcard ingress or managed Tailscale ingress, the returned
URL describes the actual direct listener and its HTTP or TLS scheme. Direct
listeners use the Gateway's bind interfaces. Wildcard listeners advertise the
Gateway's discovered private LAN IPv4 address when available, so browsers on that
LAN can use the returned URL without configuring ingress. The published address
stays fixed for the portal's lifetime; reopen the portal after a network change.
If no private LAN address is available, wildcard listeners publish a loopback URL.
A loopback URL works on the Gateway host, not on an unrelated remote browser.
For this delivery check, names ending in `.localhost` also identify the local
machine. This does not expand which origins may receive stored Gateway credentials.
Direct TLS listeners reuse the Gateway certificate. The service prefers a
certificate-valid hostname from `gateway.publicOrigin` or the configured Control
UI origins, then a certificate-valid bind address, then a concrete DNS name from
the certificate. Wildcard certificate names alone cannot identify a destination;
configure the existing `gateway.publicOrigin` when a concrete hostname is needed.
The hostname must resolve to the Gateway and the returned port must be reachable.
No additional portal ingress configuration is required for direct TLS.

Discovery and certificate names do not establish reachability through firewalls,
container port mappings, or remote proxies. A Gateway-only HTTPS proxy still
requires one of the ingress paths above; changing the displayed URL does not
expose its portal ports.

HTTPS portals use secure partitioned cookies so their authentication also works
when the Control UI is on another site. A direct HTTP portal can embed when the
Control UI uses the same scheme and hostname; different ports are supported.
Otherwise, the Portals page offers a new-tab launch instead of an embedded preview
whose authentication cookies may be blocked. The link keeps the service-published
URL unchanged. Applications that explicitly restrict their own cookies with
`SameSite=Strict` or `SameSite=Lax` retain that policy.

## Expand a portal and pin it to the rail

Select **Expand** in a portal's header on **Control UI → Portals** to let the portal
fill the content area. The rail on the left stays as it is, expanded or collapsed;
the page heading and the portal list step aside while the same preview stays
mounted, so the app keeps its state. An expanded portal that is not pinned keeps a
slim bar with its title, **Pin**, and **Show all portals**; select that button or
press `Escape` to return to the list. `Escape` typed inside the app belongs to the
app, so use the button or move focus out of the frame first. An expanded portal
that is pinned shows only the app, edge to edge, with no bar and no close control;
leave it through the rail. Messages such as a needed new tab or an unreachable app
still appear in its place. On a phone the portal fills the
screen below the normal top bar, and the navigation drawer opens as usual. On
desktop, the chat side panel's portal options also offer **Expand**, which opens
the Portals page.

Select **Pin** in the header to add the portal to the rail, the same way pages
are pinned from the rail's **More** menu, which also lists every open portal with
its pin toggle. A pinned portal is a rail entry among the pinned pages, above
**More**, showing the first letter of its title; a new pin goes last in that group,
as a newly pinned page does. It opens the portal expanded and is highlighted while
that portal is shown. Move and unpin it like any pinned page: drag it between other
pins, or open its context menu (right-click, the context-menu key, or a long press)
and choose **Move up**, **Move down**, or **Unpin**; the pin toggle in **More** also
unpins it, as does **Unpin** on the Portals page. Rail pins are personal preferences, kept in one saved order with the
other pins, and sync with your other preferences. A pin stays in its place on the
rail while its portal is closed; opening it then shows that the portal is no longer
available, or, for a closed [permanent portal](#permanent-portals), offers **Reopen**.
A permanent portal pins by its config name, so the pin survives a port change.

The Portals page URL records the selection: `/portals?portal=<id>` selects a portal
and `&view=expanded` expands it, so the link survives reloads and can be bookmarked.
Use the portal ID or its [permanent](#permanent-portals) config name. Prefix names
starting with `p` and a digit with a dot (`.p3000`); pins do this automatically.
Expansion keeps the same write-access and new-tab rules as the preview.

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

To keep an app that already runs on the Gateway host in the Control UI without an
agent turn, declare it under `gateway.portals.permanent`. The Gateway opens each
permanent portal after its listener starts and opens it again after every restart:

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

The port must differ from the Gateway port, the portal ingress port, and every
other permanent portal. Changing `gateway.portals` restarts the Gateway, as with
ingress. A permanent portal always proxies to a loopback port on the Gateway host,
like a portal opened by the owner's `portal` tool; it never targets a worker.
Only someone who can edit Gateway config can declare a permanent portal, so it grants
agents and other users nothing they could not already open or reach.

Behavior:

- **Lifetime and links.** The portal ID (`p<port>`) and config name stay the same
  across restarts. The bearer link, cookie prefix, and published URL are new for
  each Gateway lifetime, exactly as for other portals: with wildcard ingress the
  hostname stays random per lifetime, with direct listeners the port does, and
  with managed Tailscale Serve the HTTPS port does. Bookmark
  `/portals?portal=<name>&view=expanded` in the Control UI, or pin the portal to the
  rail, rather than the portal URL.
- **App not running yet.** The portal still opens, and its page shows the
  existing waiting page that retries until the app listens.
- **Transport not ready.** If the portal cannot open yet, for example while
  managed Tailscale Serve is still starting, the Gateway logs one warning and
  retries in the background with backoff up to 30 seconds. A lost Serve route is
  retried the same way.
- **Existing callers.** Opening the same port through the `portal` tool or
  `portal.open` returns the permanent portal. Its title, description, and path come
  from config.
- **Close.** The Control UI asks before closing any portal. Closing a permanent
  portal withdraws its link immediately, which keeps the promise that closing
  revokes a shared link. It stays closed until the Gateway restarts or someone opens
  that port again. The Portals page labels it **Permanent**, keeps listing it as
  **Closed** after a close, and offers **Reopen**, which opens it again with a new
  link without a restart; `portal.list` reports such entries under `closedPermanent`. Remove the config entry to
  make it an ordinary portal again. Declaring a portal permanent does not pin it to
  anyone's rail; each person pins it like any other portal.

## Declare development servers

Optionally commit `.openclaw/portals.json` to the workspace repository so the agent can discover the available development servers:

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

The Gateway never executes these commands automatically. The agent reads the file and decides when to run a declared server.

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

The application must honor `PORT`. Use `PUBLIC_URL` when it needs to generate absolute URLs.

The server can listen on IPv4 or IPv6 loopback (`127.0.0.1` or `::1`), both on the Gateway host and on a worker, even when the machine's `localhost` records list only one address family. Worker streams also preserve the node's configured Gateway context path when connecting through a reverse proxy.

The proxy rewrites `Host` to the local target, so typical development servers such as Vite and Next.js need no additional configuration. WebSockets and hot module replacement are proxied through the same portal.

Streaming HTTP responses, including server-sent events, forward response headers without waiting for the first body chunk.

## Availability and configuration

The `portal` tool follows ordinary tool policy, described in [Tools configuration](/gateway/config-tools). The optional `gateway.portals.ingress` setting configures only the private wildcard ingress described above, and `gateway.portals.permanent` declares [permanent portals](#permanent-portals); neither grants tool access.

Sessionless `portal.open` requests use the Gateway-wide tool policy. Agent tool
requests also retain their conversation's effective tool policy.

Out of the box:

- `portal` belongs to `group:ui` and the `coding` profile, so coding agents have it while `messaging` and `minimal` agents do not.
- Sandboxed sessions never receive it, because opening a portal starts a listener on the Gateway host.
- It is blocked for HTTP `POST /tools/invoke`. The global tool, including Gateway-host ports and primary worker placements, remains restricted to the session owner.
- Non-owners can receive a restricted tool for a dedicated secondary worker attached to their conversation. The provider must explicitly attest that the current lease is not a shared host. Unknown classification, a shared machine, or a missing attachment hides this mode. After a Gateway restart, fresh provider inspection must qualify the lease again.
- Primary cloud-worker placements receive it only when their enrolled node advertises portal-stream support. Older node bundles without that capability do not receive the tool in that placement mode.

To deny agent tools and arbitrary-port RPC opens, deny the tool in the global policy:

```json5
{
  tools: { deny: ["portal"] },
}
```

Explicitly configured permanent portals still open at startup, and operators with
`operator.write` can reopen those configured host ports. Remove their
`gateway.portals.permanent` entries to disable them.

To turn them off for a single agent, leaving the others unchanged:

```json5
{
  agents: { entries: { "<agentId>": { tools: { deny: ["portal"] } } } },
}
```

`tools.profile`, `tools.allow`, `byProvider`, and `toolsBySender` apply to `portal` as they do to any other tool, so portals can also be limited to specific providers, models, or senders without a portal-specific setting.

The restricted tool selects the conversation's attachment automatically. It has
no `environmentId` override and cannot expose Gateway-host ports. Its
`portal.session.open`, `portal.session.list`, and `portal.session.close` RPCs
require current write access to the named conversation and its effective `portal`
tool policy. An own-session write grant applies only to its own conversation;
broader collaborators retain the existing session-sharing rules. Required sandbox
isolation and all sessions with `modelSelectionLocked: true` exclude this mode.
Support for locked sessions requires a prepared session-ownership contract,
including native and imported session ownership;
the existing owner tool remains available under its ordinary policy. This does not change primary worker-turn
placement permissions or grant access to other attached environments.

Scoped previews have their own resource identity. Opening the same application
port through the global tool and the restricted tool produces separate links;
closing or retiring the scoped preview does not close the global one. Repeated
opens within the same session incarnation and attachment reuse that scoped link.
The restricted listing and close action cover only those scoped previews.

For secondary attachments, tool availability checks conversation policy and the
dedicated-machine qualification. Each open and connection separately verifies
the current node's portal-stream support. An eligible attachment can therefore
show the tool while its node is offline or needs an update; reconnect or update
that worker node, then retry.

A temporary provider inspection error preserves the last explicit qualification
for the same lease, node, and owner. A successful inspection that omits the host
classification, reports a shared host, or no longer recognizes the active lease
withdraws the restricted capability and its previews.

In direct mode, portal listeners bind the same interfaces as the Gateway. A Gateway bound to a LAN or tailnet address publishes its direct portal listener ports on that network too. Managed Serve uses a private loopback backend; configured wildcard ingress uses the dedicated loopback listener. Reaching one still requires the portal token, but deny the tool when the Gateway host must not offer operator-reachable application ports at all.

## Security model

Each portal uses a separate origin: its own port in direct/Serve mode, or its own hostname with wildcard ingress. Never mount an arbitrary application on the Control UI origin, even under a different URL path. Access requires the token in the portal URL. On the first request, the proxy stores that token in an HttpOnly cookie and removes it from subsequent upstream requests. The proxy validates this cookie itself and never forwards it to the application.

Browser cookies are hostname-scoped rather than port-scoped, so the proxy gives each portal instance a random `oc_portal_<instance>_` cookie-name prefix. Requests forward only cookies with the current portal's prefix and strip it before reaching the application; Gateway cookies, unprefixed cookies, and cookies from sibling or closed portals are dropped. Application `Set-Cookie` responses receive the prefix, and any `Domain` attribute is removed so the cookie stays host-only.

Wildcard ingress uses `Secure; SameSite=None; Partitioned` for portal authentication so embedded requests can remain authenticated under a different top-level site. Application cookies also receive `Secure` and `Partitioned`; cookies without an explicit `SameSite` attribute receive `SameSite=None`. Explicit application `SameSite=Lax` or `SameSite=Strict` restrictions remain unchanged and may prevent cross-site embedded sessions. Partitioned cookies are scoped to the top-level site, so opening the portal in a new tab can create a separate application session. Browser policies can still block embedding; the proxy does not override them.

The service returns `publicUrl` as the authoritative token-free application URL
and `url` as its authenticated launch URL. `listenPort` is transport metadata,
not a browser URL template. Read-only listings and change events omit `url` and
`tokenQuery`; authorized clients refetch them with write access. Do not put the
bearer credential in `PUBLIC_URL` or share it in logs or screenshots.

Authenticated portal URLs are shareable bearer links, including conversation-scoped
previews. Completing a turn or revoking its initiating actor does not invalidate
an already copied URL. Revocation prevents that actor from starting or managing
previews. The conversation-scoped resource ends when its session is reset or
deleted, its attachment is retired, its environment stops, or the Gateway
restarts. Losing the provider's explicit dedicated-machine qualification also
withdraws a scoped preview. Close the portal to withdraw a shared link immediately.

Portals proxy only the selected development server on the Gateway host or a node-backed cloud worker. Gateway-owned local listeners cannot be portal targets. Worker connections use single-use tickets and the enrolled node's TLS-pinned Gateway connection; they never expose a public worker port or require SSH forwarding. Portals never serve Gateway data, and every portal ends when the Gateway restarts. Permanent portals are opened again afterwards with new links.

## Limitations

- Older node bundles without portal-stream support cannot open worker portals. Update the node bundle, or move the session back to the Gateway with `sessions.move`.
- SSH-backed `remote-exec` placements, including Codex sessions, do not run the OpenClaw worker tool loop, so the `portal` tool does not apply there. Move the session back to the Gateway with `sessions.move` when a Gateway-hosted portal is needed.
- A Gateway-only proxy, SSH tunnel, or externally managed Serve route does not automatically create portal ingress. Configure private wildcard ingress or OpenClaw-managed Serve. The UI reports a remote loopback URL as requiring ingress; it does not invent a reachable URL.
- Browser reachability checks verify transport only. A response can be an authentication page or a waiting page, not a rendered application. A Content Security Policy-blocked check says nothing about iframe reachability.
- Portal ingress does not inherit Gateway trusted-proxy identities, Cloudflare Access policies, or tailnet ACL grants. Configure and verify those boundaries separately.
- The prefix isolates cookies forwarded to each target; it does not create separate browser cookie jars. In direct/Serve mode, browser-side code can see non-`HttpOnly` cookies for sibling portals on the same hostname through `document.cookie`. Wildcard ingress separates hostnames, but portals under a common DNS suffix are not necessarily separate sites, and the cookie-name prefix still applies. Use `HttpOnly` for sensitive application cookies. Applications that manage cookies in browser code must account for the prefix; unprefixed cookies written directly by browser code are not forwarded to the target.

## Troubleshooting

### The portal shows a 502 waiting page

The proxy is ready, but the application is not listening on the selected port or its worker node is temporarily disconnected. The page retries automatically. Check the background process, confirm that the server honors `PORT`, and verify that the worker node is connected.

WebSocket upgrades to an unavailable worker return the same 502 waiting response and close the connection. Reconnect after the application or worker is available again.

### The portal is not reachable from this browser

Check the exact returned portal URL rather than substituting the Gateway host:

- **Loopback URL with a remote Gateway:** open it on the Gateway host, or configure
  managed private Serve or wildcard ingress. Forwarding only the Gateway port
  does not forward the portal.
- **Managed Serve URL times out:** verify tailnet membership and access to the
  returned HTTPS port, not only `443`. Check that its managed claim remains active.
- **Wildcard URL fails DNS or TLS:** check wildcard DNS and certificate coverage.
  Confirm that the private edge is reachable from the browser.
- **Wildcard URL returns an unknown-host response:** preserve the original `Host`
  header and reopen the portal if its lifetime ended. Do not rewrite it to the
  loopback backend hostname.
- **Page loads but streaming or live reload fails:** preserve WebSocket upgrades
  and request paths, disable buffering, and check the app's `PUBLIC_URL`.
- **New tab works but the preview does not:** inspect edge authentication,
  frame policies, and browser cookie restrictions. A blocked reachability check
  alone does not prove the iframe is unreachable.

After correcting ingress, select **Retry**. Reopen a portal if its route was
withdrawn, and restart the application with the new `PUBLIC_URL` when it changes.

### Close a portal

Ask the agent to "close the portal," or use the close button on the **Control UI → Portals** page. A permanent portal stays closed until the Gateway restarts or its port is opened again.
