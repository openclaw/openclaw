---
summary: "How model refs work, why adding a provider keeps your primary model, and when Codex or a CLI runs it"
read_when:
  - You need the basics of model refs and model commands
  - You are adding provider auth and want to keep your primary model
  - You want to know which runtime runs your OpenAI or CLI model
title: "Quick rules"
---

## Quick rules

<AccordionGroup>
  <Accordion title="Model refs and CLI helpers">
    - Model refs use `provider/model`, for example `opencode/claude-opus-4-6`.
    - `agents.defaults.models` stores aliases and per-model settings. `agents.defaults.modelPolicy.allow` is the optional allowlist.
    - Commands: `openclaw onboard`, `openclaw models list`, `openclaw models set <provider/model>`.
    - `models.providers.*.maxTokens` sets the provider's default output limit.
    - On each `models.providers.*.models[]` entry, `contextWindow` is the model's full window, `contextTokens` limits the input, and `maxTokens` sets the output limit. An output limit cannot be larger than the window.
    - For fallbacks and cooldowns, see [Model failover](/concepts/model-failover).

  </Accordion>
  <Accordion title="Adding provider auth does not change your primary model">
    Adding or reconnecting a provider keeps your current `agents.defaults.model.primary`. This applies to `openclaw configure`, `openclaw models auth login`, and sign-in in the Control UI.

    When the agent has no model yet, the Control UI tests and selects one that the provider recommends, or the first available one.

    To change the default, use `openclaw models set <provider/model>` or `openclaw models auth login --provider <id> --set-default`.

  </Accordion>
  <Accordion title="OpenAI provider/runtime split">
    The model ref and the runtime are separate choices. `openai/<model>` selects the provider and model. The prefix alone does not select Codex.

    | `agentRuntime.id`  | What runs the model                                                                                                                                              |
    | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | Unset or `auto`    | Codex, only for an official OpenAI or ChatGPT Responses connection without custom request settings. Otherwise OpenClaw. Fast mode settings do not affect this. |
    | `"openclaw"`       | Always OpenClaw                                                                                                                                                  |
    | `"codex"`          | Always Codex. The run fails if the connection is not compatible                                                                                                  |

    Custom endpoints and Completions connections stay on OpenClaw. Unencrypted HTTP to official OpenAI endpoints is rejected.

    New OpenAI API-key and ChatGPT sign-ins select `openai/gpt-6-astra`. If your account does not have it, choose `openai/gpt-5.5`. The `openai/gpt-5.6` alias works with an API key and means Sol.

    `openclaw doctor --fix` rewrites old Codex model refs to `openai/<model>`. See [OpenAI implicit agent runtime](/providers/openai/runtimes#implicit-agent-runtime), [Codex harness](/plugins/codex-harness), and [Agent runtimes](/concepts/agent-runtimes).

  </Accordion>
  <Accordion title="CLI runtimes">
    To run a model through a local CLI, keep the standard ref, such as `anthropic/claude-*` or `google/gemini-*`. Then set `agentRuntime.id` for that provider or model to `claude-cli` or `google-gemini-cli`.

    `openclaw doctor --fix` moves old `claude-cli/*`, `google-gemini-cli/*`, and `codex-cli/*` refs to standard ones. Old `codex-cli/*` refs then use the Codex app-server.

  </Accordion>
</AccordionGroup>
