---
summary: "Use the cloud-hosted Agents API harness, powered by Codex, with OpenClaw"
doc-schema-version: 1
read_when:
  - You want to set up Agents API as your OpenClaw agent runtime
  - You want hosted execution with your chat channels, instructions, and tools
title: "Agents API"
---

<a id="agents-api-mvp" />
<a id="agents-api" />

## What is Agents API?

The bundled `agentsapi` plugin replaces OpenClaw's built-in agent harness with
the Agents API harness, which uses the Codex harness under the hood. **The agent
harness runs in OpenAI's cloud.** It manages the conversation and the loop of
calling the model, using tools, and continuing a task.

OpenClaw connects that harness to your chat channels, personal instructions,
memory, and configured tools. You keep interacting with your assistant through
the same channels, with progress, replies, and generated files delivered back to
the conversation.

With the hosted setup in this guide, OpenAI also provides the Linux environment
where your agent runs code and works with files. You can ask it to analyze data,
research a topic, or generate a file, then refine the result through follow-up
messages without provisioning a separate execution machine.

<a id="what-works-with-a-hosted-vm" />

### What you can do

- **Run code and analyze data.** Ask the agent to use Python, Node.js, or shell
  commands to calculate results, process a dataset, or automate a task.
- **Work with files in chat.** Send a document or data file, ask the agent to
  transform it, and download the finished output from its reply.
- **Research and use connected tools.** Combine built-in web search with your
  enabled OpenClaw tools, memory, and connected MCP servers.
- **Keep working through follow-ups.** Refine a result, add another file, or
  redirect work while it is running, all in the same conversation.
- **Keep your assistant's context.** New sessions receive your OpenClaw persona
  and instructions, so the agent can work with your preferences from the start.

The hosted setup is intended for a personal, single-user Gateway. If you want
commands to run on infrastructure you manage, see
[self-hosted execution](/plugins/agentsapi#self-hosted-execution).

## Set up Agents API

Start with a working OpenClaw Gateway and a chat channel. You will also need an
OpenAI API key and a model available to your Agents API project.

### 1. Sign in with an API key

Run:

```bash
openclaw models auth login --provider openai --method api-key
```

Use a key with Agents and Responses read/write plus Models read permission. The
runtime uses the official `https://api.openai.com/v1` endpoint with the
`openai-responses` adapter. See
[OpenAI setup](/providers/openai/setup#getting-started) for authentication help.

### 2. Enable the plugin and choose your model

Merge this into your existing `openclaw.json`, keeping your channel settings and
other plugins. Replace `YOUR_MODEL_ID` in both places with a model available to
your Agents API project.

```json5
{
  plugins: {
    entries: {
      agentsapi: { enabled: true },
    },
  },
  agents: {
    defaults: {
      model: { primary: "openai/YOUR_MODEL_ID" },
      models: {
        "openai/YOUR_MODEL_ID": { agentRuntime: { id: "agentsapi" } },
      },
    },
  },
}
```

If you use `plugins.allow`, add `agentsapi` and `openai` to that list. Enabling the
plugin makes it available; the model's `agentRuntime` setting selects it for
conversations. See [runtime configuration](/plugins/sdk-agent-harness/runtime-config)
for provider and per-agent model settings.

### Shared model tuning

Agents API manages its own context, so OpenClaw compaction settings do not
control hosted compaction. Model capability metadata such as
`supportsTemperature` and `codeMode` is best effort.

Custom endpoints, authentication, headers, request parameters, and storage
behavior need a runtime that can honor them. Agents API supports only its
official API-key route.

### 3. Start a conversation and try a task

In the Control UI, open **New session → Environments** and select
**OpenAI (Agents API)** under **Hosted workspaces**. If another runtime
should remain your default, add `pickerRuntimes: ["agentsapi"]` to the exact
model entry instead of changing its `agentRuntime`. See
[model runtime choices](/concepts/models#choose-the-same-model-with-different-runtimes).
The hosted choice does not copy your selected local folder, project, or worktree;
send input files as chat attachments.

Apply the configuration through your usual Gateway workflow. In your chat
channel, send `/new`, then try:

> Use Python to calculate the sum of the squares from 1 to 100 and show me the result.

Look for the calculation result, `338350`. Then ask the agent to repeat the
calculation for 1 to 200 to try a follow-up in the same session.

<a id="sessions-and-instructions" />

## Continue a task

Follow-up messages use the same Agents API session. When you switch an existing
OpenClaw conversation to Agents API, the new session receives quoted context from
the earlier conversation, including tool outcomes. It does not replay tools or
copy local files into the hosted workspace.

A message sent while the agent is working can redirect it. Stopping the task
cancels its remote turn.

Saved sessions from `v2026.9.9` are upgraded on their first continuation and keep
their remote session ID. Keep the original API key and configuration until that
continuation succeeds. If they no longer match, the error explains how to restore
them or reset the session. See the [saved-session upgrade
notes](https://github.com/openclaw/openclaw/blob/main/extensions/agentsapi/README.md#upgrading-saved-sessions)
for key rotation and rollback.

New sessions receive your OpenClaw instructions and persona, including
`AGENTS.md`, `SOUL.md`, and your user context. After editing those instructions,
send `/new` or `/reset` to start a conversation with the updated context. Your
enabled memory tools can also search and recall information through the Gateway.

<a id="tools-mcp-and-files" />
<a id="tools%2C-mcp%2C-and-files" />

## Work with files and tools

Attach a file to a message and describe the result you want. For example:

> Summarize this CSV by month and send me a new CSV containing the totals.

Attachments arrive in the agent's hosted workspace. To receive a generated file,
ask the agent to save it under `/workspace/outputs` and return it in the reply.
Download outputs you want to keep: the hosted workspace is separate from your
Gateway's files, and a saved conversation does not guarantee permanent file
storage.

Built-in web search is available in new sessions unless disabled globally with
`tools.web.search.enabled: false` or through the session’s **Web search** control.
After changing it, send `/new` or `/reset`; an existing session refuses to
continue with a different search setting.

Your enabled OpenClaw and plugin tools, including memory search, remain available
under your configured tool policies. You can turn off
[Gateway tool and MCP forwarding](/plugins/agentsapi#forwarding-controls) without
disabling hosted commands, files, or attachments. You can also connect remote
tools through [MCP](/plugins/agentsapi#mcp-connections).

## Advanced configuration and reference

The setup above is enough to start using the hosted environment.

### Files and storage

Incoming files are placed in `/workspace/inputs`. Files returned with a completed
reply come from `/workspace/outputs`. Transfers support up to 5 MiB per file,
10 MiB total, and 50 files per turn in each direction.

Send files as attachments when the agent needs their contents. See the
[hosted environment guide](https://developers.openai.com/api/docs/guides/agents-api/environments/openai-hosted)
for environment lifecycle and storage behavior.

### Forwarding controls

To use the hosted environment without exposing Gateway tools or configured MCP
servers, merge this into your existing configuration:

```json5
{
  plugins: {
    entries: {
      agentsapi: {
        enabled: true,
        config: {
          forwarding: {
            gatewayTools: false,
            mcpServers: false,
          },
        },
      },
    },
  },
}
```

Both settings default to `true` and are independent:

- `gatewayTools: false` hides OpenClaw and plugin tools from the hosted agent.
- `mcpServers: false` forwards no configured or plugin-bundled MCP servers,
  including servers you add later.

A native shell/file tool allowlist alone does not disable MCP forwarding. These
settings apply only to the Agents API plugin. Hosted shell and file operations,
attachments, and generated files keep working.

To omit hosted web search, set
`plugins.entries.agentsapi.config.nativeTools` to a list without `web_search`,
for example `[{ type: "programmatic_tool_calling", enabled: true }]`. A supplied
list replaces the defaults.

Apply the configuration, then use `/new` or `/reset`. An existing session refuses
to continue after a forwarding change until you reset it.

These settings hide tools. They do not isolate the Gateway prompt or persona:
OpenClaw instructions, persona, and prompt hooks still apply.

### MCP connections

Configure remote MCP servers in `mcp.servers` or an enabled plugin's MCP bundle
with the `streamable-http` transport. The hosted environment must be able to reach
the server's URL. Supply HTTP authentication headers when required; `localhost`
refers to the hosted environment.

Start a new conversation with `/new` or `/reset` after changing MCP configuration
or credentials. The
[plugin reference](https://github.com/openclaw/openclaw/blob/main/extensions/agentsapi/README.md)
has connection settings, header references, and tool filters.

### Hosted network policy

`plugins.entries.agentsapi.config.openai_host.network` sets outbound access for
`openai_hosted` sessions. `access` is `enabled`, `disabled`, or `restricted`;
`restricted` allows only the exact hosts in `allowed_domains`. Hosted stdio MCP
servers need `enabled`. After a change, run `/new` or `/reset`. See the
[plugin reference](https://github.com/openclaw/openclaw/blob/main/extensions/agentsapi/README.md)
and the [OpenAI guide](https://developers.openai.com/api/docs/guides/agents-api/environments/openai-hosted#control-network-access).

### Self-hosted execution

Self-hosted execution keeps the agent harness in OpenAI's cloud and runs commands
and file operations on infrastructure you manage. You run a service, the external
lifecycle owner, that connects each session to a `codex exec-server` process on
your host and cleans it up.

#### One executor per session

Each Agents API session has its own environment ID, connection URL, and executor
process. Follow-up turns reuse them. A new conversation gets a new session and
executor.

Executors can share one VM, remote host, or container and the same workspace
directory:

```text
OpenClaw Gateway                 One persistent remote host
  Conversation A -> Session A -> Executor A --+--> /srv/agent/workspace
  Conversation B -> Session B -> Executor B --+
```

<Warning>
Separate sessions do not isolate files or credentials on a shared host.
Concurrent sessions can change the same files. Use separate workspaces, users, or
hosts when workloads need isolation.
</Warning>

Retiring one session's executor must leave other executors and the shared
workspace intact.

#### 1. Prepare the execution host

Complete the API-key and model setup above. On the execution host, prepare an
absolute workspace path, install the tools and dependencies your agent needs,
and install a Codex CLI version supporting `codex exec-server`. Follow the
[official self-hosted setup](https://developers.openai.com/api/docs/guides/agents-api/environments/self-hosted)
for the current installation and outbound-network requirements.

Provision a restricted environment key from the platform dashboard for the same
organization, project, and user or service account as the session owner. Supply
that key to the executor as `CODEX_API_KEY`; keep the Gateway's application API
key out of the executor environment. Your external lifecycle owner is responsible
for secure credential delivery, host access, process supervision, and filesystem provisioning.

#### 2. Configure external executor management

Use an external lifecycle owner, for example through the
[Agents API webhook lifecycle](https://developers.openai.com/api/docs/guides/agents-api/environments/lifecycle#start-compute-from-webhooks).
Choose one owner for each session. It must:

- start, reconnect, and clean up the session's executor
- authenticate API reads and handle only its intended sessions
- use each session's environment ID and unchanged remote URL

The workspace path sent by OpenClaw must already exist at the same absolute path
on the executor.

Launch this command on the execution host, in its prepared workspace, with the
environment key supplied securely as `CODEX_API_KEY`:

```bash
codex exec-server \
  --remote "<session.environment.remote_url>" \
  --environment-id "<session.environment.id>"
```

Use a separate managed process for each session and make startup safe to repeat.
An interrupted command may not survive a reconnection. Check the original turn's
outcome before repeating work that may have changed files or called a service.
Input submission has a 60-second HTTP deadline that includes waiting for the
connection, so prepare hosts to connect promptly.

#### 3. Select self-hosted execution

Merge this into your existing configuration and keep your model's
`agentRuntime.id: "agentsapi"` setting from the setup above:

```json5
{
  plugins: {
    entries: {
      agentsapi: {
        enabled: true,
        config: { environment: "self_hosted" },
      },
    },
  },
}
```

Optionally set `plugins.entries.agentsapi.config.hostExecutorSkillDirectories`
to absolute skill-directory paths on the execution host. Provision their files
and dependencies yourself. OpenClaw forwards the paths for native discovery; it
does not copy Gateway skills to the host.

Apply the configuration and start a fresh conversation with `/new` or `/reset`.
Changing the environment or workspace of an existing conversation also needs a
reset, and does not move files between hosts. Your external owner remains
responsible for stopping the session's executor.

#### Upgrading from a controller plugin

`executorController` and `api.registerAgentExecutorController` are not supported.
Before upgrading:

1. On your current OpenClaw version, use the original controller plugin to retire
   every controlled session. Verify that each executor has stopped.
2. Remove `executorController` from the configuration.
3. Configure an external lifecycle owner, then start new self-hosted sessions.

If you upgrade first, OpenClaw rejects the old configuration and keeps the
controlled sessions. Run, reset, and deletion cannot clear them. Return to the
previous version and original controller to finish the cleanup.

#### Check the setup and file boundaries

Start with the calculation from the hosted setup, then ask the agent to write a
small file in its workspace and read it in a follow-up. For a shared host, start a
second conversation and check that it uses a different executor but sees the same
file. Reset one conversation and confirm that the other still works.

OpenClaw does not synchronize Gateway files to the host. Input attachments require
a registered workspace provider with attachment staging, and generated files are
not transferred back automatically. Use the hosted environment if you need the
built-in transfers. See the
[package reference](https://github.com/openclaw/openclaw/blob/main/extensions/agentsapi/README.md)
for these boundaries.

### Session settings and diagnostics

Use `/new` or `/reset` to adopt changes to session instructions, MCP connections,
forwarding controls, or reasoning-summary display.

Reset and deletion first confirm that remote work has stopped. If that fails,
OpenClaw keeps the session so you can retry. Neither one deletes the remote
conversation or its retained files.

Channel settings control progress and reasoning visibility. Token usage is
reported when the API provides it; it does not show remaining context capacity.

`openclaw models status --probe` checks model authentication, not a complete
Agents API session. Use the Python calculation above for an end-to-end check.

<a id="current-limits-and-other-environments" />

### Current limitations

- **Authentication:** ChatGPT subscription authentication, custom endpoints, and
  authored request transport overrides are not supported. Use the API-key setup
  above.
- **Hosted environment setup:** You cannot configure hosted skill installation,
  startup commands, packages, environment variables, or environment templates.
  Gateway scripts, repositories, and skill directories are not copied into the
  hosted environment.
- **Skills and commands:** Gateway skill-file access, skill catalog delivery, and
  plugin command prompt registration are not supported.
- **Agent features:** Native delegation, including `ultra`, native session forks,
  native Codex project discovery, and deferred tool search are not supported.
- **Images and runtime customization:** Image input, image generation, Gateway
  sandbox placement, and custom context engines are not supported.
- **MCP connections:** Stdio, legacy SSE, requester-scoped connections, and custom
  TLS settings are not supported. Gateway OAuth profiles are not forwarded.
  Unsupported servers are logged and omitted, and the turn continues without them.
- **Tool restrictions and hooks:** A policy that restricts native shell, file, or
  web-search capabilities is rejected before a turn starts. Hook `toolsAllow`
  restrictions are not enforced; use another runtime if you depend on them.
  Gateway tool policies still apply. Steering and isolated completions do not run
  conversation prompt hooks.
- **History and diagnostics:** Structured plans, diffs, compaction events, native
  child-agent events, and pre-execution approval or hook events are not provided.
  Web-search activity appears without result bodies. Command exit status can be
  missing.
- **Retries:** OpenClaw does not automatically replay a turn after a failure
  because commands or tools may already have run.
