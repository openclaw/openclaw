---
summary: "Connect ChatGPT and Claude to your Gateway through the opt-in MCP relay plugin"
read_when:
  - Connecting a remote MCP client to your OpenClaw Gateway
  - Pairing or revoking a ChatGPT or Claude connector
  - Showing the full Control UI in ChatGPT
title: "MCP Relay"
---

# MCP Relay

The bundled `mcp-relay` plugin connects your Gateway to
`https://mcp.openclaw.ai` over an outbound WebSocket. Remote MCP clients such as
ChatGPT, Codex, and Claude connect to `https://mcp.openclaw.ai/mcp`. You do not
need to expose a Gateway port to the internet. In ChatGPT and Codex, OpenClaw
appears in the sidebar with your Gateway's full Control UI, and one connection
can switch between several Gateways.

The plugin is **disabled by default**. Each client also needs access that you
approve through **Sign in with your Gateway** or a single-use pairing code.

## Set up the Gateway

Enable the bundled plugin, then check its connection:

```bash
openclaw plugins enable mcp-relay
openclaw mcp-relay status
```

If the Gateway is stopped, start it before running the status command.

The default relay needs no plugin configuration. To select a different relay
or a default agent, use:

```json5
{
  plugins: {
    entries: {
      "mcp-relay": {
        enabled: true,
        config: {
          relayUrl: "https://mcp.openclaw.ai",
          agentId: "main",
        },
      },
    },
  },
}
```

`relayUrl` must be an HTTPS origin without credentials, a path, query, or
fragment. Local development also accepts `http://localhost:<port>` and
`http://127.0.0.1:<port>`. `agentId` is optional and selects the default agent for
new conversations when the client does not choose one.

<a id="connect-chatgpt-or-claude" />

## Connect ChatGPT, Codex, or Claude

Add `https://mcp.openclaw.ai/mcp` as a plugin in ChatGPT or a custom connector
in Claude. On the relay's connection page, choose **Sign in with your Gateway**
and enter your Gateway's Control UI URL. Your browser opens the Gateway's
**Settings → Connected apps** page. The relay does not receive your Gateway
credentials.

Codex shares its MCP servers between the CLI and the desktop app. Add the relay
once, then sign in; the login opens the same relay connection page:

```bash
codex mcp add openclaw --url https://mcp.openclaw.ai/mcp
codex mcp login openclaw
```

Check the app name and return host, select its access, and choose **Allow** or
**Deny**. Requests expire after ten minutes; start again from the app if yours
has expired.

The default access is **Read and write**. **Full role access** also includes any
administration or approval permissions your role allows. Only choose it for an app
and relay you trust with that authority. An app's access can never exceed your
current Gateway permissions.

### Pair with a code

1. Open **Settings → Connected apps** in your Gateway's Control UI and choose **Pair with
   code**. Select the access and create a code. On a single-user Gateway, you can
   also run `openclaw mcp-relay pair` on the Gateway host.
2. On the relay's connection page, verify the app name and return host, enter the
   `XXXXX-XXXXX` code, and connect.

Codes expire after ten minutes and can be used only once. If creating a code
fails, check that `openclaw mcp-relay status` shows a connected relay. When people
sign in to your Gateway with their own profiles, create codes in **Connected
apps**; the CLI refuses.

## Connected apps

The **Settings → Connected apps** page lists your grants and their access limits.
You can revoke your own grants; administrators can see and revoke all grants. On
Gateways with verified profiles, each grant belongs to the person who approved
it.

## Use several Gateways

One ChatGPT or Codex connection can hold several Gateways, such as a personal
Gateway and a Team Gateway. Each linked Gateway has its own grant and access
limit.

In the embedded Control UI, open the identity menu. Its **Gateway** section lists
the linked Gateways: select one to switch the page, choose **Set as primary**, or
choose **Gateway settings…** to open **Your Gateways**. Without the embedded UI,
the **Gateways** button opens the same dialog. There you can:

- Link a Gateway with **Sign in with Gateway** and its Control UI URL, or with a
  pairing code from that Gateway.
- **Open** a Gateway in the sidebar.
- **Set primary** to choose the Gateway that the model's conversation tools use.
- **Remove** a linked Gateway, which revokes its grant.

The Gateway you connected first cannot be removed from this list. Disconnect the
connector in ChatGPT or Codex, or revoke its grant in that Gateway's **Connected
apps** tab.

### Team Gateways

A Team Gateway using [Cloudflare Access](/gateway/cloudflare-access) with
configured roles works the same way. You approve the request as yourself, so
**Full role access** carries your role into the app, including administrator
access if your role has it. A later role change also limits the grant. See
[Multiplayer](/start/multiplayer#production-deployment) for Gateway setup.

## Show the full Control UI in ChatGPT

After pairing, open OpenClaw in ChatGPT to use your Gateway's full Control UI.
It needs no additional configuration, and the Gateway can remain on a private
network. Do not paste the Gateway's shared token or password into ChatGPT.

Run `openclaw mcp-relay status` to see whether the UI is available and any update
guidance. If the first launch shows a configuration error inside the frame,
correct the configuration and open the UI again. A Gateway or relay without
support for the UI shows the built-in conversations view.

If the Gateway refuses an older grant after you set up roles or trusted-proxy
sign-in, pair again as yourself.

Revoking an app in **Connected apps** also closes its embedded browser sessions.

## Available operations

A paired client can inspect Gateway and agent status, list conversations with
titles and previews, read messages, and send messages to an existing or new
conversation. Text results are truncated to 16,000 characters per field, and each
response stays below 512 KiB.

Sending a message or requesting a reply can wait up to 50 seconds. If the run is
still active, the client receives `running` and can request the reply again. A run
waiting for approval also reports `running`. If progress stalls, open the
conversation in OpenClaw and check for an approval prompt.

If a reply is no longer available, the result is `completed` with an error that
tells the client to use `read_conversation`.

These operations do not expose other Gateway methods. Sending messages can cause
the agent to take real actions under its own policies.

## Data and authority

The relay never receives your Gateway token or password. Grants survive Gateway
restarts and updates. They are not restricted to one conversation; your normal
visibility rules apply.

If you use OpenClaw ID, removing a member or approving key, changing the member's
role, or disabling OpenClaw ID ends the access they approved. A re-added member or
key needs a fresh approval. Grants approved through OpenClaw ID in an older version may
not follow these rules; revoke them and approve them again.

Access that you approve as a person through Gateway sign-in lasts 30 days. After
that, sign in and approve again. Owner and pairing-code grants do not have this
limit.

**This connection is not end-to-end encrypted.** TLS protects each network
connection, but the relay sees request, response, and Control UI content in
transit. A compromised relay could use existing grants to access the allowed
operations. The relay is designed not to store or log message content; see the
[relay privacy policy](https://mcp.openclaw.ai/privacy). Only pair an app when you
trust it and the relay with the access you select.

## Inspect, revoke, or disable

```bash
openclaw mcp-relay status
openclaw mcp-relay grants
openclaw mcp-relay revoke <grantId>
```

These commands act on the running Gateway. Add `--json` for machine-readable
output.

| Action                                                | Required access |
| ----------------------------------------------------- | --------------- |
| `openclaw mcp-relay status`                           | Operator read   |
| CLI pairing, listing, and revoking                    | Administrator   |
| **Connected apps**: list your own grants              | Read            |
| **Connected apps**: pair and revoke your own grants   | Write           |
| Create owner grants, or revoke another person's grant | Administrator   |

Revoking a grant also cancels its running work. It takes effect even when the
relay is offline. A revoked client must pair again to regain access.

To disconnect all clients, disable the plugin:

```bash
openclaw plugins disable mcp-relay
```

Disabling keeps existing grants. Revoke them first if they should stay revoked
after you enable the plugin again.

## Related

- [Manage plugins](/plugins/manage-plugins)
- [Control UI](/web/control-ui)
- [Devices](/cli/devices)
- [Operator scopes](/gateway/operator-scopes)
- [Gateway security](/gateway/security)
