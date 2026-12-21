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

Vibe manages model calls and session history. OpenClaw manages chat channels,
model selection, the visible chat transcript, tool execution and approvals.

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
  results and receive turn completion events. If a prompt hook narrows the
  tool list after session setup, Vibe refuses the turn. Use the OpenClaw
  runtime for those chats.
- **MCP servers.** In interactive chats, Vibe can call allowed tools from
  [configured MCP servers](/tools/mcp) through OpenClaw. OpenClaw handles
  authentication and checks permissions on each turn. If a call requires
  approval, you can allow it once or deny it. Read-only chats and scheduled
  runs don't expose these tools.
- **Approvals.** By default, you don't need to grant Vibe native permissions to start a
  chat. File and shell operations use OpenClaw's tools and follow the chat's
  policy. Vibe may still list disabled file and shell tools, but calls to them are denied.
- **Web search.** If the turn allows search and you haven't selected a
  [search provider](/tools/web), Vibe searches through your Mistral account.
  Each search makes a separate Mistral request and may count toward your
  plan or API usage. OpenClaw's per-call tool hooks don't run for native
  searches. Set `tools.web.search.provider` to use an OpenClaw provider
  instead, or `tools.web.search.enabled: false` to disable both routes.
  You don't need to enable `nativeTools` for Mistral search.
- **Steering.** A message sent while Vibe is replying joins the running turn.
- **Images.** With a vision model, attach images to a new turn or send them
  while Vibe is replying to steer the running turn.
  Tool results carry text, not image pixels. If a file read cannot show Vibe an
  image, attach it directly to the chat.
- **Side questions.** Use `/btw` for a text question while Vibe works. It answers
  from up to ten recent exchanges in a temporary session without tools or raw
  tool results. The question and answer stay out of the main conversation.
- **Delegation.** Vibe can yield to wait for a pending child. When the child
  finishes, OpenClaw resumes the parent chat.
- **Usage.** OpenClaw reports tokens used across the turn’s model calls,
  including cached input. Context usage reflects the latest call only.
- **Sessions.** Chats with the same agent, workspace, credentials, permissions
  and launch settings can share one process. Each chat has a separate channel
  for replies, tools and approvals. After two idle minutes the channel closes.
  The process exits when the last channel closes. The next message resumes
  the saved session. Switching between compatible Vibe models keeps the native
  conversation. If a fresh session is needed, OpenClaw restores user and
  assistant text, not raw tool results.
- **Turn context.** Vibe receives the local date and time zone. When skill reading
  is available, it also receives the eligible skills list.
- **Workspace instructions.** Edits to files such as `AGENTS.md` and `USER.md`
  reach the next turn, even after a restart. Removing a file tells Vibe to stop
  using it but does not erase its earlier contents from chat history.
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
- **Host access.** By default, the Vibe process runs on the Gateway host in a separate
  working directory. This is not an OS sandbox. Use the OpenClaw runtime for
  chats that require sandboxing or a workspace-only boundary.
- **Connectors.** Vibe's Mistral account connectors are turned off for these
  sessions; use OpenClaw's tools and MCP servers instead.

## Configuration

| Key                                       | Type    | Default           | Meaning                                                |
| ----------------------------------------- | ------- | ----------------- | ------------------------------------------------------ |
| `plugins.entries.vibe.config.binaryPath`  | string  | `vibe-app-server` | Path to `vibe-app-server`, or a command on `PATH`.     |
| `plugins.entries.vibe.config.nativeTools` | boolean | `false`           | Use Vibe's file and shell tools instead of OpenClaw's. |

Set `plugins.entries.vibe.config.nativeTools` to `true` only if you trust Vibe
to run commands and edit files directly in the workspace on the Gateway host.
OpenClaw checks native permissions for each agent and can ask the owner for
consent. A saved approval alone does not enable native tools.

In native mode, OpenClaw shows approval requests from Vibe. Full access can
skip these prompts. Vibe refuses exec allowlists and `ask: "always"` because
it can't enforce them. OpenClaw's tool policies and result filters still apply
to OpenClaw tools, not to Vibe's shell. With `nativeTools: true`, Vibe's own
search permission applies. Because account connectors are off, Vibe 3.2.7
requires an explicit `[tools.web_search]` permission for native search in this mode.

## Vibe over ACP

Vibe also runs over ACP as `acp-vibe/<model>`
([setup](/tools/acp-agents-setup#mistral-vibe-in-native-chat)). The `vibe`
runtime avoids restarting Vibe for every reply and supports steering, which ACP
Vibe doesn't.

## Related

- [Agent runtimes](/concepts/agent-runtimes)
- [Agent harness plugins](/plugins/sdk-agent-harness)
- [ACP agents setup](/tools/acp-agents-setup)
