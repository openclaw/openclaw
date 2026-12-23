---
summary: "Run OpenClaw embedded agent turns through the external GitHub Copilot SDK harness"
title: "Copilot SDK harness"
read_when:
  - You want to use the GitHub Copilot SDK harness for an agent
  - You need configuration examples for the `copilot` runtime
  - You are wiring an agent to subscription Copilot (github / openclaw / copilot) and want it to run through the Copilot CLI
---

The external `@openclaw/copilot` plugin runs agent turns through the GitHub
Copilot CLI instead of OpenClaw's built-in harness. OpenClaw still handles chat
channels, session files, model selection, tools, approvals, media delivery, and the
visible transcript.

For the broader model/provider/runtime split, start with
[Agent runtimes](/concepts/agent-runtimes).

## Requirements

- OpenClaw with the `@openclaw/copilot` plugin installed.
- If your config uses `plugins.allow`, include `copilot` (the manifest id the
  plugin declares). An allowlist entry for the npm package name
  `@openclaw/copilot` will not match and leaves the plugin blocked, even with
  `agentRuntime.id: "copilot"` set.
- A GitHub Copilot subscription that can drive the Copilot CLI, or a
  `gitHubToken` env var / auth-profile entry for headless or cron runs.
- A writable directory for Copilot CLI state. It is `<agentDir>/copilot` when
  OpenClaw provides an agent directory, otherwise
  `~/.openclaw/agents/<agentId>/copilot`.

<a id="doctor" />

`openclaw doctor` does not check the Copilot CLI environment.

## Model discovery

The model picker queries the Copilot SDK with the agent's configured credential.
Sign in with `openclaw models auth login-github-copilot` before discovery.
Models that your account has disabled do not appear. To use
[Copilot Fusion](#copilot-fusion), your account must have it enabled.

## Install

Install the plugin only if an agent uses this runtime. Keep optional dependencies
enabled during installation so the native runtime is included:

```bash
openclaw plugins install @openclaw/copilot
```

The setup wizard installs the plugin automatically the first time you select
a `github-copilot/*` model **and** your config routes that model (or its
provider) to the Copilot runtime via `agentRuntime: { id: "copilot" }`; see
[Quickstart](#quickstart). Without that opt-in, OpenClaw uses its built-in
GitHub Copilot provider and never installs this plugin.

If the SDK is missing, turns fail with code `COPILOT_SDK_MISSING`. Reinstall the
plugin with the command above.

After an SDK update, restart OpenClaw and repeat setup verification. Verification
does not support a custom `COPILOT_CLI_PATH`.

## Quickstart

Pin one model (or one provider) to the harness:

```json5
{
  agents: {
    defaults: {
      model: "github-copilot/auto",
      models: {
        "github-copilot/auto": {
          agentRuntime: { id: "copilot" },
        },
      },
    },
  },
}
```

Set `agentRuntime.id` on a single model entry to route only that model through
the harness, or on a provider to route every model under that provider.

`github-copilot/auto` is the portable starting point. Named Copilot models are
account- and organization-policy-dependent; confirm your authenticated
Copilot CLI actually exposes a model before pinning it.

### Copilot Fusion

Route `github-copilot/fusion` through the Copilot runtime and set its tier in
the model's `params`:

```json5
{
  agents: {
    defaults: {
      model: "github-copilot/fusion",
      models: {
        "github-copilot/fusion": {
          agentRuntime: { id: "copilot" },
          params: { fusionTier: "high" },
        },
      },
    },
  },
}
```

`fusionTier` accepts `"standard"` (the default), `"high"`, or `"max"`.
It controls Copilot's model routing, separately from `reasoningEffort`.
Changing the tier starts a fresh SDK session.

## Supported providers

The harness supports the standard `github-copilot` provider, plus custom `models.providers` entries when the
model has a non-empty `baseUrl` and one of these `api` shapes:

- `anthropic-messages`
- `azure-openai-responses`
- `ollama` (OpenAI-compatible completions)
- `openai-completions`
- `openai-responses`

Native provider ids (`openai`, `anthropic`, `google`, `ollama`) keep their own
runtimes even when `agentRuntime.id` is `copilot`. Use a distinct custom provider id
to route an endpoint through Copilot.

Endpoints must be public HTTPS URLs. Use the native OpenClaw runtime for local
Ollama, LM Studio, or LAN model servers.

## BYOK

To bring your own key, define a custom provider and route its model through the
Copilot runtime:

```json5
{
  agents: {
    defaults: {
      model: "custom-proxy/llama-3.1-8b",
      models: {
        "custom-proxy/llama-3.1-8b": {
          agentRuntime: { id: "copilot" },
        },
      },
    },
  },
  models: {
    mode: "merge",
    providers: {
      "custom-proxy": {
        baseUrl: "https://api.example.com/v1",
        apiKey: "${CUSTOM_PROXY_API_KEY}",
        api: "openai-responses",
        authHeader: true,
        models: [{ id: "llama-3.1-8b", name: "Llama 3.1 8B" }],
      },
    },
  },
}
```

Changing the key, headers, model, or endpoint starts a fresh Copilot SDK session.

## Auth

For each agent, the harness uses the first credential it finds:

1. The agent's configured `github-copilot` auth profile. Use this for headless,
   cron, or multi-profile setups.
2. An environment variable, in this order:
   1. `OPENCLAW_GITHUB_TOKEN`: only for this harness. It does not affect `gh` or the
      Copilot CLI.
   2. `COPILOT_GITHUB_TOKEN`
   3. `GH_TOKEN`
   4. `GITHUB_TOKEN`
3. The user signed in to the Copilot CLI in the agent's Copilot directory.

The built-in `github-copilot` provider reads only `COPILOT_GITHUB_TOKEN` from the
environment.

Each agent has its own Copilot directory, so tokens, sessions, and config are not
shared between agents on the same machine.

<a id="configuration-surface" />

## Configuration

| Key                                             | Type   | Default  | Purpose                                                          |
| ----------------------------------------------- | ------ | -------- | ---------------------------------------------------------------- |
| `plugins.entries.copilot.config.pool.idleTtlMs` | number | `300000` | Milliseconds to keep an idle Copilot client before it is closed. |

[Plugin hooks](/plugins/hooks) work without extra setup: `before_prompt_build`,
`llm_input`, `llm_output`, `agent_end`, `before_compaction`, `after_compaction`,
`before_tool_call`, and `after_tool_call`.

<a id="compaction" />

## Transcript persistence

Every turn is saved to the OpenClaw session transcript, and chat history stays
complete after compaction. A `before_message_write` hook may redact content. If it
changes a message's role or breaks a tool call and its result apart, that group of
messages is not saved.

If the transcript cannot be saved, the turn stops and the next one starts a fresh
SDK session.

## Side questions (`/btw`)

`/btw` uses a separate Copilot SDK session with the selected model, the Fusion tier,
and the conversation context, including images. It has no tools, and it does not
change the main Copilot conversation.

## Limitations

- There is no TUI surface for this runtime.
- Existing sessions from the built-in runtime are not migrated when an agent
  switches to `copilot`.

## Permissions and ask_user

OpenClaw replaces the Copilot CLI's built-in tools (edit, read, write, bash, and
others) with its own. They use the same tool policy, hooks, and approvals as every
other OpenClaw agent. Requests for other Copilot-native tools are rejected.

With `tools.toolSearch.mode: "directory"`, the agent finds tools with `tool_search`
or `tool_describe` and runs them with `dispatch_action`, passing `id` and `args`. It
cannot call hidden tools directly by name.

When the agent calls `ask_user`, the Control UI shows a question card and supported
channels show choice buttons. The next plain-text message also answers the question.

## Related

- [Agent runtimes](/concepts/agent-runtimes)
- [Codex harness](/plugins/codex-harness)
- [Agent harness plugins (SDK reference)](/plugins/sdk-agent-harness)
