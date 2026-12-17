---
summary: "Edit and inspect MCP servers from the browser Control UI settings page"
title: "MCP in the Control UI"
read_when:
  - Editing MCP config from a browser instead of the CLI
  - Looking for the Control UI MCP inventory or enablement toggles
---

The Control UI has a dedicated MCP settings page for operator edits and quick
inventory.

## Control UI

The browser Control UI includes a dedicated MCP settings page at `/settings/mcp`; the previous `/mcp` path remains an alias. The page shows configured server counts, enabled/OAuth/filter summaries, per-server transport rows, enable/disable controls, common CLI commands, and a scoped editor for the `mcp` config section.

For a shorter setup walkthrough covering Settings, the composer path (**+** → **Plugins** → **Add MCP server…**) and its **This session** / **Everywhere** scopes, CLI, and direct config, see [Connect MCP servers](/tools/mcp).

For shared OAuth servers, **Signed in** reflects the saved credentials. OpenClaw does not contact the server to check them, and the status does not mean this session has listed tools. If the server needs a new grant, an administrator can select **Sign in**. If Settings cannot read the grant, select **Retry**.

If you sign out with `openclaw mcp logout <name>` while MCP Settings is open, the visible page checks saved sign-ins every 15 seconds. You do not need to reload it.

Use the page for operator edits and quick inventory. Use `openclaw mcp doctor --probe` or `openclaw mcp probe` when you need live server proof.

Enabled plugin detail pages show **Accounts** for their declared HTTP MCP servers
with `auth: "oauth"`. Choose **Sign in** to open a browser tab. If the
[callback relay](/cli/mcp/transports#control-ui-callback-relay) asks you to confirm
a Gateway address, check that it matches your Gateway before continuing.
If the tab doesn’t open, choose **Reopen browser tab** in the dialog. Complete
the provider’s sign-in and consent, then return to OpenClaw. The page refreshes its saved status and shows **Connected**
after authorization is saved. **Edit** opens the MCP settings page. Sign-in requires
an administrator connection.

If you choose **Sign in** on an installed plugin's recommendation card, the card
waits for the sign-in address before opening a tab. If the tab doesn't open,
choose **Reopen authorization** on the card. Completing sign-in continues the
request in that same chat. The card shows **Signed in** and
offers a **Settings** button. Provider sign-in does not authorize a separate app account.
Canceling, reopening an already signed-in card, or signing in from Settings does not start a chat turn.

For shared OAuth, an owner can also ask the agent to connect in a direct chat, or
run `openclaw mcp login <name>` while the Gateway runs. After approval, the next
turn can use the account without restarting the Gateway. See
[OAuth workflow](/cli/mcp/transports#oauth-workflow) for public-origin, loopback,
and pasted-redirect instructions.

If sign-in fails, the dialog distinguishes an expired attempt, provider refusal,
an unverifiable provider, rejected connection settings, and network failures.
Close the dialog and follow its recovery message before starting sign-in again.
Provider-supplied error descriptions, callback codes, and tokens are not shown.
If credentials were saved before cleanup failed, the dialog says so; check the
account status before repeating sign-in. Gateway logs record a bounded failure
category without copying the provider's response into the message.

Plugin declarations work directly after installation and enablement; no duplicate
`mcp.servers` entry is needed. An explicit `mcp.servers.<name>` entry overrides the
plugin's definition, including `enabled: false` to disable that server.

Plugins with declared API-key fields also show **Credentials**, including their
environment variable names. **Configure** opens the existing plugin Settings editor
for keys and secret references. Configured keys show a checkmark and **Configured**,
with **Edit** returning to that editor. These sections appear only after installation, not
in the pre-install catalog preview. Credential presence does not verify that a
key or secret reference works with the service.

The server name and URL must match the plugin's active MCP declaration. This
section does not check service health or discover OAuth for an unconfigured URL.
Local stdio servers, per-requester accounts, and `oauth.authProfileId` connections
keep their existing authentication setup paths.

Operator workflow:

1. Open the Control UI and choose **MCP**.
2. Review the summary cards for total, enabled, OAuth, and filtered servers.
3. Use each server row for transport, auth, filter, timeout, and command hints.
4. Turn a server off to keep its definition but exclude it from runtime discovery. The switch shows your choice while it saves and returns to the saved setting if the write fails. Turning it on does not confirm a connection or make tools available immediately.
5. Edit the scoped `mcp` config section for structural changes such as new servers, headers, TLS, OAuth metadata, or tool filters.
6. Choose **Save** to persist config only, or **Save & Publish** to apply through the Gateway config path.
7. Run `openclaw mcp doctor --probe` when you need live proof that the edited server starts and lists tools.

Notes:

- command snippets quote server names so unusual names remain copyable in a shell
- displayed URL-like values are redacted before rendering when they contain embedded credentials
- the page does not start MCP transports by itself
- OAuth credentials saved by the running Gateway are available on the next agent turn without a reload or restart; other MCP config changes follow their runtime's normal publication lifecycle
