---
summary: "Let Codex, Claude Code, or another MCP client read and send OpenClaw channel conversations"
title: "Run OpenClaw as an MCP server"
read_when:
  - Connecting Codex, Claude Code, or another MCP client to OpenClaw-backed channels
  - Running `openclaw mcp serve`
  - Debugging bridge events, Claude notifications, or missing conversations
---

## OpenClaw as an MCP server

`openclaw mcp serve` lets an MCP client read your OpenClaw channel conversations,
reply to them, and answer approval requests. One server covers every channel that
your Gateway uses.

To run a coding tool inside OpenClaw instead, use [`openclaw acp`](/cli/acp).

<a id="usage" />

### Set up your client

The MCP client starts the server itself. Add this to its config:

```json
{
  "mcpServers": {
    "openclaw": {
      "command": "openclaw",
      "args": [
        "mcp",
        "serve",
        "--url",
        "wss://gateway-host:18789",
        "--token-file",
        "/path/to/gateway.token"
      ]
    }
  }
}
```

For a Gateway on the same computer, `"args": ["mcp", "serve"]` is enough.

### Options

| Flag                           | Default              | Description                                                                                |
| ------------------------------ | -------------------- | ------------------------------------------------------------------------------------------ |
| `--url <url>`                  | `gateway.remote.url` | Gateway WebSocket URL.                                                                     |
| `--token <token>`              | none                 | Gateway token.                                                                             |
| `--token-file <path>`          | none                 | Read the token from a file. Safer than `--token`.                                          |
| `--password <password>`        | none                 | Gateway password.                                                                          |
| `--password-file <path>`       | none                 | Read the password from a file. Safer than `--password`.                                    |
| `--claude-channel-mode <mode>` | `auto`               | `auto`, `on`, or `off`. See [Claude channel notifications](#claude-channel-notifications). |
| `-v, --verbose`                | off                  | Print logs on stderr.                                                                      |

### Bridge tools

| Tool                    | What it does                                                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `conversations_list`    | List recent conversations. Filters: `limit` (max 500), `search`, `channel`, `includeDerivedTitles`, `includeLastMessage`.                               |
| `conversation_get`      | Get one conversation by `session_key`.                                                                                                                  |
| `messages_read`         | Read recent messages. `limit` defaults to 20, max 200.                                                                                                  |
| `attachments_fetch`     | Get attachment details for a `message_id`: `url`, `contentType`, `kind`, `fileName`, dimensions, duration, or size. It does not return the file itself. |
| `events_poll`           | Read new events after a cursor. `limit` max 200.                                                                                                        |
| `events_wait`           | Wait for the next event. Default 30 seconds, max 300.                                                                                                   |
| `messages_send`         | Send text to an existing conversation.                                                                                                                  |
| `permissions_list_open` | List pending exec and plugin approvals visible to this client since it connected.                                                                       |
| `permissions_respond`   | Answer one with `allow-once`, `allow-always`, or `deny`.                                                                                                |

There are no tools to edit messages or add reactions.

### Event model

Event types: `message`, `exec_approval_requested`, `exec_approval_resolved`,
`plugin_approval_requested`, `plugin_approval_resolved`, and
`claude_permission_request`.

The server only keeps events and approvals that arrive while it is connected. For
older messages, use `messages_read`.

If a result contains `gap`, you missed some events. Read the history with
`messages_read`, then continue with `after_cursor` set to one less than
`gap.oldest_available_cursor`.

### Claude channel notifications

Claude Code can get new messages pushed to it instead of polling. This is on by
default (`auto` is the same as `on`). Other clients can ignore it or set
`--claude-channel-mode off`.

- New user messages arrive as `notifications/claude/channel`.
- When Claude asks for permission, the command owner can answer in the linked
  conversation with `yes <id>` or `no <id>`. The answer arrives as
  `notifications/claude/channel/permission`.

Notifications work only while the client is connected.

### Security and trust boundary

A client with access can read every listed conversation, reply to it, and answer
approvals. Treat its token or password like that of any other Gateway client. Sender
allowlists and pairing still apply to people who message you.

### Troubleshooting

| Problem                            | What to check                                                                                                                                                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A conversation is missing          | The Gateway must know where to reply. The session needs a saved channel and recipient.                                                                                                                        |
| Older messages are missing         | Events start when the server connects. Use `messages_read`.                                                                                                                                                   |
| Claude does not show notifications | The client must stay connected and support Claude channel notifications, the mode must not be `off`, and the message must have arrived after the server connected.                                            |
| Approvals are missing              | The Gateway filters requests by device or client. The approvals scope alone does not show every pending request. A request sent to a channel approval card may be missing even while the server is connected. |

## Related

- [`openclaw mcp`](/cli/mcp)
- [`openclaw acp`](/cli/acp)
- [Connect MCP servers](/tools/mcp)
