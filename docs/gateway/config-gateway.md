---
summary: "Gateway config: bind, auth, roles, Control UI, terminal, remote, nodes, TLS, and reload"
read_when:
  - Binding or authenticating the gateway
  - Assigning gateway roles or node pairing
  - Configuring gateway TLS or reload behavior
title: "Configuration — gateway"
---

Gateway settings. For other keys, see [Configuration reference](/gateway/configuration-reference).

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

Keys below are relative to `gateway.` unless noted.

### Listener and origin

| Key                                    | Default                        | Description                                                                                                                                                                                                                                          |
| -------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`                                 | unset                          | `local` runs the Gateway; `remote` connects to one. The Gateway refuses to start unless `local`.                                                                                                                                                     |
| `port`                                 | `18789`                        | WebSocket and HTTP port. Precedence: `--port` > `OPENCLAW_GATEWAY_PORT` > `gateway.port` > named-profile default (`19001` for `dev`) > `18789`. `--profile dev` sets `OPENCLAW_GATEWAY_PORT=19001` when it is unset, which overrides `gateway.port`. |
| `bind`                                 | `loopback`                     | `auto`, `loopback`, `lan` (`0.0.0.0`), `tailnet` (Tailscale IPv4, otherwise loopback), or `custom` (one IPv4 address). Host aliases such as `0.0.0.0` or `localhost` are not accepted values.                                                        |
| `callTimeoutMs`                        | `10000` (agent tools: `30000`) | Gateway RPC deadline. An explicit caller deadline wins.                                                                                                                                                                                              |
| `agentWaitTimeoutMs`                   | `30000`                        | Default [agent wait](/concepts/agent-loop#timeouts); does not stop the run.                                                                                                                                                                          |
| `publicOrigin`                         | unset                          | Externally reachable HTTPS origin, without a path, query, or credentials. HTTP is accepted only for `localhost`, `127.0.0.1`, or `[::1]`.                                                                                                            |
| `trustedProxies`                       | unset                          | IPs of reverse proxies that terminate TLS or inject forwarded-client headers. List only proxies you control.                                                                                                                                         |
| `allowRealIpFallback`                  | `false`                        | Accept `X-Real-IP` when `X-Forwarded-For` is missing.                                                                                                                                                                                                |
| `portals.ingress`, `portals.permanent` | unset                          | Private wildcard HTTPS ingress for portals, and apps kept open as portals across restarts (`port`, optional `title`, `description`, `path`). Both restart the Gateway when changed. See [Portals](/gateway/portals#permanent-portals).               |

Both deadlines accept integer milliseconds (1–2,147,000,000).

`publicOrigin` serves browsers, chat links, and OAuth. Per-requester MCP OAuth requires `<publicOrigin>/oauth/mcp/callback`. For a Control UI subpath, set `gateway.controlUi.basePath`.

A `tailnet` or specific `custom` address also requires the same port free on `127.0.0.1`.

<Warning>
In a container, an unset `bind` listens on `0.0.0.0`, so other containers on the network can reach it. Set `bind: "loopback"` to prevent that. Tailscale Serve and Funnel always use loopback. Any other bind requires auth.
</Warning>

### Authentication

Auth is on by default. Any bind other than loopback requires it. Onboarding generates a token.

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
- Failed browser sign-ins are always rate-limited, even on loopback.
- `OPENCLAW_HANDSHAKE_TIMEOUT_MS` sets the WebSocket handshake timeout and the minimum default wait for direct calls.

If access is denied, the message or log includes `[access-cause=...]`, and handshake details include `accessCause`. For an inactive record, revoked grant, or invalid profile, the client stops retrying. Select **Connect** once access is back. For `policy-unavailable`, `policy-set-changed`, and `plugin-lifetime-retired`, the Control UI retries after at least 30 seconds.

Auth mode changes need a Gateway restart. See [Config hot reload](/gateway/configuration/hot-reload#gateway-access-and-credentials) for what applies live.

### Roles

`gateway.roles` defines [named operator roles](/gateway/operator-scopes#named-operator-roles) for team Gateways. Leave it out if you work alone or share one secret. Setting `default` enforces roles for every signed-in user and rejects device or bootstrap tokens with no verified identity.

| Key                                                                   | Details                                                                                                                                                                                          |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `roles.default`, `roles.assignments.byGithubLogin`                    | [Role assignment](/gateway/operator-scopes#role-assignment)                                                                                                                                      |
| `definitions.<role>` `scopes`, `agents`, `sessions`, `workerProfiles` | [Role configuration](/gateway/operator-scopes#role-configuration)                                                                                                                                |
| `definitions.<role>.sandbox`                                          | `"inherit"` (default) or `"required"`. It sandboxes exec and file tools in new sessions, and is not whole-host isolation; see [sandbox exclusions](/gateway/operator-scopes#sandbox-exclusions). |
| `definitions.<role>.projects`                                         | [Project grants](/gateway/operator-scopes#project-grants)                                                                                                                                        |
| `definitions.<role>.modelPolicy`                                      | `sourceAgent`, `allow`, and `deny`. `{}` follows the source agent's primary and fallbacks; an empty `allow` denies all models. See [Model policy](/gateway/operator-scopes#model-policy).        |
| `definitions.<role>.accessPrograms.cyber`                             | `"daybreak_blue"`, `"daybreak_red"`, both, or `[]` for Standard only. See [Access program grants](/gateway/operator-scopes#access-program-grants).                                               |
| `definitions.<role>.accessPolicyPlugin`                               | Plugin ID that must authorize the role. Access is denied while that plugin is missing, disabled, or failing.                                                                                     |

`users.setRole` changes a person's role and disconnects their clients. For OpenClaw ID members, see [Member roles](/gateway/operator-scopes#openclaw-id-member-roles).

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

- **Privacy:** favicon and preview requests show linked sites the page address and the Gateway's IP address. No cookies are sent, and private addresses are blocked.
- **GitHub credential:** without `github.token`, OpenClaw uses `GH_TOKEN`, then `GITHUB_TOKEN`, for `github.com` only. For GitHub Enterprise, set `github.host` to match `gateway.github.host`. It is separate from `tools.github`. See [Gateway profile and GitHub credit](/concepts/user-model#gateway-profile-and-github-credit).
- `openclaw doctor --fix` removes the retired `controlUi.toolTitles` key.

### Terminal and CLI agents

| Key                                      | Default                             | Description                                                                                                                                                                                  |
| ---------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `terminal.enabled`                       | `true`                              | Admin-scoped operator terminal. It starts a host shell in the agent workspace with the Gateway's environment. Refused for agents with `sandbox.mode: "all"`. Disabling closes open sessions. |
| `terminal.shell`                         | `$SHELL`, or `%ComSpec%` on Windows | Shell executable for new terminals.                                                                                                                                                          |
| `terminal.detachedSessionTimeoutSeconds` | `300`                               | How long a disconnected terminal keeps running and stays reattachable through `terminal.attach`. `0` ends it immediately. Shorten this on shared or exposed hosts.                           |
| `cliAgents.enabled`                      | `true`                              | Show **CLI agents** in the new-session model picker and allow native CLI session creation. Also in **Settings → Infrastructure → Gateway**.                                                  |

A session you create in the terminal uses the folder you give it. It does not create a worktree. Call `worktrees.create` first if you want one.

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
| `nodes.commands.allow`, `nodes.commands.deny` | unset   | Adjust declared node commands. `deny` always wins.                                                                                                                                                                                            |
| `tools.deny`                                  | unset   | Extra tools blocked for HTTP `POST /tools/invoke`.                                                                                                                                                                                            |
| `tools.allow`                                 | unset   | Remove tools from the default HTTP deny list for owner and admin callers. `cron`, `gateway`, and `nodes` stay unavailable to non-owners.                                                                                                      |

For manual-only node pairing, set `sshVerify: false` and leave `autoApproveCidrs` unset.

These commands need an entry in `commands.allow`: `camera.snap`, `camera.clip`, `codex.exec-server.stdio.v1`, `screen.record`, `health.summary`, `sms.search`, and `sms.send`. Each Codex remote run also needs approval. Desktop sharing, Computer Control, and mobile UI control are turned on at the node instead. When a node changes its commands, reconnect it and approve the new request.

### Push relay

| Key                         | Env override                     | Default                           | Description                                                                                                |
| --------------------------- | -------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `push.apns.relay.baseUrl`   | `OPENCLAW_APNS_RELAY_BASE_URL`   | hosted relay for App Store builds | HTTPS URL of the external APNs relay. A custom URL must match the relay URL in a separately built iOS app. |
| `push.apns.relay.timeoutMs` | `OPENCLAW_APNS_RELAY_TIMEOUT_MS` | `10000`                           | Gateway-to-relay send timeout.                                                                             |

A device registered with one Gateway cannot be used by another. `OPENCLAW_APNS_RELAY_ALLOW_HTTP=true` permits a loopback HTTP relay for development only.

### Channel health monitor

Set `channels.<provider>.healthMonitor.enabled` to `false` to opt a channel out of health-monitor restarts. `channels.<provider>.accounts.<accountId>.healthMonitor.enabled` overrides it per account.

### HTTP authentication behind a proxy

Your reverse proxy can require HTTP Basic login while the Gateway requires its own credential. Send both:

- `Authorization: Basic …` for the proxy
- `X-OpenClaw-Gateway-Authorization: Bearer …` for the Gateway

Without a proxy login, `Authorization: Bearer …` still works. Do not send two different Gateway credentials.

Set up the proxy to:

- Forward `X-OpenClaw-Gateway-Authorization` unchanged on every route and method. Caddy and nginx normally do.
- Keep the response headers `X-OpenClaw-Gateway-Authorization-Accepted` and `X-OpenClaw-Gateway-Authorization-Rejected`. The Control UI uses them to tell whether a retry is safe.
- Send requests to the final Gateway URL. Requests with this credential do not follow redirects.

If the Control UI reports a failed write and cannot confirm the Gateway rejected it, check whether it happened before you retry.

A proxy login does not identify a user to the Gateway. For that, see [Trusted Proxy Auth](/gateway/trusted-proxy-auth). If chat connects but images or previews fail, update the Gateway.

### Disable file and image uploads

Set `gateway.uploads.enabled` to `false` (default `true`) to reject client file and image uploads:

```json5
{
  gateway: {
    uploads: { enabled: false },
  },
}
```

The change applies without a restart. A request with an upload is rejected whole, with `FORBIDDEN` and detail code `UPLOADS_DISABLED`. OpenAI-compatible APIs return status `403` with the same code.

| Blocked                                                             | Still available                                                    |
| ------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Chat, new-session, and companion attachments                        | Downloads and existing media                                       |
| Terminal uploads and inline avatars                                 | Agent-generated images and files                                   |
| Skill archive and folder uploads                                    | Text editing and text-only requests                                |
| Workboard attachments                                               | Channel-inbound media                                              |
| Node and tool invocations with new upload bytes                     | Server-local memory migration and worker file transfers            |
| OpenAI-compatible requests with image or file parts, including URLs | Retries of requests already accepted with the same idempotency key |

This is not a sandbox or data-loss protection. Shell access, file tools, and plugins have their own policies.

### OpenAI-compatible endpoints

- Admin HTTP RPC: off by default as the `admin-http-rpc` plugin. Enable the plugin to register `POST /api/v1/admin/rpc`. See [Admin HTTP RPC](/plugins/admin-http-rpc).
- Chat Completions: disabled by default. Enable with `gateway.http.endpoints.chatCompletions.enabled: true`.
- Responses API: `gateway.http.endpoints.responses.enabled`.
- Responses URL inputs: limit them with `gateway.http.endpoints.responses.maxUrlParts`, `gateway.http.endpoints.responses.files.urlAllowlist`, and `gateway.http.endpoints.responses.images.urlAllowlist`. An empty allowlist counts as unset; to disable URL fetching, set `gateway.http.endpoints.responses.files.allowUrl=false` and `gateway.http.endpoints.responses.images.allowUrl=false`.
- HSTS: `gateway.http.securityHeaders.strictTransportSecurity` sets the header on all responses. Set it only for HTTPS origins you control; use `false` to stop sending it. See [Trusted Proxy Auth](/gateway/trusted-proxy-auth#tls-termination-and-hsts).

### Multi-instance isolation

Give each Gateway its own config, state directory, and port. Keep ports at least 120 apart:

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

**Renewal.** Replace the certificate, key, or CA files and the Gateway loads them without disconnecting clients. If the new pair is invalid, it keeps the old one and logs the error. If the certificate is not valid yet, it switches when it becomes valid. `openclaw doctor` and `openclaw health` show that time. `gateway.reload.mode: "off"` stops this. Changing TLS settings or paths needs a restart.

**Pins.** If clients pin the certificate, update their pins before they reconnect to a new one.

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

- `"hybrid"` (default): apply changes live, and restart when a change needs it.
- `"off"`: apply nothing until you restart.

[`openclaw doctor --fix`](/cli/doctor) replaces the retired `"restart"` and `"hot"` values and removes `debounceMs` and `deferralTimeoutMs`. See [Config hot reload](/gateway/configuration/hot-reload).

---

## OpenClaw ID protocol

`gateway.openclawId` configures the experimental [OpenClaw ID remote access](/concepts/experimental-features#openclaw-id-remote-access). While it is off, the Gateway does not contact OpenClaw ID.

| Key                                         | Default | Description                                                                 |
| ------------------------------------------- | ------- | --------------------------------------------------------------------------- |
| `enabled`                                   | `false` | Labs switch for remote access.                                              |
| `protocol`                                  | `"v2"`  | Protocol for new setups and upgrades: `"v1"` or `"v2"`.                     |
| `issuerUrl`, `discoveryUrl`, `loaderDomain` | unset   | Services required for remote access.                                        |
| `relayUrl`, `relayUrls`                     | unset   | One iroh relay, or a nonempty list that overrides it.                       |
| `clientId`                                  | unset   | Public PKCE client that enables Sign in with OpenClaw ID in the Control UI. |
| `ownerDeviceInactivityDays`                 | `90`    | Days before an unused owner device is removed.                              |
| `memberDeviceInactivityDays`                | `30`    | Days before a member's unused browser is removed.                           |

Turning it on or off applies without a restart. Restart after changing any other setting here. To keep new setups on v1:

```json5 validate=false
{
  gateway: {
    openclawId: { enabled: true, protocol: "v1" },
  },
}
```

Existing v1 setups keep using v1 until you [upgrade remote access](/cli/id#upgrade-remote-access). They are offered the upgrade unless `protocol` is `"v1"`. After an upgrade you cannot go back to v1.

<Warning>
Back up the Gateway state and the `openclaw-id/` keys together. Keep the recovery kit somewhere else. If the keys are missing or do not match, remote access stops until you restore the originals.
</Warning>

Remote access needs `issuerUrl`, `discoveryUrl`, `loaderDomain`, and a relay. Signing in also needs `clientId`. Upgrades require HTTPS, even on localhost.

For first setup or an upgrade, sign in, save the kit, and confirm the binding, either locally or as an admin through a [personal sign-in](/concepts/experimental-features#turn-on-remote-access). An upgrade accepts only the OpenClaw ID that owns the claw. Clients call `openclawId.authority` with the actions `setup_key`, `setup_prepare`, and `setup_commit`, all on one connection. A personal sign-in sends its `idToken` with each action. If the Gateway answers `account_unconfirmed`, ask the person to confirm the account, then also send its ID as `ownerAccountId`.

While setup is unfinished, `openclawId.status` reports `link.linked: false`. Admins who can run setup also see `pendingSetup: { hostname, bindingDigest }`. To continue, call `setup_resume` with that digest, a fresh sign-in to the same OpenClaw ID, and a new code. Upgrades report `upgrade.state` instead.

Only one Gateway can use a registration at a time. After a crash, another copy may have to wait up to five minutes.

## `gateway.resources.profile`

```json5
{ gateway: { resources: { profile: "auto" } } }
```

| Profile          | Behavior                                                 |
| ---------------- | -------------------------------------------------------- |
| `auto` (default) | Uses `lean` below 8 GiB of memory, otherwise `standard`. |
| `standard`       | Faster.                                                  |
| `lean`           | Uses less memory. Long tasks can delay others.           |

Memory is the smaller of host RAM and the cgroup v2 limit. Cgroup v1 limits are not detected. Changes need a Gateway restart. Neither profile guarantees that the Gateway will not run out of memory.

`openclaw status` shows the active profile, the reason for it, and memory use. Clients can read the same data from the `diagnostics.lanes` RPC.

<a id="lean-startup" />
<a id="lean-worker-heap" />
<a id="lean-worker-memory-admission" />

### Lean mode

In `lean` mode, the first use of the model picker, session history, memory search, and plugin management can be slower. Scheduled jobs can start up to 60 seconds after startup on a busy Gateway.

Extra background work waits when memory use reaches a budget. Work is delayed, not dropped. Set your own budget with `memoryBudgetMiB`:

```json5
{ gateway: { resources: { profile: "lean", memoryBudgetMiB: 1024 } } }
```

The default budget is 85% of a cgroup v2 limit, or 40% of host RAM without one. It does not cover child processes. The Gateway warns when it goes over. `standard` ignores this key.
