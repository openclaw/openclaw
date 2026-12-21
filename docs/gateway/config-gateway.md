---
summary: "Gateway config: bind, auth, roles, Control UI, terminal, remote, nodes, TLS, and reload"
read_when:
  - Binding or authenticating the gateway
  - Assigning gateway roles or node pairing
  - Configuring gateway TLS or reload behavior
title: "Configuration — gateway"
---

Gateway runtime keys under `gateway.*`.

For the full key index and the other top-level config domains, see [Configuration reference](/gateway/configuration-reference).

## Gateway

```json5
{
  gateway: {
    mode: "local", // local | remote
    port: 18789,
    bind: "loopback",
    publicOrigin: "https://gateway.example.com",
    auth: {
      mode: "token", // none | token | password | trusted-proxy
      token: "your-token",
      // password: "your-password", // or OPENCLAW_GATEWAY_PASSWORD
      // trustedProxy: { userHeader: "x-forwarded-user" }, // for mode=trusted-proxy; see /gateway/trusted-proxy-auth
      allowTailscale: true,
      identityScopes: {
        "admin@example.com": ["operator.admin"],
      },
      rateLimit: {
        maxAttempts: 10,
        windowMs: 60000,
        lockoutMs: 300000,
        exemptLoopback: true,
      },
    },
    // Optional person-level access policy for team Gateway deployments.
    roles: {
      default: "guest",
      assignments: {
        byGithubLogin: { octocat: "maintainer" },
      },
      definitions: {
        maintainer: {
          sessions: { others: "write" }, // none | invited | view | suggest | write
          agents: ["roboclaw"],
          scopes: ["operator.read", "operator.write", "operator.approvals"],
        },
        guest: {
          sessions: { others: "view" },
          agents: ["roboclaw"],
          scopes: ["operator.read", "operator.write"],
          sandbox: "required", // inherit (default) | required
        },
      },
    },
    tailscale: {
      mode: "off", // off | serve | funnel
    },
    controlUi: {
      enabled: true,
      basePath: "/openclaw",
      // environment: { label: "edge", color: "amber" },
      // root: "dist/control-ui",
      // github: { token: { source: "store", provider: "default", id: "CONTROL_UI_GITHUB" } },
      // embedSandbox: "scripts", // strict | scripts | trusted
      // allowExternalEmbedUrls: false, // dangerous: allow absolute external http(s) embed URLs
      // automaticallyFetchFavicons: true, // SSRF-guarded link favicon fetches
      // allowedOrigins: ["https://control.example.com"], // optional override of publicOrigin
      // dangerouslyAllowHostHeaderOriginFallback: false, // dangerous Host-header origin fallback mode
    },
    uploads: {
      enabled: true, // set false to reject client file/image uploads
    },
    cliAgents: {
      enabled: true, // show create-capable CLI session targets in the model picker
    },
    terminal: {
      enabled: false,
      // shell: "/bin/zsh",
    },
    remote: {
      url: "ws://127.0.0.1:18789",
      transport: "ssh", // ssh | direct
      token: "your-token",
      // password: "your-password",
    },
    trustedProxies: ["10.0.0.1"],
    // Optional. Default false.
    allowRealIpFallback: false,
    nodes: {
      pairing: {
        autoApproveLocal: true,
        autoApproveCidrs: ["192.168.1.0/24", "fd00:1234:5678::/64"],
        sshVerify: true,
      },
      commands: {
        allow: ["canvas.navigate"],
        deny: ["system.run"],
      },
    },
    tools: {
      // Additional /tools/invoke HTTP denies
      deny: ["browser"],
      // Remove tools from the default HTTP deny list for owner/admin callers
      allow: ["gateway"],
    },
    push: {
      apns: {
        relay: {
          baseUrl: "https://relay.example.com",
          timeoutMs: 10000,
        },
      },
    },
  },
}
```

<a id="gateway-field-details" />

Keys in the tables below are relative to `gateway.` unless a section says otherwise.

### Listener and origin

| Key                                    | Default    | Description                                                                                                                                                                                                                                          |
| -------------------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`                                 | unset      | `local` runs the Gateway; `remote` connects to one. The Gateway refuses to start unless `local`.                                                                                                                                                     |
| `port`                                 | `18789`    | WebSocket and HTTP port. Precedence: `--port` > `OPENCLAW_GATEWAY_PORT` > `gateway.port` > named-profile default (`19001` for `dev`) > `18789`. `--profile dev` sets `OPENCLAW_GATEWAY_PORT=19001` when it is unset, which overrides `gateway.port`. |
| `bind`                                 | `loopback` | `auto`, `loopback`, `lan` (`0.0.0.0`), `tailnet` (Tailscale IPv4, otherwise loopback), or `custom` (one IPv4 address). Host aliases such as `0.0.0.0` or `localhost` are not accepted values.                                                        |
| `publicOrigin`                         | unset      | Externally reachable HTTPS origin, without a path, query, or credentials. HTTP is accepted only for `localhost`, `127.0.0.1`, or `[::1]`.                                                                                                            |
| `trustedProxies`                       | unset      | IPs of reverse proxies that terminate TLS or inject forwarded-client headers. List only proxies you control.                                                                                                                                         |
| `allowRealIpFallback`                  | `false`    | Accept `X-Real-IP` when `X-Forwarded-For` is missing.                                                                                                                                                                                                |
| `portals.ingress`, `portals.permanent` | unset      | Private wildcard HTTPS ingress for portals, and apps kept open as portals across restarts (`port`, optional `title`, `description`, `path`). Both restart the Gateway when changed. See [Portals](/gateway/portals#permanent-portals).               |

`publicOrigin` is required for per-requester MCP OAuth, which uses the callback `<publicOrigin>/oauth/mcp/callback`. It also supplies Slack session-card actions, plugin viewer links, Control UI deep links, and the default browser-origin allowlist. Set `gateway.controlUi.basePath` separately when the UI is served below a path prefix.

A resolved `tailnet` address, or a `custom` address other than `127.0.0.1` or `0.0.0.0`, also needs `127.0.0.1` free on the same port. Startup fails if either listener cannot bind.

<Warning>
In a detected container, an unset `bind` defaults to `auto` and listens on `0.0.0.0`. Peers on the same container network can reach it. Set `bind: "loopback"` for a loopback-only listener. Tailscale Serve and Funnel always force loopback. Non-loopback startup still requires auth.
</Warning>

### Authentication

Auth is required by default, and non-loopback binds always need it: a shared token or password, or an identity-aware proxy. Onboarding generates a token.

| Key                           | Default                               | Description                                                                                                                                                                               |
| ----------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth.mode`                   | inferred                              | `token`, `password`, `trusted-proxy`, or `none`. Set it explicitly when both `auth.token` and `auth.password` are configured; otherwise startup and service install fail.                 |
| `auth.token`, `auth.password` | unset                                 | Shared secret, or a SecretRef. Env: `OPENCLAW_GATEWAY_PASSWORD` for the password.                                                                                                         |
| `auth.allowTailscale`         | `true` with `tailscale.mode: "serve"` | Tailscale Serve identity headers can satisfy Control UI and WebSocket auth. HTTP API endpoints don't use them. This assumes a trusted Gateway host.                                       |
| `auth.identityScopes`         | unset                                 | Maps a verified trusted-proxy user or Tailscale login to operator scopes for that connection. Email keys match case-insensitively; others match exactly. Does not change pairing records. |
| `auth.rateLimit`              | on                                    | Failed-auth limiter per client IP and auth scope: `maxAttempts`, `windowMs`, `lockoutMs`, `exemptLoopback` (default `true`). Blocked attempts return `429` with `Retry-After`.            |

- `mode: "none"` is only for trusted local loopback setups.
- `mode: "trusted-proxy"` trusts identity headers from `gateway.trustedProxies` and expects a non-loopback proxy. Same-host proxies need `gateway.auth.trustedProxy.allowLoopback = true`. `auth.password` remains available as a local direct fallback; `auth.token` cannot be combined with this mode. See [Trusted Proxy Auth](/gateway/trusted-proxy-auth).
- For trusted-proxy Control UI connections, `x-openclaw-scopes` caps the session's scopes.
- Browser-origin WebSocket attempts are always rate-limited, without the loopback exemption. On loopback, lockouts are separate per `Origin`.
- `OPENCLAW_HANDSHAKE_TIMEOUT_MS` overrides the pre-auth WebSocket handshake timeout.

Access denials include an `accessCause` in handshake error details and an `[access-cause=...]` marker in WebSocket 4001 reasons and logs. The Control UI stops reconnecting for inactive records, revoked grants, and invalidated profiles; choose **Connect** after an administrator restores access. It retries `policy-unavailable`, `policy-set-changed`, and `plugin-lifetime-retired` after at least 30 seconds.

Auth mode changes need a Gateway restart. See [Config hot reload](/gateway/configuration/hot-reload#gateway-access-and-credentials) for what applies live.

### Roles

`gateway.roles` defines [named operator roles](/gateway/operator-scopes#named-operator-roles) for team Gateways. Omitting it leaves solo and shared-secret deployments unchanged. Setting `default` turns on enforcement for authenticated user profiles and rejects device-token or bootstrap-token operator sign-in that has no verified identity.

| Key                                                                   | Details                                                                                                                                                                                          |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `roles.default`, `roles.assignments.byGithubLogin`                    | [Role assignment](/gateway/operator-scopes#role-assignment)                                                                                                                                      |
| `definitions.<role>` `scopes`, `agents`, `sessions`, `workerProfiles` | [Role configuration](/gateway/operator-scopes#role-configuration)                                                                                                                                |
| `definitions.<role>.sandbox`                                          | `"inherit"` (default) or `"required"`. It sandboxes exec and file tools in new sessions, and is not whole-host isolation; see [sandbox exclusions](/gateway/operator-scopes#sandbox-exclusions). |
| `definitions.<role>.projects`                                         | [Project grants](/gateway/operator-scopes#project-grants)                                                                                                                                        |
| `definitions.<role>.modelPolicy`                                      | `sourceAgent`, `allow`, and `deny`. `{}` follows the source agent's primary and fallbacks; an empty `allow` denies all models. See [Model policy](/gateway/operator-scopes#model-policy).        |
| `definitions.<role>.accessPrograms.cyber`                             | `"daybreak_blue"`, `"daybreak_red"`, both, or `[]` for Standard only. See [Access program grants](/gateway/operator-scopes#access-program-grants).                                               |
| `definitions.<role>.accessPolicyPlugin`                               | Plugin ID that must authorize the role. Access is denied while that plugin is missing, disabled, or failing.                                                                                     |

`users.setRole` assigns or clears a profile's role and disconnects its clients. OpenClaw ID members use the role on their linked profile, with or without `default`; missing definitions block their connections. See [Member roles](/gateway/operator-scopes#openclaw-id-member-roles).

### Tailscale

| Key                        | Default | Description                                                                                                                                                                                                              |
| -------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tailscale.mode`           | `off`   | `serve` (tailnet only) or `funnel` (public, requires auth). Both bind to loopback. Startup fails unless the route is active, and the route is released when the Gateway stops. Named Tailscale Services are unsupported. |
| `tailscale.preserveFunnel` | `false` | Deprecated. With `mode: "serve"`, checks `tailscale funnel status` at startup, leaves an existing external Funnel unchanged, and warns. Startup fails if the status cannot be read.                                      |

To replace `preserveFunnel`, set `gateway.auth.password` (prefer a SecretRef) or `OPENCLAW_GATEWAY_PASSWORD`, set `gateway.auth.mode` to `password`, then run:

```bash
openclaw config set gateway.tailscale.mode funnel
openclaw config unset gateway.tailscale.preserveFunnel
```

### Control UI

Keys are under `gateway.controlUi`. Reload open pages after changing display settings.

| Key                                        | Default                | Description                                                                                                                                                                                                                                |
| ------------------------------------------ | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `enabled`, `basePath`, `root`              | enabled                | Serve the Control UI, its URL path prefix, and its asset directory.                                                                                                                                                                        |
| `allowedOrigins`                           | `gateway.publicOrigin` | Browser-origin allowlist. An explicit list, including `[]`, replaces the default. Private same-origin loopback, LAN, `.local`, `.ts.net`, and Tailscale loads are accepted.                                                                |
| `dangerouslyAllowHostHeaderOriginFallback` | `false`                | Dangerous: accept origins that match the Host header.                                                                                                                                                                                      |
| `environment`                              | unset                  | `{ label, color }` marks the UI with a stripe, pill, title suffix, and tinted favicon, visible before sign-in. `label` is 1–24 characters; `color` is `teal`, `amber`, `purple`, `coral`, `pink`, `blue`, `green`, `red`, or `gray`.       |
| `newSessionModelDefaults`                  | `"last-used"`          | `"configured"` starts new sessions with the agent's configured model defaults instead of remembered choices.                                                                                                                               |
| `communityInvite`                          | `true`                 | Show the dismissible **Community** card in the sidebar.                                                                                                                                                                                    |
| `embedSandbox`, `allowExternalEmbedUrls`   | `scripts`, `false`     | Embed sandbox: `strict`, `scripts`, or `trusted`. Allowing absolute external embed URLs is dangerous.                                                                                                                                      |
| `automaticallyFetchFavicons`               | `true`                 | Fetch link favicons and external-link previews through the Gateway.                                                                                                                                                                        |
| `experimental.customPlugins`               | `true`                 | Allow native UI from user-installed plugins. It runs with each viewer's Gateway authority, so install only trusted plugins. After disabling, reload browser tabs. See [Feature plugins](/plugins/feature-plugins#enable-custom-plugin-ui). |
| `experimental.templates`                   | `true`                 | Allow template discovery and Add from ClawHub, in the UI, Gateway, and CLI. `false` blocks new Adds only. See [Templates](/cli/templates).                                                                                                 |
| `github.token`, `github.host`              | unset, `github.com`    | SecretRef service credential for GitHub profile verification, project discovery, and hover previews.                                                                                                                                       |

- **Favicon and preview privacy:** fetches reveal linked hostnames, previewed page URLs, and the Gateway's network address to those sites. Private and internal destinations are blocked, and no browser cookies are sent.
- **GitHub credential:** without `github.token`, `GH_TOKEN` then `GITHUB_TOKEN` is used, for `github.com` only. Enterprise access needs `github.host` to match `gateway.github.host`. If a configured credential is unavailable, the request is blocked. It is separate from `tools.github` agent identities. See [Gateway profile and GitHub credit](/concepts/user-model#gateway-profile-and-github-credit).
- The retired `controlUi.toolTitles` key is removed by `openclaw doctor --fix`.

### Terminal and CLI agents

| Key                                      | Default                             | Description                                                                                                                                                                                  |
| ---------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `terminal.enabled`                       | `true`                              | Admin-scoped operator terminal. It starts a host shell in the agent workspace with the Gateway's environment. Refused for agents with `sandbox.mode: "all"`. Disabling closes open sessions. |
| `terminal.shell`                         | `$SHELL`, or `%ComSpec%` on Windows | Shell executable for new terminals.                                                                                                                                                          |
| `terminal.detachedSessionTimeoutSeconds` | `300`                               | How long a disconnected terminal keeps running and stays reattachable through `terminal.attach`. `0` ends it immediately. Shorten this on shared or exposed hosts.                           |
| `cliAgents.enabled`                      | `true`                              | Show **CLI agents** in the new-session model picker and allow native CLI session creation. Also in **Settings → Infrastructure → Gateway**.                                                  |

Terminal-based session creation takes a `cwd` and does not create a worktree; call `worktrees.create` first if you need one. It requires `cliAgents.enabled`, an available terminal, and a provider that supports it.

### Remote client

These keys configure a client that connects to a remote Gateway. They do not configure Gateway auth.

| Key                               | Default                            | Description                                                                                                                                                                      |
| --------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `remote.url`                      | unset                              | Remote endpoint. In macOS SSH mode, its loopback port selects the local tunnel port.                                                                                             |
| `remote.transport`                | `ssh`                              | `ssh` or `direct`. Direct connections to public hosts need `wss://`; plaintext `ws://` works only for loopback, LAN, link-local, `.local`, `.ts.net`, and Tailscale CGNAT hosts. |
| `remote.remotePort`               | port in `remote.url`, then `18789` | Gateway port on the remote SSH host.                                                                                                                                             |
| `remote.token`, `remote.password` | unset                              | Client credentials. Local calls fall back to them only when `gateway.auth.*` is unset. An unresolved `gateway.auth` SecretRef stops with an error instead.                       |
| `remote.tlsFingerprint`           | unset                              | Expected SHA-256 certificate fingerprint for `wss://`. Without it, macOS pins the first certificate that passes system trust.                                                    |
| `remote.sshHostKeyPolicy`         | `strict`                           | macOS tunnel policy. `strict` requires an already trusted key. `openssh` uses your effective OpenSSH configuration; review it first. Changing targets resets this to `strict`.   |

### Nodes and tools

| Key                                           | Default | Description                                                                                                                                                                                                                                   |
| --------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nodes.pairing.autoApproveLocal`              | `true`  | Silently approve pairing, role, and scope upgrades from trusted local connections. Scope upgrades also need auth mode `none` or the shared secret.                                                                                            |
| `nodes.pairing.autoApproveCidrs`              | unset   | CIDRs that auto-approve first-time node pairing with no requested scopes. Never approves operator or browser pairing, or upgrades.                                                                                                            |
| `nodes.pairing.sshVerify`                     | `true`  | Auto-approve first-time node pairing after an SSH check of the device key, for private and CGNAT addresses. Tune with `{ user, identity, timeoutMs, cidrs }`. See [Node pairing](/gateway/pairing#ssh-verified-device-auto-approval-default). |
| `nodes.notifications.sessionKey`              | unset   | Agent session key, such as `agent:main:notifications`, for forwarded device notifications sent without one. Unset, they go to the system agent's main session. See [Android](/platforms/android#notification-forwarding).                     |
| `nodes.commands.allow`, `nodes.commands.deny` | unset   | Adjust declared node commands. `deny` always wins.                                                                                                                                                                                            |
| `tools.deny`                                  | unset   | Extra tools blocked for HTTP `POST /tools/invoke`.                                                                                                                                                                                            |
| `tools.allow`                                 | unset   | Remove tools from the default HTTP deny list for owner and admin callers. `cron`, `gateway`, and `nodes` stay unavailable to non-owners.                                                                                                      |

For manual-only node pairing, set `sshVerify: false` and leave `autoApproveCidrs` unset.

Classified commands need an explicit `commands.allow` entry: `camera.snap`, `camera.clip`, `codex.exec-server.stdio.v1`, `screen.record`, `health.summary`, `sms.search`, and `sms.send`. Codex remote execution also needs an allow-once approval for every attempt. Desktop sharing (`desktop.stream`), Computer Control, and mobile UI control use node-local enablement plus pairing. When a node changes its declared commands, reconnect it and approve the new request.

### Push relay

| Key                         | Env override                     | Default                           | Description                                                                                                |
| --------------------------- | -------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `push.apns.relay.baseUrl`   | `OPENCLAW_APNS_RELAY_BASE_URL`   | hosted relay for App Store builds | HTTPS URL of the external APNs relay. A custom URL must match the relay URL in a separately built iOS app. |
| `push.apns.relay.timeoutMs` | `OPENCLAW_APNS_RELAY_TIMEOUT_MS` | `10000`                           | Gateway-to-relay send timeout.                                                                             |

Each registration is bound to one Gateway identity, which the iOS app reads from `gateway.identity.get`; another Gateway cannot reuse it. `OPENCLAW_APNS_RELAY_ALLOW_HTTP=true` permits loopback HTTP relays for development only.

### Channel health monitor

Set `channels.<provider>.healthMonitor.enabled` to `false` to opt a channel out of health-monitor restarts. `channels.<provider>.accounts.<accountId>.healthMonitor.enabled` overrides it per account.

### HTTP authentication behind a proxy

An HTTPS reverse proxy can require HTTP Basic login while the Gateway separately requires its own credential. Send the proxy credential in `Authorization: Basic …` and the Gateway credential in `X-OpenClaw-Gateway-Authorization: Bearer …`. Ordinary `Authorization: Bearer …` remains supported. Two different Gateway Bearer credentials are rejected.

Configure the proxy as follows:

- Forward `X-OpenClaw-Gateway-Authorization` unchanged on every Gateway route and method, including uploads and APIs outside the Control UI path. Caddy and nginx normally do. Add it to any request-header allowlist before updating the Gateway or clients.
- Preserve the response headers `X-OpenClaw-Gateway-Authorization-Accepted` and `X-OpenClaw-Gateway-Authorization-Rejected`, both with value `v1`. The Control UI uses them to decide whether a retry is safe.
- Use the final Gateway route. Requests that carry the dedicated credential do not follow redirects.
- During a rolling deployment, keep backend versions, auth configuration, and forwarding rules consistent.

The Control UI retries a write with another saved credential only when the response confirms rejection before execution. Otherwise it reports the failure, and the write's outcome is uncertain. These headers do not guarantee exactly-once execution if a browser or proxy retries a request; operations that need that must use their own idempotency contract.

Proxy login alone does not establish a Gateway user identity, and it does not change auth mode, scopes, origin checks, rate limits, or [trusted-proxy rules](/gateway/trusted-proxy-auth). Uploads that require a ticket still need it.

Older Gateways keep ordinary Bearer authentication. Behind independent Basic and Gateway authentication, chat may connect while HTTP images or previews fail; update the Gateway to fix this. No re-pairing is required.

### Disable file and image uploads

Set `gateway.uploads.enabled` to `false` (default `true`) to reject client file and image uploads:

```json5
{
  gateway: {
    uploads: { enabled: false },
  },
}
```

The change applies without a restart and is enforced by the Gateway, not only the UI. Rejections return `FORBIDDEN` with detail code `UPLOADS_DISABLED`. OpenAI-compatible HTTP APIs return status `403` and error code `UPLOADS_DISABLED`. The whole request is rejected; attachments are not silently removed.

| Blocked                                                             | Still available                                                    |
| ------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Chat, new-session, and companion attachments                        | Downloads and existing media                                       |
| Terminal uploads and inline avatars                                 | Agent-generated images and files                                   |
| Skill archive and folder uploads                                    | Text editing and text-only requests                                |
| Workboard attachments                                               | Channel-inbound media                                              |
| Node and tool invocations with new upload bytes                     | Server-local memory migration and worker file transfers            |
| OpenAI-compatible requests with image or file parts, including URLs | Retries of requests already accepted with the same idempotency key |

This switch is not a sandbox or data-loss-prevention policy. Shell access, agent file tools, configuration administration, and third-party plugins keep their own policies.

### OpenAI-compatible endpoints

- Admin HTTP RPC: off by default as the `admin-http-rpc` plugin. Enable the plugin to register `POST /api/v1/admin/rpc`. See [Admin HTTP RPC](/plugins/admin-http-rpc).
- Chat Completions: disabled by default. Enable with `gateway.http.endpoints.chatCompletions.enabled: true`.
- Responses API: `gateway.http.endpoints.responses.enabled`.
- Responses URL inputs: limit them with `gateway.http.endpoints.responses.maxUrlParts`, `gateway.http.endpoints.responses.files.urlAllowlist`, and `gateway.http.endpoints.responses.images.urlAllowlist`. An empty allowlist counts as unset; to disable URL fetching, set `gateway.http.endpoints.responses.files.allowUrl=false` and `gateway.http.endpoints.responses.images.allowUrl=false`.
- HSTS: `gateway.http.securityHeaders.strictTransportSecurity` sets the header on all responses. Set it only for HTTPS origins you control; use `false` to stop sending it. See [Trusted Proxy Auth](/gateway/trusted-proxy-auth#tls-termination-and-hsts).

### Multi-instance isolation

Run multiple gateways on one host with unique ports and state dirs. Keep base ports at least 120 apart, and check explicit sandbox, browser, and CDP ports separately:

```bash
OPENCLAW_CONFIG_PATH=~/.openclaw/a.json \
OPENCLAW_STATE_DIR=~/.openclaw-a \
openclaw gateway --port 19001
```

Convenience flags: `--dev` (uses `~/.openclaw-dev` + port `19001`), `--profile <name>` (uses `~/.openclaw-<name>`).

See [Multiple Gateways](/gateway/multiple-gateways).

### `gateway.tls`

```json5
{
  gateway: {
    tls: {
      enabled: false,
      autoGenerate: false,
      certPath: "/etc/openclaw/tls/server.crt",
      keyPath: "/etc/openclaw/tls/server.key",
      caPath: "/etc/openclaw/tls/ca-bundle.crt",
    },
  },
}
```

| Key            | Default                                               | Description                                                                                                                                                            |
| -------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`      | `false`                                               | Terminate TLS at the Gateway listener (HTTPS/WSS).                                                                                                                     |
| `autoGenerate` | `true`                                                | Generate a self-signed RSA-3072 pair when both files are missing, for local and development use. With only one file present, startup fails and nothing is overwritten. |
| `certPath`     | `gateway/tls/gateway-cert.pem` in the state directory | Server certificate. Put it first in the file, followed by each issuing intermediate. The root is not needed.                                                           |
| `keyPath`      | generated path                                        | TLS private key. Keep it permission-restricted.                                                                                                                        |
| `caPath`       | unset                                                 | CA bundle for client verification or custom trust chains.                                                                                                              |

**Renewal.** With automatic reload enabled, replacing the certificate, key, or CA files renews all HTTPS listeners without disconnecting clients. A missing, unreadable, or mismatched pair keeps the previous certificate and logs the failure. If the new chain is not yet valid, the Gateway switches when it becomes valid; `openclaw doctor` and `openclaw health` show that time. `gateway.reload.mode: "off"` pauses renewal. Changing TLS settings or paths needs a restart.

**Pins.** Update saved remote certificate pins yourself before reconnecting to a renewed certificate. `triage`, `gateway status`, and `gateway probe` read the public certificate for a local pin, and never create or repair TLS files.

### `gateway.reload`

```json5
{
  gateway: {
    reload: {
      mode: "hybrid", // off | hybrid
    },
  },
}
```

- `"hybrid"` (default): apply hot-safe changes in-process, then restart when a change requires it.
- `"off"`: ignore live edits; changes require an explicit restart.

[`openclaw doctor --fix`](/cli/doctor) maps the retired `"restart"` and `"hot"` values to `"hybrid"` and removes the retired `debounceMs` and `deferralTimeoutMs` keys. See [Config hot reload](/gateway/configuration/hot-reload).

---

## OpenClaw ID protocol

`gateway.openclawId` configures the experimental [OpenClaw ID remote access](/concepts/experimental-features#openclaw-id-remote-access). While it is off, nothing connects to OpenClaw ID, Discovery, or relays.

| Key                                         | Default | Description                                                                 |
| ------------------------------------------- | ------- | --------------------------------------------------------------------------- |
| `enabled`                                   | `false` | Labs switch for remote access.                                              |
| `protocol`                                  | `"v1"`  | Offers `"v1"` or `"v2"` for new setups and upgrades.                        |
| `issuerUrl`, `discoveryUrl`, `loaderDomain` | unset   | Services required for remote access.                                        |
| `relayUrl`, `relayUrls`                     | unset   | One iroh relay, or a nonempty list that overrides it.                       |
| `clientId`                                  | unset   | Public PKCE client that enables Sign in with OpenClaw ID in the Control UI. |
| `ownerDeviceInactivityDays`                 | `90`    | Days before an unused owner device is removed.                              |
| `memberDeviceInactivityDays`                | `30`    | Days before a member's unused browser is removed.                           |

Turning OpenClaw ID on or off applies without a restart. Restart the Gateway when changing protocols or editing other OpenClaw ID settings while it is enabled. To offer v2:

```json5 validate=false
{
  gateway: {
    openclawId: { enabled: true, protocol: "v2" },
  },
}
```

A linked v1 claw keeps serving v1 until you [upgrade remote access](/cli/id#upgrade-remote-access). Once v2 is active, changing the setting cannot restore v1.

Back up Gateway state and the `openclaw-id/` keys together. Store the recovery kit separately. Missing or mismatched keys block remote access. Restore the originals.

Configure `issuerUrl`, `discoveryUrl`, `loaderDomain` and `relayUrl` or `relayUrls`. Local sign-in also needs `clientId`. Discovery must support v2 ceremonies and use the origin of `discoveryUrl` as its audience. Upgrades require HTTPS even on localhost. The loader serves the bound claw hostname under `loaderDomain`.

For first setup, sign in locally, save the kit and confirm the binding. Run `openclawId.authority` actions `setup_key`, `setup_prepare` and `setup_commit` on one local admin connection.

Until Discovery accepts setup, `openclawId.status` reports `protocol.active: "v2"` but `link.linked: false`. Only local owner admins see `pendingSetup: {hostname, bindingDigest}`. Resume with `setup_resume`, that digest, fresh sign-in and a new code. Otherwise `pendingSetup` is null. Upgrades use `upgrade.state`.

Only one Gateway can hold the registration. Discovery grants five minutes and the Gateway renews after about 100 seconds. A clean shutdown releases the registration. After a crash, another copy may need to wait up to five minutes.

## `gateway.resources.profile`

```json5
{ gateway: { resources: { profile: "auto" } } }
```

- `auto` (default): use `lean` when effective memory is **below 8 GiB**, otherwise `standard`.
- `standard` or `lean`: override automatic selection.

Effective memory is the smallest cgroup v2 `memory.max` that applies to the process, capped by host RAM. Cgroup v1 limits are not detected. Changing the profile requires a Gateway restart.

`lean` uses less memory and trades some latency for it. Core database, session transcript, state, and model catalog workers share one thread, so a long transcript read delays other work. If that worker stops, its in-flight requests fail with an error and the next request starts a new one. Neither profile is a memory cap or an out-of-memory guarantee.

### Lean startup

- **Model inventory loads on demand.** Opening a model picker fills in discovered models, so the first use can be slower.
- **Maintenance waits for a quiet Gateway.** Session, disk, archive, and worktree maintenance, the skills refresh, and cron start 500 ms after startup settles in `standard`. Lean checks after 2 seconds, then every second until requests finish, and starts anyway after 60 seconds.
- **Optional services start on first use:** chat and session handlers, session history, memory search, plugin management, and context-window metadata.
- **Commands start directly**, without the Linux spawn broker.

### Lean worker heap

Lean gives worker threads 4 MiB V8 semi-spaces, so they collect short-lived objects more often and hold less memory. Your own `--max-semi-space-size`, on the command line or in `NODE_OPTIONS`, takes precedence. The setting has no effect on Bun or when V8 flags are frozen (`--freeze-flags-after-init`).

### Lean worker memory admission

In `lean`, extra workers start only while they fit a memory budget. Otherwise the work waits in its queue; it is never dropped, and existing deadlines and cancellation still apply.

```json5
{ gateway: { resources: { profile: "lean", memoryBudgetMiB: 1024 } } }
```

| Limit source                  | Default budget   | Memory use compared with it                      |
| ----------------------------- | ---------------- | ------------------------------------------------ |
| cgroup v2 `memory.max`        | 85% of the limit | The limiting cgroup's working set                |
| Host RAM (no container limit) | 40% of host RAM  | The Gateway process RSS, not its child processes |
| `memoryBudgetMiB` set         | That many MiB    | As above, by limit source                        |

`memoryBudgetMiB` is a positive integer, ignored by `standard`. Changing it requires a Gateway restart.

- Every worker pool keeps at least one worker (two for shared-state reads), even over budget.
- The budget does not cover subprocesses, memory growth inside running workers, or workers that plugins create directly.
- The Gateway warns once if the minimum workers are estimated to exceed the budget, and once if they measurably do.

`openclaw status` (also `--json` and `--all`) and the `diagnostics.lanes` Gateway RPC report the active profile, why it was selected, the memory limit and its source, CPU count, and live workers with sampled heap use. Unavailable samples are labeled rather than shown as zero. In `lean` they also report `memoryBudget`: the budget, its basis (`cgroup-85`, `host-40`, or `configured`), last measured use, admissions, refusals, and waits.
