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

For [trace propagation from the built-in agent](/gateway/opentelemetry/privacy-and-trace-context#mcp-tool-calls), set `mcp.traceparentOrigins` in the Gateway config, not in the server record.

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

If a server is turned off for everyone but on in one chat, connect from that chat and
keep the server on there until the page says you're connected. Turning it off first
makes the sign-in link expire; turn the server back on there and ask for a new link.
While the Gateway runs, `openclaw mcp login` refuses a server that is turned off in
**Settings → MCP**.

You cannot connect such a server from an Incognito chat, because OpenClaw does not save
which Incognito chat started a sign-in. Sign in from an ordinary chat first, then use the
server in the Incognito chat.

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

If the server is turned off for everyone and you started from a chat that had it on, only
the Gateway can finish the sign-in. Start it and open the address again. Or leave it
stopped and run `openclaw mcp login docs` for a new sign-in.

With `gateway.publicOrigin` set, the browser returns to
`<gateway.publicOrigin>/oauth/mcp/callback`, which also works from other devices.
Otherwise it returns to `http://127.0.0.1:<gateway-port>/oauth/mcp/callback`.

### Sign-in problems

| Problem                                   | Fix                                                                                    |
| ----------------------------------------- | -------------------------------------------------------------------------------------- |
| `invalid_redirect_uri`                    | Ask the provider to allow OpenClaw's callback address.                                 |
| `invalid_scope`                           | Check which scopes the provider supports.                                              |
| `insufficient_scope`                      | Run `openclaw mcp login <name>` again to approve more permissions.                     |
| An older sign-in shows as needing sign-in | Sign in again once.                                                                    |
| The server names no sign-in provider      | Ask the provider to publish [metadata for your issuer](#pre-registered-oauth-clients). |
| Files remain in `<state-dir>/mcp-oauth/`  | Run `openclaw doctor --fix` to import them.                                            |

Sign-ins are stored in `<state-dir>/state/openclaw.sqlite`. Protect this file: it
contains access and refresh tokens.

### Use an existing auth profile

If OpenClaw already has an auth profile for the service, set `oauth.authProfileId`
instead of signing in again:

```bash
openclaw mcp set docs '{"url":"https://mcp.example.com/mcp","transport":"streamable-http","auth":"oauth","oauth":{"authProfileId":"docs:mcp"}}'
```

### Pre-registered OAuth clients

If the provider requires your own OAuth app, set `auth: "oauth"` and add the app's
client ID and exact issuer to the server's `oauth` settings. For a confidential client,
use a [SecretRef](/gateway/secrets) for the secret:

The issuer must use HTTPS, except that a loopback issuer may use HTTP.
Copy it exactly as the provider publishes it; a trailing slash counts.
Unless the issuer is the root of the MCP server's own origin, such as
`https://mcp.example.com`, the server must publish protected-resource metadata that lists
that issuer. This includes an issuer with a path on the same origin. Without the metadata,
sign-in stops before using any credentials. Ask the provider to publish it, or connect
through a bridge.
With a client secret, sign-in and refresh always verify the certificates of the issuer and
token endpoint, even with `sslVerify: false`. For a private CA, set
[`NODE_EXTRA_CA_CERTS`](/help/environment) to its PEM file before OpenClaw starts.

```json5 validate=false
{
  clientId: "your-client-id",
  issuer: "https://accounts.google.com",
  clientSecret: { source: "env", provider: "default", id: "MCP_CLIENT_SECRET" },
}
```

Register the exact callback URL for each way you sign in:

| Sign-in                                     | Callback                                                             |
| ------------------------------------------- | -------------------------------------------------------------------- |
| Chat, or `mcp login` with a running Gateway | `/oauth/mcp/callback` on your Gateway                                |
| Settings                                    | `/oauth/provider/callback` on your Gateway                           |
| `mcp login` with the Gateway stopped        | `oauth.redirectUrl` (default `http://127.0.0.1:8989/oauth/callback`) |

If you set `oauth.redirectUrl`, it must match the callback used for sign-in. Changing
the client or issuer requires a new sign-in. The client secret stays out of the stored
sign-in record. This works only for the shared sign-in, and you cannot combine it with
`oauth.authProfileId` or `oauth.clientMetadataUrl`. Set it on a remote server in
`mcp.servers`; stdio and node-hosted servers reject it.

For a pre-registered Google client, OpenClaw adds `access_type=offline` and `prompt=consent` at sign-in so Google can issue a new refresh token each time, including after `mcp logout`. Google shows its consent screen at every sign-in. [Google's offline access documentation](https://developers.google.com/identity/protocols/oauth2/web-server#offline) (checked December 26, 2026).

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

## Related

- [Connect MCP servers](/tools/mcp)
- [Manage saved MCP servers](/cli/mcp/registry)
- [MCP configuration](/gateway/config-extensions#mcp)
