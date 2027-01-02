---
summary: "Config fields for local and remote MCP servers, and how to sign in with OAuth"
title: "Transports and OAuth"
read_when:
  - Choosing a transport for a saved MCP server
  - Looking up a transport config field
  - Running or repairing the MCP OAuth login flow
---

An MCP server is either a local program (stdio) or a remote URL. These are the
fields you can set for each one under `mcp.servers.<name>`.

## Stdio transport

Starts a local program and talks to it over standard input and output.

| Field     | Description                          |
| --------- | ------------------------------------ |
| `command` | Program to start (required).         |
| `args`    | Command-line arguments, as an array. |
| `env`     | Extra environment variables.         |
| `cwd`     | Working directory.                   |

If your config still has `workingDirectory`, run `openclaw doctor --fix` to change it
to `cwd`.

**Docker.** For `docker run`, give the command and its arguments directly, not
through a shell script. OpenClaw then stops and removes the container when the
connection closes, and cleans up after a crash at the next Gateway start. Keep the
server in your config until that is done. If a log warning says that a container
could not be removed, check Docker and restart OpenClaw.

<Warning>
OpenClaw ignores `env` variables that can change how a program is loaded, such as `NODE_OPTIONS`, `PYTHONSTARTUP`, `PERL5OPT`, `RUBYOPT`, `BASHOPTS`, `KSH_ENV`, `LD_*`, `DYLD_*`, and `BASH_FUNC_*`, and logs a warning. It also ignores AWS variables that point to credential files, such as `AWS_CONFIG_FILE` and `AWS_SHARED_CREDENTIALS_FILE`. Ordinary tokens, API keys, and proxy variables work. If a server really needs a blocked variable, set it for the Gateway process.
</Warning>

## SSE / HTTP transport

Connects to a remote server with HTTP Server-Sent Events. This is the default for a
`url`. For the newer protocol, see
[Streamable HTTP transport](#streamable-http-transport). Both use these fields:

| Field                       | Description                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------- |
| `url`                       | HTTP or HTTPS URL (required).                                                               |
| `transport`                 | `"sse"` (default) or `"streamable-http"`.                                                   |
| `headers`                   | HTTP headers, for example for a token.                                                      |
| `connectionTimeoutMs`       | Time allowed to connect, in milliseconds.                                                   |
| `requestTimeoutMs`          | Time allowed for each request, in milliseconds.                                             |
| `auth: "oauth"`             | Use the sign-in from `openclaw mcp login`. A static `Authorization` header is then ignored. |
| `sslVerify`                 | Set to `false` only for a private HTTPS server that you trust.                              |
| `clientCert`, `clientKey`   | Certificate and key paths for mutual TLS.                                                   |
| `supportsParallelToolCalls` | The server can handle several tool calls at once.                                           |

For [trace propagation from the built-in agent](/gateway/opentelemetry/privacy-and-trace-context#mcp-tool-calls), set `mcp.traceparentOrigins` for HTTP trace IDs only or `mcp.traceContextTargets` for full HTTP or stdio trace context in the Gateway config, not in the server record.

Do not write tokens directly in the config. Use `${MCP_TOKEN}` and set the
environment variable. `openclaw mcp doctor` warns about literal secrets in `headers`
and `env`.

If the connection drops during a tool call, OpenClaw reports the failure and does not
repeat the call, because the tool may already have changed something.

## Streamable HTTP transport

Set `transport` to `"streamable-http"`. Without it, OpenClaw uses SSE.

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
          "Authorization": "Bearer ${MCP_TOKEN}"
        }
      }
    }
  }
}
```

If you have `type: "http"` from another MCP client, `openclaw mcp set` accepts it and
`openclaw doctor --fix` corrects it in an existing config.

OpenClaw supports servers that use MCP `2026-07-28` and older servers that use the
`initialize` handshake. A tool call that needs a form is refused unless the server
uses the older handshake and [MCP Apps](/cli/mcp/apps) is on.

### Long-running jobs

A server that uses MCP `2026-07-28` can answer a tool call with a job instead of a result ([MCP Tasks extension](https://github.com/modelcontextprotocol/ext-tasks)). OpenClaw follows the job for you:

- A job that takes longer than a few seconds moves to the background and appears under **Processes** in the chat. You can keep using the chat.
- When the job ends, the agent replies with the outcome, unless you stopped it. OpenClaw treats the result as outside content, like any other MCP result.
- A [Code Mode](/tools/code-mode) script that starts such a job stops with an error instead of getting a result. The result still arrives in the chat, where the agent can carry on with it.
- Stopping the request in the chat, or stopping the job under **Processes**, asks the server to cancel it. If the server does not confirm that the job stopped, OpenClaw says that it could not confirm it.
- If you press **Stop** too late, the MCP server may report that the job already succeeded or failed. If you still have access, **Processes** shows **Completed** or **Failed** and the process log keeps the result or error. The agent doesn’t reply.
- If the Gateway restarts or you change that server's settings, OpenClaw loses track of the job and says so in the chat. The server may still finish it, but the result does not arrive.
- If the job asks for input, OpenClaw cancels it.

Incognito chats, hidden subagents, automations, agents without the `process` tool, servers that each person signs in to separately, and tools that open an [MCP App](/cli/mcp/apps) wait for the job to finish instead of moving it to the background. A Codex or CLI runtime that connects to the server itself handles jobs in its own way.

## OAuth workflow

Use OAuth when the server supports it. By default, everyone who uses OpenClaw shares
one sign-in. To give each person their own account, see
[Separate accounts for each person](#separate-accounts-for-each-person).

1. Save the server with OAuth:

   ```bash
   openclaw mcp set docs '{"url":"https://mcp.example.com/mcp","transport":"streamable-http","auth":"oauth","oauth":{"scope":"docs.read"}}'
   ```

2. Sign in, and approve the request until the page says **You're connected.**

   ```bash
   openclaw mcp login docs
   ```

3. Check it. If it shows `authorization-required`, sign in again.

   ```bash
   openclaw mcp status --verbose
   ```

The next message can use the account; you do not need to restart the Gateway. You can
also ask the agent to connect in a direct chat and use its **Sign in** button.

To sign out, run `openclaw mcp logout docs`. If sign-in gets stuck, sign out and try
again.

<a id="use-the-manual-fallback-when-needed" />

### If the browser is on another device

If the page cannot load after you approve, copy its full address and pass it to the
CLI, or paste it into the chat where you started:

```bash
openclaw mcp login docs --callback-url 'http://127.0.0.1:18789/oauth/mcp/callback?code=abc123&state=<state>'
```

The code works once. If the Gateway is stopped, use the `code` value from the address
instead, and `--issuer` if the address contains `iss`:

```bash
openclaw mcp login docs --code abc123 --issuer https://accounts.example.com
```

With `gateway.publicOrigin` set, the browser returns to
`<gateway.publicOrigin>/oauth/mcp/callback`, which also works from other devices.
Otherwise it returns to `http://127.0.0.1:<gateway-port>/oauth/mcp/callback`.

### Sign-in problems

| Problem                                   | Fix                                                                |
| ----------------------------------------- | ------------------------------------------------------------------ |
| `invalid_redirect_uri`                    | Ask the provider to allow OpenClaw's callback address.             |
| `invalid_scope`                           | Check which scopes the provider supports.                          |
| `insufficient_scope`                      | Run `openclaw mcp login <name>` again to approve more permissions. |
| An error names `oauth.strictScope`        | If you accept the scope, list it and sign in again.                |
| An older sign-in shows as needing sign-in | Sign in again once.                                                |
| Files remain in `<state-dir>/mcp-oauth/`  | Run `openclaw doctor --fix` to import them.                        |

Sign-ins are stored in `<state-dir>/state/openclaw.sqlite`. Protect this file: it
contains access and refresh tokens.

### Set a maximum for OAuth scopes

By default, `oauth.scope` is what OpenClaw asks for first. The server can ask for more
later, and OpenClaw adds `offline_access` when the provider supports it. To make
`oauth.scope` a hard maximum, set `oauth.strictScope`:

```json5
{
  mcp: {
    servers: {
      docs: {
        url: "https://mcp.example.com/mcp",
        transport: "streamable-http",
        auth: "oauth",
        oauth: {
          scope: "docs.read",
          strictScope: true,
        },
      },
    },
  },
}
```

- OpenClaw asks for exactly the listed scopes, separated by spaces. If the server asks
  for another scope, that request fails with an error that says so. The current sign-in
  keeps working for everything else.
- When a sign-in is refused, look for the scope name in the error from `openclaw mcp login`
  or **Settings → MCP**. For a refused tool request, look up the scope with your provider
  or in the MCP server's documentation. The Gateway log shows the server and the reason.
- `offline_access` has no exception. If your provider needs it to keep you signed in,
  list it before you sign in.
- Use the scope names that the provider returns, with the same upper and lower case. If
  a sign-in or a token refresh returns a name that is not listed, OpenClaw does not save
  the new token. If you accept the scope, add it to the list. Sign-in errors
  show `***` for some parts, such as everything after `?`, `#`, or `=`. Get the full name
  from your provider.
- When OpenClaw renews a sign-in, it asks only for the listed scopes that the provider
  reported for it.
- If a saved sign-in covers only part of the list, for example after you add a scope,
  ask for the full list: open the server in **Settings → MCP** and select **Sign in**, or
  run `openclaw mcp login <name>`. The server stays signed in, and the existing grant
  stays saved until OpenClaw can confirm and save the new grant. The provider can still
  grant a narrower set. **Sign in** then stays available, and another explicit sign-in may
  ask for consent again.
- For a browser sign-in, including a code pasted into the CLI or Settings, the token
  response must report a nonempty scope. A narrower grant is fine. RFC 6749 allows the
  provider to omit an unchanged scope, but OpenClaw's sign-in link only records what
  OpenClaw prepared. It cannot confirm what request reached the provider.
  If the scope cannot be confirmed, the operator should check whether the provider reports
  granted scopes. If you have a per-requester sign-in, contact your operator.
- OpenClaw saves only scopes that it asked for. If a renewal, or a sign-in that you
  started before you changed the list, returns another listed scope, OpenClaw does not
  save the new token. Sign in again to ask for the full list.
- An existing sign-in needs a new sign-in if it has a scope that is not listed, or if
  its scopes were never recorded. The same happens when you remove a scope from the list.
- If a sign-in already needed a new sign-in before you set `strictScope`, it still does.
  The new sign-in asks only for the listed scopes.

Some providers need a new sign-in under `strictScope` where they would otherwise keep
renewing the current one:

- The provider refuses a renewal that names scopes.
- The provider keeps renewing only with `offline_access`, and you did not list it.
- The provider grants `offline_access` but does not report it, so OpenClaw leaves it out
  of the renewal.
- The provider returns an empty scope or a scope that OpenClaw did not ask for.

The request that needs the account then fails with an error. Sign in again in
**Settings → MCP** or with `openclaw mcp login <name>`. You can also ask the agent to
connect in a direct chat and use its **Sign in** button. Automations that use the server
fail until someone signs in again.

`strictScope` relies on the scopes that the provider reports. It does not revoke access
that you already granted at the provider; do that in the provider's account settings.
You cannot combine it with `oauth.authProfileId` or use it for node host servers. It
also has no effect when a plugin supplies the server's credentials.

Before you go back to an OpenClaw version without this setting, remove `strictScope` from
every server. Older versions reject a config that contains it, even when it is `false`:

```bash
openclaw config unset mcp.servers.docs.oauth.strictScope
```

Without it, `oauth.scope` is no longer a maximum.

### Use an existing auth profile

If OpenClaw already has an auth profile for the service, set `oauth.authProfileId`
instead of signing in again:

```bash
openclaw mcp set docs '{"url":"https://mcp.example.com/mcp","transport":"streamable-http","auth":"oauth","oauth":{"authProfileId":"docs:mcp"}}'
```

### Separate accounts for each person

Set `oauth.identity: "per-requester"` so that each person connects their own account.
This needs `gateway.publicOrigin`, the HTTPS address of your Gateway. Plain HTTP works
only for `localhost`, `127.0.0.1`, or `[::1]`. You cannot combine it with
`oauth.authProfileId`.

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

When someone first uses the server, OpenClaw gives them a sign-in link. After they
sign in, they repeat the request. In the Control UI, they can ask the agent to connect
the server.

- Settings, `mcp login`, and `mcp logout` manage only the shared sign-in.
- Scheduled jobs and subagents cannot use a person's account.

<Warning>
Anyone in the chat who opens a sign-in link connects their own account to the person the link was made for. Use this only in private chats or with people who trust each other.
</Warning>

### Control UI callback relay

When you sign in from the Control UI, the provider normally sends the browser back to
`/oauth/provider/callback` on your Gateway. Some providers allow only the addresses listed in a public client
document (`oauth.clientMetadataUrl`). If your Gateway is not listed, a relay page on
the same site as that document can forward the browser instead. For
`https://client.example.com/openclaw.json`, the document must list
`https://client.example.com/oauth/relay/callback`.

The relay page asks you to confirm your Gateway address first. Check it carefully, and
use only a client document from a site you trust: its relay page sees the
authorization code. `openclaw mcp login` and separate accounts do not use the relay.

## Codex

For servers that Codex connects to, `connectionTimeoutMs` limits startup and
`requestTimeoutMs` limits tool calls. Without them, Codex uses its own defaults.

For a local Codex app-server using OpenClaw operator OAuth, you can keep the same
thread when the access token renews. Codex keeps the HTTP headers it received
when the thread started, even after an MCP reload. Until Codex supports resolving
credentials before each request, OpenClaw uses an authenticated loopback adapter
for that server and sign-in only. Codex 0.180.0 or newer uses a direct,
authenticated local connection even when outbound proxies are configured. Older
custom app-servers keep their previous connection behavior.

An existing saved thread adopts the adapter only when its server, account and
tool policy still match and Codex confirms that the old configuration unloaded.
If another native client keeps the thread loaded, close that subscription and
retry; OpenClaw preserves the saved thread. Changed server or tool policy keeps
the normal new-thread or approval behavior. Existing incognito threads retain
their previous connection until they are replaced.

For same-origin startup or event-stream redirects, use HTTPS unless the server
URL uses `localhost` or an IP address. Redirects apply only to that request. If
the server redirects tool calls, configure the final MCP URL directly. OpenClaw
never retries redirected or rejected tool calls automatically. Each JSON-RPC
request can contain up to 10 MiB, including any encoded attachments.

Signing out or replacing the grant stops delivery on the old connection. If a
separate process changes the grant, an idle stream can stay open until the next
event arrives. OpenClaw checks the grant again and closes the stream without
delivering that event. Removing the server from the session or disconnecting
the app-server also closes its streams.

## Related

- [Connect MCP servers](/tools/mcp)
- [Manage saved MCP servers](/cli/mcp/registry)
- [MCP configuration](/gateway/config-extensions#mcp)
