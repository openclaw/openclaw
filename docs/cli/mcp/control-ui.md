---
summary: "Add, edit, and sign in to MCP servers in the Control UI"
title: "MCP in the Control UI"
read_when:
  - Editing MCP config from a browser instead of the CLI
  - Looking for the Control UI MCP inventory or enablement toggles
---

## Control UI

Open **MCP** in the Control UI settings (`/settings/mcp`) to manage your MCP servers.
To add one from a chat, see [Connect MCP servers](/tools/mcp).

On this page you can:

- See each server's transport, sign-in, tool filter, and timeouts.
- Turn a server off without deleting it.
- Edit the `mcp` config, for example to add a server, headers, or TLS settings.
  **Save** only writes the config. **Save & Publish** also applies it.
- Sign in to a server that uses a shared OAuth account. This needs an administrator.

The page does not connect to servers. **Signed in** means that a sign-in is saved, not
that the server works. To test a server, stop the Gateway and run
`openclaw mcp doctor --probe`.

### Plugin accounts and credentials

Plugins can bring their own MCP servers, which work as soon as the plugin is on. To
override one, add `mcp.servers.<name>` to your config; `enabled: false` turns it off.

On the page of an installed plugin:

- **Accounts** lists its servers that use OAuth. Choose **Sign in**, finish in the
  browser tab, and return. If no tab opens, choose **Reopen browser tab**. The account
  then shows **Connected**.
- **Credentials** lists the API keys it needs. Choose **Configure** to set them.
  **Configured** means that a key is saved, not that it works.

If a page asks you to confirm a Gateway address, check that it is yours. See
[callback relay](/cli/mcp/transports#control-ui-callback-relay).

If sign-in fails, follow the message in the dialog before you try again. If it says
that the credentials were saved, check the account status first. For other ways to
sign in, see [OAuth workflow](/cli/mcp/transports#oauth-workflow).

## Related

- [Connect MCP servers](/tools/mcp)
- [Manage saved MCP servers](/cli/mcp/registry)
- [Transports and OAuth](/cli/mcp/transports)
