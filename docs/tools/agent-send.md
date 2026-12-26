---
summary: "Run agent turns from the CLI and optionally deliver replies to channels"
read_when:
  - You want to trigger agent runs from scripts or the command line
  - You need to deliver agent replies to a chat channel programmatically
title: "Agent send"
---

`openclaw agent` runs one agent turn from the command line. For every flag, see the
[Agent CLI reference](/cli/agent). For one-off CI or coding jobs, use [`openclaw agent exec`](/cli/agent#agent-exec).

<a id="examples" />

## Quick start

<Steps>
  <Step title="Run a simple agent turn">
    ```bash
    openclaw agent --agent main --message "What is the weather today?"
    ```

    Sends the message through the Gateway and prints the reply.

  </Step>

  <Step title="Send a multiline prompt from a file">
    ```bash
    openclaw agent --agent ops --message-file ./task.md
    ```

    To pipe a prompt:

    ```bash
    cat task.md | openclaw agent --agent ops --message-file -
    ```

  </Step>

  <Step title="Target a specific agent or session">
    ```bash
    # Target a specific agent
    openclaw agent --agent ops --message "Summarize logs"

    # Target a phone number (derives session key)
    openclaw agent --to +15555550123 --message "Status update"

    # Reuse an existing session
    openclaw agent --session-id abc123 --message "Continue the task"

    # Target an exact session key
    openclaw agent --session-key agent:ops:incident-42 --message "Summarize status"
    ```

  </Step>

  <Step title="Deliver the reply to a channel">
    ```bash
    # Deliver to WhatsApp (default channel)
    openclaw agent --to +15555550123 --message "Report ready" --deliver

    # Deliver to Slack
    openclaw agent --agent ops --message "Generate report" \
      --deliver --reply-channel slack --reply-to "#reports"
    ```

  </Step>
</Steps>

## Flags

| Flag                        | Description                                                          |
| --------------------------- | -------------------------------------------------------------------- |
| `--message <text>`          | Inline message to send                                               |
| `--message-file <path>`     | Read valid UTF-8 from a file, or `-` for stdin (max 4 MiB)           |
| `--to <dest>`               | Derive session key from a target (phone, chat id)                    |
| `--session-key <key>`       | Use an explicit session key                                          |
| `--agent <id>`              | Target a configured agent (uses its `main` session)                  |
| `--session-id <id>`         | Reuse an existing session by id                                      |
| `--model <id>`              | Model override for this run (`provider/model` or model id)           |
| `--local`                   | Force local embedded runtime (skip Gateway)                          |
| `--deliver`                 | Send the reply to a chat channel                                     |
| `--channel <name>`          | Delivery channel; with `--agent` + `--to`, also applies DM scope     |
| `--reply-to <target>`       | Delivery target override                                             |
| `--reply-channel <name>`    | Delivery channel override                                            |
| `--reply-account <id>`      | Delivery account id override                                         |
| `--thinking <level>`        | Set thinking level for the selected model profile                    |
| `--verbose <on\|full\|off>` | Persist verbose level for the session (`full` also logs tool output) |
| `--timeout <seconds>`       | Per-attempt deadline (default `agents.defaults.timeoutSeconds`)      |
| `--json`                    | Output structured JSON                                               |

## Behavior

- The CLI sends the turn **through the Gateway**. `--local` runs it on this machine instead.
- Pass exactly one of `--message` or `--message-file`. For a file named `-`, use `./-`.
- **If the Gateway times out or disconnects, the turn may still finish.** Check the session before you retry or rerun with `--local`.
- `--to` uses the agent's `main` session for direct chats, and a separate session for groups and channels. With `--agent` and `--channel`, it follows `session.dmScope`.
- `--session-key` takes a full `agent:<agent-id>:<session-key>`, which must match `--agent` if you pass both. A bare key belongs to `--agent`, or to the default agent: `--agent ops --session-key incident-42` means `agent:ops:incident-42`.
- `--thinking` and `--verbose` are saved to the session.
- If the agent waits for sub-agents, the command returns after they finish. See [JSON follow-up payloads](/cli/agent#json-follow-up-payloads).
- With `--json --deliver`, the output includes the [delivery status](/cli/agent#json-delivery-status).

## Related

<CardGroup cols={2}>
  <Card title="Agent CLI reference" href="/cli/agent" icon="terminal">
    Full `openclaw agent` flag and option reference.
  </Card>
  <Card title="Sub-agents" href="/tools/subagents" icon="users">
    Background sub-agent spawning.
  </Card>
  <Card title="Sessions" href="/concepts/session" icon="comments">
    How session keys work and how `--to`, `--agent`, and `--session-id` resolve them.
  </Card>
  <Card title="Reactions" href="/tools/reactions" icon="thumbs-up">
    Emoji reaction semantics for the `react` action, per channel.
  </Card>
  <Card title="Slash commands" href="/tools/slash-commands" icon="slash">
    Native command catalog used inside agent sessions.
  </Card>
  <Card title="ACP agents" href="/tools/acp-agents" icon="robot">
    External agents reachable over ACP.
  </Card>
</CardGroup>
