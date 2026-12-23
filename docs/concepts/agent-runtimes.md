---
summary: "Choose what runs your agent's turns: the built-in OpenClaw runtime, Codex, Claude CLI, Copilot, or Muse"
title: "Agent runtimes"
read_when:
  - You are choosing between OpenClaw, Codex, ACP, or another native agent runtime
  - You are confused by provider/model/runtime labels in status or config
  - You are documenting support parity for a native harness
---

An **agent runtime** runs the model loop for a turn: it sends the prompt, handles
tool calls, and returns the finished answer to OpenClaw.

It is easy to confuse with the provider or the model. They are separate choices:

| Layer         | Examples                                             | Meaning                                              |
| ------------- | ---------------------------------------------------- | ---------------------------------------------------- |
| Provider      | `anthropic`, `github-copilot`, `openai`              | How OpenClaw signs in, finds models, and names them. |
| Model         | `claude-opus-4-6`, `gpt-6-astra`                     | The model selected for the turn.                     |
| Agent runtime | `claude-cli`, `codex`, `copilot`, `muse`, `openclaw` | What runs the turn.                                  |
| Channel       | Discord, Slack, Telegram, WhatsApp                   | Where messages enter and leave OpenClaw.             |

There are two kinds of runtime:

- **Embedded harnesses** run inside OpenClaw's agent loop: the built-in
  `openclaw` runtime, and plugins such as `codex`, `copilot`, and `muse`.
- **CLI backends** run a local CLI process, such as `claude-cli`. The model ref
  stays the same. For example, `anthropic/claude-opus-5` with
  `agentRuntime.id: "claude-cli"` runs that Anthropic model through Claude CLI.

## Codex surfaces

Several features share the Codex name:

| You want...                                                                   | Use...                                                                                            |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| OpenAI agent turns through Codex, the usual subscription setup                | `openai/*` model refs with the `codex` plugin                                                     |
| Sign-in with a ChatGPT or Codex subscription                                  | An `openai` OAuth profile                                                                         |
| To bind, resume, steer, or stop Codex threads from chat                       | `/codex bind`, `/codex threads`, `/codex resume`, `/codex steer`, `/codex stop`                   |
| An OpenAI model on the built-in runtime                                       | `openai/<model>` with `agentRuntime.id: "openclaw"`. This also works with a subscription sign-in. |
| Codex through the external ACP adapter                                        | `runtime: "acp"`, `agentId: "codex"`. Only when you specifically want ACP.                        |
| Claude Code, Cursor, Droid, Gemini CLI, OpenCode, or another external harness | [ACP](/tools/acp-agents)                                                                          |
| OpenAI images, embeddings, speech, or realtime                                | `openai/*` with API-key auth                                                                      |

For the subscription setup, only the model ref is needed:

```json5
{
  agents: {
    defaults: {
      model: "openai/gpt-6-astra",
    },
  },
}
```

This does not switch you to API billing.

Older `codex-cli/*` and other legacy Codex model refs need
`openclaw doctor --fix`, which rewrites them to `openai/*` on the Codex runtime.

See [OpenAI](/providers/openai) and [Model providers](/concepts/model-providers)
for model refs, and the
[Codex runtime v1 support contract](/plugins/codex-harness/v1-support-contract#v1-support-contract)
for what Codex supports.

## Runtime ownership

Runtimes handle different parts of a turn:

| Surface                     | OpenClaw embedded                   | Codex app-server                                      |
| --------------------------- | ----------------------------------- | ----------------------------------------------------- |
| Model loop                  | OpenClaw                            | Codex app-server                                      |
| Main thread history         | OpenClaw transcript                 | Codex thread, copied to the OpenClaw transcript       |
| OpenClaw tools              | OpenClaw                            | Available through the Codex adapter                   |
| Native shell and file tools | OpenClaw                            | Codex tools, with OpenClaw hooks where supported      |
| Context engine              | OpenClaw                            | OpenClaw adds the assembled context to the Codex turn |
| Compaction                  | OpenClaw or selected context engine | Codex                                                 |
| Channel delivery            | OpenClaw                            | OpenClaw                                              |

A chat bound to a native Codex session can use that session's own model and
sign-in. If it uses native sign-in, it rejects per-run provider parameters. Use an
ordinary model chat when you need those parameters.

## Runtime selection

OpenClaw checks these in order:

1. **Model setting**: `agentRuntime` on a provider model entry, or in
   `agents.defaults.models["provider/model"]` or
   `agents.entries.*.models["provider/model"]`. A wildcard such as
   `agents.defaults.models["vllm/*"]` applies when no exact model matches.
2. **Provider setting**: `models.providers.<provider>.agentRuntime`.
3. **`auto`**: an installed runtime plugin can claim the provider and model.
4. Otherwise, the built-in `openclaw` runtime.

An explicit session runtime override takes precedence over these settings.
Whole-agent runtime settings and `OPENCLAW_AGENT_RUNTIME` are ignored. Run
`openclaw doctor --fix` to remove them.

If you name a plugin runtime that is not installed or does not support the model
or sign-in, the turn fails. OpenClaw does not switch runtimes after one has
started.

### OpenAI models

With the `codex` plugin enabled, `auto` uses Codex for OpenAI's official Platform
Responses and ChatGPT Responses endpoints. These stay on the built-in runtime:

- custom endpoints
- Completions adapters
- models with custom headers, request parameters, timeouts, or payload
  compatibility settings

If you select `codex` explicitly for a model with custom request settings, it
still runs on the built-in runtime, so those settings are not lost.

Valid `fastMode` and `thinking` settings do not prevent native runtimes.
Neither do `compat.supportsReasoningEffort: true`, a
`compat.supportedReasoningEfforts` list of standard levels (`none`, `minimal`,
`low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `persistent`) with at least
one other than `none`, a `compat.thinkingLevels` list of canonical thinking
levels with at least one other than `off`, or a canonical
`compat.defaultThinkingLevel`. Turning reasoning off, or using custom effort or
thinking names, keeps the model on the built-in runtime.

### Claude CLI

```json5
{
  agents: {
    defaults: {
      model: "anthropic/claude-opus-5",
      models: {
        "anthropic/claude-opus-5": {
          agentRuntime: { id: "claude-cli" },
        },
      },
    },
  },
}
```

Older refs such as `claude-cli/claude-opus-4-7` still work. Run
`openclaw doctor --fix` to rewrite them. Doctor leaves them in place, with a
warning, if you also use the same provider's models on another runtime.

## GitHub Copilot agent runtime

The external `@openclaw/copilot` plugin adds a `copilot` runtime for the
`github-copilot` provider. `auto` never selects it, so set it on a model or
provider:

```json5
{
  agents: {
    defaults: {
      model: "github-copilot/gpt-5.5",
      models: {
        "github-copilot/gpt-5.5": {
          agentRuntime: { id: "copilot" },
        },
      },
    },
  },
}
```

See [GitHub Copilot agent runtime](/plugins/copilot).

## Muse Code agent runtime

The external `@openclaw/muse` plugin adds a `muse` runtime for the `meta`
provider. `auto` never selects it. Set `agentRuntime.id: "muse"` on a `meta/*`
model or provider. See [Muse Code agent runtime](/plugins/muse).

## Compatibility contract

If you write a runtime plugin, document how it handles each of these:

- the model loop, and who keeps the main thread history
- OpenClaw tools and their hooks
- native tool hooks
- the context engine lifecycle
- compaction data
- anything it does not support

See [Agent harness plugins](/plugins/sdk-agent-harness).

## Status labels

Status output shows a model ref, such as `openai/gpt-6-astra`, and a runtime, such
as `codex`. A channel label shows where the conversation takes place.

If the runtime is not what you expect, check the model's and provider's
`agentRuntime` settings first. Status predicts the runtime for the next turn
without checking credentials. The finished turn records the runtime that ran.

## Related

- [Codex harness](/plugins/codex-harness)
- [Codex runtime behavior](/plugins/codex-harness/runtime-behavior)
- [GitHub Copilot agent runtime](/plugins/copilot)
- [Muse Code agent runtime](/plugins/muse)
- [OpenAI](/providers/openai)
- [Agent harness plugins](/plugins/sdk-agent-harness)
- [Agent loop](/concepts/agent-loop)
- [Models](/concepts/models)
- [Status](/cli/status)
- [Code Mode](/tools/code-mode) — an experimental agent-runtime feature with automatic per-model activation
- [Agent runtime architecture](https://github.com/openclaw/openclaw/blob/main/contributing/agent-runtime-architecture.md) — code layout, module boundaries, and how the built-in runtime is selected
