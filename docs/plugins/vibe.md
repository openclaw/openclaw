---
summary: "Run OpenClaw agent turns for Mistral models through Mistral Vibe"
title: "Mistral Vibe agent runtime"
read_when:
  - You want an agent to run Mistral models through Mistral Vibe's own agent loop
  - You need configuration examples for the `vibe` runtime
  - You are choosing between the `vibe` runtime and Vibe over ACP (`acp-vibe`)
---

The external `@openclaw/vibe` plugin runs agent turns for `mistral/*` models
through [Mistral Vibe](https://github.com/mistralai/mistral-vibe). Each chat has its own
Vibe session. Compatible chats share a `vibe-app-server` process.

Vibe owns the agent loop: its shell and file tools, its model calls and its
session history. OpenClaw still owns chat channels, model selection, approvals,
the visible chat transcript and its own tools.

For the broader model/provider/runtime split, start with
[Agent runtimes](/concepts/agent-runtimes).

## Requirements

- Mistral Vibe installed on the Gateway host, with `vibe-app-server` on the
  Gateway's `PATH` or set in `binaryPath`. The server must support `--multiplex`.
- The Mistral provider plugin and either a Vibe browser sign-in or a Mistral API key.
- If your config uses `plugins.allow`, allow `vibe` (the manifest id), not the
  npm package name.

## Install and select

```bash
openclaw plugins install @openclaw/vibe
```

In **Models**, choose **Mistral AI → Mistral Vibe** and confirm the device code in
your browser. Vibe saves its sign-in under the Gateway state directory in
`vibe/login`, separate from your terminal's Vibe login. OpenClaw does not
copy the token into a Mistral API profile.

An explicitly selected Mistral API profile or `MISTRAL_API_KEY` on the Gateway
takes priority. Remove the environment key before starting browser sign-in.
To use an API key instead, pin the runtime on a Mistral model:

```json5
{
  agents: {
    defaults: {
      model: { primary: "mistral/mistral-large-4-0" },
      models: { "mistral/mistral-large-4-0": { agentRuntime: { id: "vibe" } } },
    },
  },
}
```

Vibe is used only when a model or provider asks for the `vibe` runtime, and
only on Mistral's official API endpoint. Custom Mistral endpoints keep the
OpenClaw runtime.

## What to expect

- **OpenClaw tools.** Vibe sees the turn's OpenClaw tools, such as `message`,
  `sessions_list` and `cron`, under an `openclaw` namespace. They run in
  OpenClaw with the same tool policy and approvals as on the OpenClaw runtime.
  Plugins can add context such as recalled memories, transform OpenClaw tool
  results and receive turn completion events. If a plugin restricts the turn
  to a list of tools, use the OpenClaw runtime instead. Vibe refuses the turn
  because it can't apply that list to its own tools.
  Vibe uses its own shell instead of OpenClaw’s `exec` tool, so
  [Tokenjuice](/tools/tokenjuice) does not compact its shell output.
- **Approvals.** When Vibe asks before running a command or editing a file,
  OpenClaw shows its usual approval prompt. With full access, Vibe runs its
  tools without asking. Vibe can't enforce an exec allowlist or
  `ask: "always"`; turns with those settings are refused.
- **Steering.** A message sent while Vibe is replying joins the running turn.
- **Images.** With a vision model, attach images to a new turn or send them
  while Vibe is replying to steer the running turn.
- **Usage.** OpenClaw reports tokens used across the turn’s model calls,
  including cached input. Context usage reflects the latest call only.
- **Sessions.** Chats with the same agent, workspace, credentials, permissions
  and launch settings can share one process. Each chat has a separate channel
  for replies, tools and approvals. After two idle minutes the channel closes.
  The process exits when the last channel closes. The next message resumes
  the saved session.
- **Stop.** Stopping a reply normally affects only that chat. If its connection
  stops responding, OpenClaw tries to reconnect to that session and cancel the
  turn. If shutdown is still unconfirmed, new chats use a fresh process. Other
  active replies have up to five more seconds to finish before OpenClaw
  terminates the old process. Check for changes from interrupted commands
  before retrying.
- **Recovery.** If an update is missing, OpenClaw asks the running Vibe process
  for the missing events without repeating tool calls. If the events are no
  longer available, the turn fails. Check for changes the interrupted command
  may have made before retrying. Resuming a saved chat does not restart the command.
- **Compaction.** `/compact` summarizes the saved Vibe session, even after
  idle shutdown. Use the same workspace, model and credentials.
- **Thinking.** OpenClaw applies the selected level to this session only. If Vibe
  does not support it, choose one of the levels in the error message.
- **Host access.** Vibe runs its tools on the Gateway host, outside OpenClaw's
  sandbox and workspace-only restrictions. Sandboxed or workspace-only chats are
  refused.
- **Connectors.** Vibe's Mistral account connectors are turned off for these
  sessions; use OpenClaw's tools and MCP servers instead.

## Configuration

| Key                                      | Default           | Meaning                                            |
| ---------------------------------------- | ----------------- | -------------------------------------------------- |
| `plugins.entries.vibe.config.binaryPath` | `vibe-app-server` | Path to `vibe-app-server`, or a command on `PATH`. |

## Vibe over ACP

Vibe also runs over ACP as `acp-vibe/<model>`
([setup](/tools/acp-agents-setup#mistral-vibe-in-native-chat)). The `vibe`
runtime avoids restarting Vibe for every reply and supports steering, which ACP
Vibe doesn't.

## Related

- [Agent runtimes](/concepts/agent-runtimes)
- [Agent harness plugins](/plugins/sdk-agent-harness)
- [ACP agents setup](/tools/acp-agents-setup)
