---
summary: "Stdio, SSE/HTTP, and Streamable HTTP transport fields plus the MCP OAuth workflow"
title: "Transports and OAuth"
read_when:
  - Choosing a transport for a saved MCP server
  - Looking up a transport config field
  - Running or repairing the MCP OAuth login flow
---

These are the transport shapes a saved MCP server definition can use, and the
OAuth workflow that HTTP transports can authenticate with.

When Codex owns the MCP connection, explicit `connectionTimeoutMs` values control
startup, including initialization and initial tool discovery, and
`requestTimeoutMs` values control tool calls. OpenClaw preserves millisecond
precision when converting these values to Codex's seconds-based settings; unset
values keep Codex's defaults. The `supportsParallelToolCalls` hint is also
forwarded. Codex can additionally run tools with a `readOnlyHint` annotation in
parallel.

## Stdio transport

Launches a local child process and communicates over stdin/stdout.

| Field                      | Description                       |
| -------------------------- | --------------------------------- |
| `command`                  | Executable to spawn (required)    |
| `args`                     | Array of command-line arguments   |
| `env`                      | Extra environment variables       |
| `cwd` / `workingDirectory` | Working directory for the process |

Shutdown can force a slow anchor and relay to exit after their control, output,
and lineage pipes close. A still-live anchor is killed and reaped through its
relay. If the anchor group is already gone, the host can kill an unresponsive
relay directly. The host then confirms actual exit and group disappearance. Confirmed cleanup
completes normally; a later connection starts a fresh server. Unconfirmed cleanup still reports an error with the missing
closure facts, elapsed time, and any failed signal delivery. The cleanup deadline
does not change when shutdown escalates.

For a supported `docker run` command, OpenClaw assigns container ownership labels
and a temporary Docker CID file. Closing the connection sends the container's
configured stop signal with the existing two-second stdio grace, then removes
that exact container through the same Docker daemon, including when initialization
times out. On Gateway startup, OpenClaw also reclaims labeled containers from a previous
Gateway whose process is proven to have exited. Containers without this state
directory's ownership label are left alone; an unavailable daemon or an unknown
process identity produces a warning and preserves the container.

Connection deadlines stay unchanged. If Docker is still creating a container,
cleanup retains its client and exclusive state ownership until Docker reports
the container ID or the client exits. A warning identifies pending cleanup.
Unconfirmed removal also retains state ownership; inspect Docker and restart the
owning OpenClaw process before retrying.

This also supports a single literal `sh -c 'exec docker run ...'` wrapper.
Shell expansions, pipelines, additional commands, unknown Docker options, existing
CID files, and `openclaw.mcp.*` label conflicts disable automatic container custody
and produce a warning. The original command still runs. Use a direct `docker run`
argument array for predictable cleanup. Recovery inspects only Docker daemons
referenced by the current enabled MCP configuration, so retain the server definition
until any containers from an interrupted Gateway have been reclaimed.

<Warning>
**Stdio env safety filter**

OpenClaw rejects interpreter-startup, loader-hijack, and shell-init env keys before spawning a stdio MCP server, even if they appear in a server's `env` block. This uses the same host environment security policy as other OpenClaw-spawned processes: it blocks known interpreter startup hooks (for example `NODE_OPTIONS`, `PYTHONSTARTUP`, `PERL5OPT`, `RUBYOPT`, `BASHOPTS`, `KSH_ENV`), shared-library and function-injection prefixes (`DYLD_*`, `LD_*`, `BASH_FUNC_*`), and similar runtime-control variables. Startup drops these silently and logs a warning so they cannot inject an implicit prelude, swap the interpreter, enable a debugger, or hijack the dynamic linker against the stdio process. An explicit allowlist keeps ordinary MCP credential env vars usable (`GITHUB_TOKEN`, `GH_TOKEN`, `GITLAB_TOKEN`, `NPM_TOKEN`, `NODE_AUTH_TOKEN`, `DATABASE_URL`, `MONGODB_URI`, `REDIS_URL`, `AMQP_URL`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`), along with ordinary proxy and server-specific env vars (`HTTP_PROXY`, custom `*_API_KEY`, etc.). The exact blocked-key set follows the shared host environment security policy.

The same filter applies to SecretRef-backed entries.
</Warning>

## Stdio environment SecretRefs

Core stdio MCP servers accept complete-field [SecretRefs](/gateway/secrets/secretref-contract)
in `mcp.servers.<name>.env.<key>`, alongside existing scalar values:

```json5
{
  mcp: {
    servers: {
      localTools: {
        command: "example-mcp-server",
        env: {
          API_KEY: { source: "store", provider: "default", id: "LOCAL_MCP_API_KEY" },
        },
      },
    },
  },
}
```

Only enabled, effective stdio servers and allowed environment keys resolve refs.
The safety filter above still applies: blocked keys do not execute a provider.
Provider output is terminal data, not another template or reference, and must be
a non-NUL string. Existing scalar normalization and environment substitution are
unchanged. An unresolved explicit ref fails before spawn; it never falls back to
the inherited environment.

The shared secrets snapshot keeps these values opaque, even when model-provider
sentinels are disabled. The final launch boundary gives plaintext only to the
intended MCP child's environment, without modifying the Gateway's environment.
This is not process isolation: that child can read and use its credential.

Use `openclaw secrets reload` after source rotation. The existing per-server
cold/stale/strict/forced-cold policy applies, not guaranteed revocation. Successful
activation retires only changed connections/processes, including affected
in-flight calls; failed calls are never replayed. Saving configuration is not
proof it has been applied to a running connection.

These refs use the same Gateway-owned tool bridges and native-export restrictions
as header refs below. No upstream credential is written into generated CLI config
or argv. Node Host MCP env remains scalar-only; Gateway refs are not exported to
remote nodes. Auxiliary native App/fork, Agents API, and native non-tool parity
remain unsupported.

## SSE / HTTP transport

Connects to a remote MCP server over HTTP Server-Sent Events.

| Field                       | Description                                                      |
| --------------------------- | ---------------------------------------------------------------- |
| `url`                       | HTTP or HTTPS URL of the remote server (required)                |
| `headers`                   | Optional key-value map of HTTP headers (for example auth tokens) |
| `connectionTimeoutMs`       | Per-server connection timeout in ms (optional)                   |
| `requestTimeoutMs`          | Per-server MCP request timeout in milliseconds                   |
| `auth: "oauth"`             | Use MCP OAuth credentials saved by `openclaw mcp login`          |
| `sslVerify`                 | Set false only for explicitly trusted private HTTPS endpoints    |
| `clientCert` / `clientKey`  | mTLS client certificate and key paths                            |
| `supportsParallelToolCalls` | Hint that concurrent calls are safe for this server              |

Example:

```json
{
  "mcp": {
    "servers": {
      "remote-tools": {
        "url": "https://mcp.example.com",
        "auth": "oauth",
        "requestTimeoutMs": 20000,
        "headers": {
          "Authorization": "Bearer <token>"
        }
      }
    }
  }
}
```

Sensitive values in `url` (userinfo) and `headers` are redacted in logs and status output. `openclaw mcp doctor` warns when sensitive-looking `headers` or `env` entries contain literal values, so operators can move those values out of committed config.

Doctor checks the authored values, including values from `$include` files, before environment substitution. References such as `${MCP_TOKEN}` and `Bearer ${MCP_TOKEN}` do not trigger the literal-value warning when the variable is set. Nonempty literal fallbacks such as `${MCP_TOKEN:-literal-token}`, escaped placeholders, and literal text around references still warn; `Bearer` and `Basic` auth scheme prefixes are allowed. Connection probes still use the resolved values.

If a legacy SSE message endpoint returns HTTP 404, or a stateful Streamable HTTP
session expires, OpenClaw retires that connection and reconnects on the next
discovery. The failed call is reported without replaying it, because a tool may
have already changed state before the connection failed.

## Static header SecretRefs

Core HTTP MCP servers accept structured [SecretRefs](/gateway/secrets/secretref-contract)
in `mcp.servers.<name>.headers.<header>` alongside existing string, number, and
boolean values:

```json5
{
  mcp: {
    servers: {
      docs: {
        url: "https://mcp.example.com/mcp",
        transport: "streamable-http",
        headers: {
          Authorization: {
            source: "store",
            provider: "default",
            id: "DOCS_MCP_AUTHORIZATION",
          },
        },
      },
    },
  },
}
```

The reference supplies the **complete header value**, including `Bearer ` when
required. OpenClaw does not interpolate or expand the provider's result. The
existing scalar environment-substitution rules remain unchanged.

The secrets runtime resolves active references into an in-memory snapshot. HTTP
SDK configuration receives opaque, process-local values; the guarded MCP fetch
materializes them only for the configured resource origin. Reference-backed
headers are not forwarded to another origin after a redirect. Existing SSRF,
TLS, OAuth, and requester-authorization rules remain in force.

Disabled servers and static Authorization headers replaced by `auth: "oauth"`
do not resolve their inactive references. A retryable failure isolates an eligible
server; an unchanged owner can retain last-known-good credentials under the
[existing secrets policy](/gateway/secrets/runtime-model). Invalid configuration,
invalid header values, and strict policy failures still reject activation.

After source rotation, use `openclaw secrets reload` for the running Gateway.
Successful activation retires affected connections; their next acquisition uses
the new credential. Unaffected connections remain available. An interrupted
tool call is reported, never automatically replayed.

A saved store edit is not proof of runtime revocation. If refresh fails, the
previous runtime may still be active; distinguish **saved** from **applied**
before relying on the new value.

Reference-backed servers must remain Gateway-owned when exposed through a
supported CLI bridge. OpenClaw does not export their resolved upstream keys or
process-local opaque values into native CLI configuration or arguments.
CLI chat turns use the existing scoped loopback tool bridge; the Codex app-server
uses Gateway-owned tool materialization. These routes preserve their existing tool
policy and approval behavior. Native Codex App/fork projection and Agents API
forwarding do not support SecretRef-backed servers and report that limitation
instead of exporting plaintext. This does not add native resources, prompts, or
App capabilities to a tool-only bridge.

`nodeHost.mcp.servers` remains scalar-only. Plugin-owned surfaces, such as ACPX
MCP environment inputs, retain their separate contracts. Older OpenClaw versions
cannot parse these core header or env reference objects; plan any downgrade
before saving them.

## OAuth workflow

OAuth is for HTTP MCP servers that advertise the MCP OAuth flow. Static `Authorization` headers are ignored for a server while `auth: "oauth"` is enabled. By default, OAuth credentials are shared and operator-managed. Credentials saved by `openclaw mcp login` work with embedded MCP, CLI runners, and the local Codex app-server.

Native MCP OAuth sessions live in the owner-only shared SQLite database at `<state-dir>/state/openclaw.sqlite` (`mcp_oauth_stores`). The row can contain access and refresh tokens, dynamic client registration secrets, discovery metadata, and the temporary PKCE verifier. Refresh, login, and logout use the same SQLite lease, so parallel OpenClaw processes cannot consume one refresh token or resurrect a logged-out session.

When a server has no client registration for OpenClaw yet, OpenClaw registers itself with the server's authorization server as `OpenClaw MCP` and sends the OpenClaw homepage and logo, which the server can show on its consent screen. A saved sign-in keeps the registration it was created with. A consent screen picks up changed registration details only after OpenClaw registers again, for example after `openclaw mcp logout <name>` and a new sign-in.

Upgrades from the retired `<state-dir>/mcp-oauth/*.json` store are handled only by `openclaw doctor --fix`. Runtime code never reads, writes, or falls back to those files.

Until shared credentials are available, OpenClaw withholds that server's account tools instead of failing the agent turn. The owner can ask the agent to connect in a direct chat and get a sign-in button with the same reply (**Sign in** in the Control UI, `Connect <name>` in other channels), or run `openclaw mcp login <name>` while the Gateway runs. The sign-in address goes only to the button, never into the model's text. This also renews a credential that needs sign-in again, even one first signed in through another callback; its saved tokens stay until the new sign-in completes. After approval, send another message to use the server; no Gateway restart is needed. Shared sign-in buttons are not posted in group chats.

If a server rejects a token with `insufficient_scope`, OpenClaw preserves the requested scope and asks for `openclaw mcp login <name>` instead of repeating a refresh that cannot grant new scope. That login starts a new authorization request while keeping the previous token until replacement credentials are saved.

When a remote MCP service is already backed by a separate OpenClaw refresh-capable auth profile, you can optionally set `oauth.authProfileId`. OpenClaw refreshes either credential source before runtime projection and passes only the current access token to the downstream MCP client.

Set `oauth.identity: "per-requester"` when every authenticated sender should connect a separate account. Per-requester OAuth requires an HTTP server URL and cannot use `oauth.authProfileId`. Configure `gateway.publicOrigin` as the externally reachable HTTPS origin of the Gateway; HTTP is accepted only for literal loopback hosts (`localhost`, `127.0.0.1`, or `[::1]`) during local development. The provider redirects to `<gateway.publicOrigin>/oauth/mcp/callback` after authorization.

```json5
{
  gateway: {
    publicOrigin: "https://gateway.example.com",
  },
  mcp: {
    servers: {
      docs: {
        url: "https://mcp.example.com/mcp",
        transport: "streamable-http",
        auth: "oauth",
        oauth: {
          identity: "per-requester",
          scope: "docs.read",
        },
      },
    },
  },
}
```

The per-requester flow is sender-driven:

1. The sender calls a tool from the server before connecting an account.
2. OpenClaw returns a sign-in link for that sender instead of exposing another sender's credentials.
3. The provider redirects through the Gateway callback. After the callback succeeds, the sender retries the tool call with their connected account.

In authenticated Control UI chat, ask the agent to connect the server to get
an OAuth link for your current verified profile. Verified people using Gateway
chat through a trusted proxy or calling the OpenAI-compatible APIs use the same
personal account as MCP Apps. This does not change transport sender IDs or turn
attribution. If you previously connected through a shared Gateway backend identity,
sign in once as yourself; the existing backend credential is not copied or deleted.

Settings → MCP and the CLI still manage shared operator credentials, not personal
connections. Scheduled work and subagents do not inherit a person's account. If
several people steer the same ongoing browser turn, start a new turn before
requesting personal access.

For per-requester accounts, missing `gateway.publicOrigin` is reported by the sign-in result and `openclaw doctor`. Shared operator sign-in instead falls back to the Gateway's loopback address. `openclaw mcp login` and `openclaw mcp logout` manage only shared credentials, not per-requester accounts.

Sign-in links are single-use bearer links: any chat participant who opens one connects their own account to the sender the link was issued for. Use per-requester OAuth only on mutually trusted chat surfaces or in a private session; a requester-private sign-in handoff is tracked as follow-up work.

The shared operator flow uses the following commands:

<Steps>
  <Step title="Save the server">
    Add or update the server with `auth: "oauth"` and any optional OAuth metadata.

    ```bash
    openclaw mcp set docs '{"url":"https://mcp.example.com/mcp","transport":"streamable-http","auth":"oauth","oauth":{"scope":"docs.read"}}'
    ```

    For an auth-profile-backed bearer, save the profile binding:

    ```bash
    openclaw mcp set docs '{"url":"https://mcp.example.com/mcp","transport":"streamable-http","auth":"oauth","oauth":{"authProfileId":"docs:mcp"}}'
    ```

  </Step>
  <Step title="Start login">
    Run login to create the authorization request.

    ```bash
    openclaw mcp login docs
    ```

    With the Gateway running, login asks that Gateway to create the sign-in link and prints it. The provider redirects to `<gateway.publicOrigin>/oauth/mcp/callback`, or to `http://127.0.0.1:<gateway-port>/oauth/mcp/callback` without a public origin. Approve the request until the page says **You're connected.** The Gateway saves credentials in shared SQLite and the next agent turn can use them.

    With the Gateway stopped, login keeps its local loopback flow: it starts a callback listener and waits for the browser to return. In an interactive terminal it also asks for the address the browser ended on, so a browser on another device can finish by pasting it; whichever answer comes first completes sign-in. Offline login resolves configured `mcp.servers`; the running Gateway can also resolve plugin-declared servers.

    If the OAuth server rejects dynamic client registration, offline login reports the HTTP status and any recognized OAuth error code instead of printing a sign-in URL. Check the provider's client registration settings before retrying.

    Providers may register an HTTP loopback callback without a port, as allowed by RFC 8252. OpenClaw retains that registration for the same `127.0.0.1`, `[::1]`, or `localhost` callback while sending the listener's port in authorization and token requests. Other callback components must match; non-loopback callbacks still require an exact match.

  </Step>
  <Step title="Use the manual fallback when needed">
    With a running Gateway, if the browser is on another device and cannot load the loopback callback, copy the complete failed redirect address. Paste it into the direct chat that started sign-in, or pass it to the CLI:

    ```bash
    openclaw mcp login docs --callback-url 'http://127.0.0.1:18789/oauth/mcp/callback?code=abc123&state=<state>'
    ```

    Keep the entire URL, including `state` and any `iss` value. The code is single-use and bound to the original state and PKCE verifier.

    For an offline CLI attempt only, use the returned code with `--code`. If the redirect includes `iss`, pass its exact decoded value with `--issuer`:

    ```bash
    openclaw mcp login docs --code abc123 --issuer https://accounts.example.com
    ```

  </Step>
  <Step title="Check authorization">
    Use status or doctor to confirm that tokens are present and do not require additional authorization. If status reports `authorization-required` or doctor asks for additional authorization, run `openclaw mcp login <name>` again.

    ```bash
    openclaw mcp status --verbose
    openclaw mcp doctor docs --probe
    ```

  </Step>
  <Step title="Clear credentials">
    Logout removes stored OAuth credentials but keeps the saved server definition.

    ```bash
    openclaw mcp logout docs
    ```

  </Step>
</Steps>

If the provider rotates tokens or the authorization state gets stuck, run `openclaw mcp logout <name>`, then repeat `login`. `logout` can clear credentials for a saved HTTP server even after `auth: "oauth"` has been removed from config, as long as the server name and URL still identify the credential store entry.

## Streamable HTTP transport

`streamable-http` is an additional transport option alongside `sse` and `stdio`. It uses HTTP streaming for bidirectional communication with remote MCP servers.

On each `streamable-http` connection, OpenClaw first sends `server/discover`. A server that offers `2026-07-28` can use that protocol. A legacy-only counteroffer can select the `initialize` handshake. OpenClaw also tries that handshake when an older server rejects or leaves the discovery probe unanswered. A version error that lists modern revisions with no modern overlap ends the attempt, including when it also lists an older revision. OpenClaw waits up to 5 seconds (or half of `connectionTimeoutMs`, if shorter) for that answer. A sign-in or token refresh that fails is not tried a second time. Ordinary session tools use the `initialize` handshake over `stdio` and `sse`.

Ordinary session tools return completed actions and server refusals on `2026-07-28`. A server can defer work using only its request state. An embedded request for client input ends the call. Operations that require form confirmation remain refused even with the [MCP Apps host](/cli/mcp/apps) enabled. Servers using the legacy handshake retain URL elicitation and can request forms when the Apps host is enabled.

| Field                       | Description                                                                            |
| --------------------------- | -------------------------------------------------------------------------------------- |
| `url`                       | HTTP or HTTPS URL of the remote server (required)                                      |
| `transport`                 | Set to `"streamable-http"` to select this transport; when omitted, OpenClaw uses `sse` |
| `headers`                   | Optional key-value map of HTTP headers (for example auth tokens)                       |
| `connectionTimeoutMs`       | Per-server connection timeout in ms (optional)                                         |
| `requestTimeoutMs`          | Per-server MCP request timeout in milliseconds                                         |
| `auth: "oauth"`             | Use MCP OAuth credentials saved by `openclaw mcp login`                                |
| `sslVerify`                 | Set false only for explicitly trusted private HTTPS endpoints                          |
| `clientCert` / `clientKey`  | mTLS client certificate and key paths                                                  |
| `supportsParallelToolCalls` | Hint that concurrent calls are safe for this server                                    |

OpenClaw config uses `transport: "streamable-http"` as the current spelling. CLI-native MCP `type: "http"` values are accepted when saved through `openclaw mcp set` and repaired by `openclaw doctor --fix` in existing config, but `transport` is what embedded OpenClaw consumes directly.

Example:

```json
{
  "mcp": {
    "servers": {
      "streaming-tools": {
        "url": "https://mcp.example.com/stream",
        "transport": "streamable-http",
        "connectionTimeoutMs": 10000,
        "requestTimeoutMs": 30000,
        "headers": {
          "Authorization": "Bearer <token>"
        }
      }
    }
  }
}
```

<Note>
Registry commands do not start the channel bridge. Only `probe` and `doctor --probe` open a live MCP client session to prove the target server is reachable.
</Note>
