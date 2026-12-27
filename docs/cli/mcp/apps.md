---
summary: "Show interactive apps from MCP servers in the Control UI, and keep them isolated"
title: "MCP Apps"
read_when:
  - Enabling the MCP Apps host bridge
  - Reviewing the sandbox origin, listener port, and security boundaries for Apps
---

## MCP Apps

Some MCP servers include an [App](https://modelcontextprotocol.io/extensions/apps): an
interactive page that OpenClaw can show next to the chat. Apps are off by default
because their HTML comes from the server.

```bash
openclaw config set mcp.apps.enabled true --strict-json
```

Restart the Gateway after you change this.

| Key                      | Default             | Description                                             |
| ------------------------ | ------------------- | ------------------------------------------------------- |
| `mcp.apps.enabled`       | `false`             | Turn Apps on.                                           |
| `mcp.apps.sandboxPort`   | Gateway port plus 1 | Port that serves Apps, `18790` for the default Gateway. |
| `mcp.apps.sandboxOrigin` | none                | Public address for Apps when you use a reverse proxy.   |

Your browser must reach both the Gateway port and the App port. The macOS app's Remote
over SSH mode forwards both. OpenClaw ID needs no extra setup.

If a reverse proxy serves the Control UI, give Apps their own address and forward only
that address to the App port:

```json5
{
  mcp: {
    apps: {
      enabled: true,
      sandboxOrigin: "https://mcp-apps.example.com",
      sandboxPort: 18790,
    },
  },
}
```

<Warning>
The App address must differ from the Control UI address. Do not host anything private on it.
</Warning>

To try it, add the official demo server:

```json5
{
  mcp: {
    apps: { enabled: true },
    servers: {
      "basic-react": {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-basic-react", "--stdio"],
      },
    },
  },
}
```

## Use Apps

- An expanded App opens in the side panel. When you close the panel, the App returns to
  the chat.
- After a Gateway restart, an App in an old chat is read-only. Choose **Relaunch**, or
  send a message to use it again.
- If an App wants to send a message to the assistant, check the preview and choose
  **Send** or **Cancel**.
- If a plugin App needs an account, open the plugin in Settings and choose **Sign in**.
  Then start a new chat.
- If your role needs a sandbox, open Apps in a new conversation.

In Telegram, Slack, Discord, and other channels, replies can include an **Open App**
button or link. This needs [Tailscale](/gateway/tailscale). With
`gateway.tailscale.mode: "serve"`, the link works only on your tailnet. With `"funnel"`,
which needs password authentication, it works on the public internet. Links expire after two minutes at most.

## Tool approvals

When an App wants to use a tool that needs approval, choose:

- **Allow once**: this call only.
- **Allow while this App is open**: this tool, for you, in this App window, for up to
  ten minutes.
- **Deny**.

The approval does not change your config and does not apply to the assistant. An App
opened from a channel link cannot ask for approval, so such calls are refused. Use the
Control UI for them.

## Behavior and security boundaries

- An App can use only the tools of its own server that are marked for Apps and allowed
  by your tool policy.
- Apps run in an isolated frame. They cannot use the camera, microphone, or location.
- An App page can be up to 2 MiB.
- App content and tool results are not saved to disk.
- `openclaw security audit` warns while Apps are on. Turn them off when you do not need
  them.
- Each App can have 4 requests at once, 120 requests per minute, and 30 tool calls per
  minute.
- Canceling a request does not undo what the server already did.

Codex Apps follow the Codex approval settings. See
[Rich MCP forms](/plugins/codex-harness/native-features#rich-mcp-forms).

## Plugin extensions

For server and plugin authors. The Control UI supports
[OpenAI MCP Plugin Extensions](https://developers.openai.com/plugins/build/extensions).
They do not give access to ChatGPT accounts. A server can add:

- **Apps and conversation panels** that people open directly.
- **Settings** fields. The server stores the values.
- **Composer resources**, under **+** > **Add from an app**.
- **Model context**: text, images, and resources from the App, attached to the next
  message.
- **File viewers and editors** for workspace files.
- **Onboarding** skills, which run only when someone starts them.

Declare entrypoints on a tool:

```json
{
  "name": "parts.library",
  "title": "Parts library",
  "inputSchema": { "type": "object", "properties": {} },
  "_meta": {
    "ui": { "resourceUri": "ui://parts/library" },
    "openai/ui": { "entrypoints": [{ "type": "global" }, { "type": "thread" }] }
  }
}
```

- UI resources must use `ui://` and the MIME type `text/html;profile=mcp-app`.
- Global and thread entrypoints must accept `{}`. Show the tool result that OpenClaw
  passes to the App; do not call the opening tool again.
- File entrypoints list extensions such as `.stl` and receive the file name and a
  resource URI.
- When you save a file, send the last ETag as `ifMatch`. Without it, the save
  overwrites newer changes.
- For a tool that only the App may use, set `_meta.ui.visibility: ["app"]`.
- Check which features the host offers before you use them. An App opened from a
  channel link has fewer than one in the Control UI.

## Related

- [`openclaw mcp`](/cli/mcp)
- [Connect MCP servers](/tools/mcp)
- [Tailscale](/gateway/tailscale)
