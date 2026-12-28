---
summary: "FAQ: model defaults, selection, aliases, switching, failover, and auth profiles"
read_when:
  - Choosing or switching models, configuring aliases
  - Debugging model failover / "All models failed"
  - Understanding auth profiles and how to manage them
title: "FAQ: models and auth"
sidebarTitle: "Models FAQ"
---

Questions about models and auth profiles. For everything else, see the main [FAQ](/help/faq).

## Models: defaults, selection, aliases, switching

<AccordionGroup>
  <Accordion title='What is the "default model"?'>
    The model an agent uses when you have not picked another one. Set it with
    `agents.defaults.model.primary`, as `provider/model`, for example
    `openai/gpt-5.5`. Always include the provider.

  </Accordion>

  <Accordion title="What model do you recommend?">
    The strongest recent model your provider offers, especially for agents that use tools or
    read untrusted content. Weaker or heavily quantized models are easier to trick with
    prompt injection. Use cheaper models only for simple, low-risk chats.

    You can set a different model per agent. See [Models](/concepts/models) and
    [Security](/gateway/security).

  </Accordion>

  <Accordion title="How do I switch models without wiping my config?">
    In chat, choose which sessions should use the model.

    - `/model <model> -s` changes only the current session.
    - `/model <model> -a` changes the current session and this agent's primary model.
    - `/model <model> -g` changes the current session and the global default.

    Only owners and admins can use `-a` and `-g`.
    Without a flag, `/model <model>` changes only the current session, unless you set a
    [model selection scope](/gateway/config-agents/models#agentsdefaultsmodelselectionscope).

    To change the global default from the CLI, run `openclaw models set <model>` or
    `openclaw configure --section model`. You can also edit `agents.defaults.model` in
    `~/.openclaw/openclaw.json`.

    **An agent's primary model takes precedence over the global default.**
    `-a` sets `agents.entries.<agent>.model`. Both `-g` and `openclaw models set` update
    `agents.defaults.model.primary`, so new sessions for that agent still use its own model.
    Run `openclaw models status --agent main` to check the `main` agent.
    To change its primary model, use `/model <model> -a` again in that agent's chat.

    For RPC edits, use `config.patch`, not `config.apply` with a partial object. If you did
    overwrite your config, see [how to recover](/help/faq/config-basics#config-apply-wiped-my-config-how-do-i-recover-and-avoid-this).

  </Accordion>

  <Accordion title="Can I use self-hosted models (llama.cpp, vLLM, Ollama)?">
    Yes. Ollama is the easiest path:

    1. Install Ollama from `https://ollama.com/download`
    2. Pull a local model, e.g. `ollama pull gemma4`
    3. For cloud models too, run `ollama signin`
    4. Run `openclaw onboard`, choose `Ollama`, then `Local` or `Cloud + Local`

    To switch later, run `openclaw models list`, then `openclaw models set ollama/<model>`.

    [llmman](/providers/llmman) can run llama.cpp, vLLM, or MLX models, and can send large
    requests to a hosted model.

    Small or heavily quantized models are easier to trick with prompt injection. If you use one
    for an agent with tools, enable [sandboxing](/gateway/sandboxing) and strict tool allowlists.

    See [Ollama](/providers/ollama) and [Local models](/gateway/local-models).

  </Accordion>

  <Accordion title="How do I switch models on the fly (without restarting)?">
    Send `/model <name> -s` as its own message. `/model list` shows the choices,
    `/model default -s` goes back to the default, and `/model status` shows what is in use.
    See [Slash commands](/tools/slash-commands).

    Add `@profile` to choose an auth profile for the session:

    ```text
    /model opus@anthropic:default -s
    /model opus@anthropic:work -s
    ```

    Later model changes keep that profile if it still fits the provider.

  </Accordion>

  <Accordion title="If two providers expose the same model id, which one does /model use?">
    The one you name. `qianfan/deepseek-v4-flash` and `deepseek/deepseek-v4-flash` are
    different models, and OpenClaw does not switch between them.

    A model you pick with `/model` has no fallback: if it fails, you see the error. Configured
    fallbacks apply to configured defaults and cron jobs. See
    [Model failover](/concepts/model-failover).

  </Accordion>

  <Accordion title="Can I use GPT 5.5 for daily tasks and Codex 5.5 for coding?">
    Yes. Create a separate agent for coding with its own model, or switch with `/model`.
    Sign in with `openclaw models auth login --provider openai` for ChatGPT/Codex
    subscription access. An OpenAI API key also covers images, embeddings, and speech.

    See [Models](/concepts/models) and [Multi-Agent Routing](/concepts/multi-agent).

  </Accordion>

  <Accordion title="How do I configure fast mode for GPT 5.5?">
    - **Per session:** send `/fast on`.
    - **By default:** set `agents.defaults.models["openai/gpt-5.5"].params.fastMode` to `true`.
    - **Automatic:** `/fast auto` or `fastMode: "auto"` uses fast mode for the first 60 seconds
      of a run. Change the cutoff with `params.fastAutoOnSeconds`.

    ```json5
    {
      agents: {
        defaults: {
          models: {
            "openai/gpt-5.5": {
              params: {
                fastMode: "auto",
                fastAutoOnSeconds: 30,
              },
            },
          },
        },
      },
    }
    ```

    A session's `/fast` setting wins over config. See [Thinking and fast mode](/tools/thinking).

  </Accordion>

  <Accordion title='Why do I see "Model ... is not allowed" and then no reply?'>
    `agents.defaults.modelPolicy.allow` limits which models can be chosen. A model outside that
    list returns:

    ```text
    Model override "provider/model" is not allowed by agents.defaults.modelPolicy.allow.
    ```

    Add the model or a wildcard such as `"provider/*"` to the list, empty the list, or pick a
    model from `/model list`.

  </Accordion>

  <Accordion title='Why do I see "Unknown model: minimax/MiniMax-M3"?'>
    Either your OpenClaw version is too old to know the model, or MiniMax is not set up. Update
    OpenClaw, then check that MiniMax has a key or login. See [MiniMax](/providers/minimax).

  </Accordion>

  <Accordion title="Can I use MiniMax as my default and OpenAI for complex tasks?">
    Yes. Switch models per session, or use a separate agent. Fallbacks are for errors, not for
    hard tasks.

    ```json5
    {
      env: { vars: { MINIMAX_API_KEY: "sk-...", OPENAI_API_KEY: "sk-..." } },
      agents: {
        defaults: {
          model: { primary: "minimax/MiniMax-M3" },
          models: {
            "minimax/MiniMax-M3": { alias: "minimax" },
            "openai/gpt-5.5": { alias: "gpt" },
          },
        },
      },
    }
    ```

    Then send `/model gpt -s`. For separate agents, see
    [Multi-Agent Routing](/concepts/multi-agent).

  </Accordion>

  <Accordion title="Are opus / sonnet / gpt built-in shortcuts?">
    Yes. Each one works when its model exists in `agents.defaults.models`:

    | Alias | Resolves to |
    | --- | --- |
    | `opus` | `anthropic/claude-opus-5-6` |
    | `sonnet` | `anthropic/claude-sonnet-5-6` |
    | `gpt` | `openai/gpt-5.4` |
    | `gpt-mini` | `openai/gpt-5.4-mini` |
    | `gpt-nano` | `openai/gpt-5.4-nano` |
    | `gemini` | `google/gemini-4-carbon` |
    | `gemini-flash` | `google/gemini-3.8-flash` |
    | `gemini-flash-lite` | `google/gemini-3.5-flash-lite` |

    Your own alias with the same name overrides the built-in one.

  </Accordion>

  <Accordion title="How do I define/override model shortcuts (aliases)?">
    Aliases live at `agents.defaults.models.<modelId>.alias`:

    ```json5
    {
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-opus-4-6" },
          models: {
            "anthropic/claude-opus-4-6": { alias: "opus" },
            "anthropic/claude-sonnet-4-6": { alias: "sonnet" },
          },
        },
      },
    }
    ```

    Then send `/model sonnet -s`.

  </Accordion>

  <Accordion title="How do I add models from other providers like OpenRouter or Z.AI?">
    Add the key and the model. For OpenRouter:

    ```json5
    {
      agents: {
        defaults: {
          model: { primary: "openrouter/anthropic/claude-sonnet-4-6" },
          models: { "openrouter/anthropic/claude-sonnet-4-6": {} },
        },
      },
      env: { vars: { OPENROUTER_API_KEY: "sk-or-..." } },
    }
    ```

    For Z.AI (GLM models):

    ```json5
    {
      agents: {
        defaults: {
          model: { primary: "zai/glm-5.1" },
          models: { "zai/glm-5.1": {} },
        },
      },
      env: { vars: { ZAI_API_KEY: "..." } },
    }
    ```

    Without a key you get an error such as `No API key found for provider "zai"`.

    A new agent uses the shared auth profiles. If it needs its own, run
    `openclaw models auth login --provider <providerId> --agent <agentId>` on the Gateway
    host. Never share one `agentDir` between agents. See
    [Multi-Agent Routing](/concepts/multi-agent).

  </Accordion>
</AccordionGroup>

## Model failover and "All models failed"

<AccordionGroup>
  <Accordion title="How does failover work?">
    When a model fails, OpenClaw first tries another auth profile for the same provider. Then
    it tries the next model in `agents.defaults.model.fallbacks`. Failing profiles are skipped
    for a while.

    - Rate limits, billing problems, and temporary provider errors move on to the next option.
    - A conversation that is too long is compacted and retried first.
    - One request larger than the provider's whole tokens-per-minute limit fails without a fallback.

    To turn off fallback for an agent, set `agents.entries.<agentId>.model.fallbacks` to `[]`.
    A scheduled job or plugin can still set its own fallbacks. To avoid hosted models, list
    only local ones there too.

    See [Model failover](/concepts/model-failover#which-errors-advance-fallback) for the full rules.

  </Accordion>

  <Accordion title='What does "No credentials found for profile anthropic:default" mean?'>
    OpenClaw has no credentials saved for that auth profile. Check these:

    - If an older install still has `auth-profiles.json`, run `openclaw doctor --fix` to import it.
    - A key set only in your shell does not reach a Gateway that runs as a service. Put
      `ANTHROPIC_API_KEY` in `~/.openclaw/.env`.
    - Run `openclaw models status --agent <agentId>` to check the right agent, and add
      `--agent <agentId>` when you log in.
    - In remote mode, run these commands on the Gateway host.

    If the message names `anthropic` without a suffix, the agent is pinned to a profile that
    does not exist. Either:

    - Use Claude CLI: run `openclaw models auth login --provider anthropic
      --method cli --set-default` on the gateway host.
    - Use an API key: put `ANTHROPIC_API_KEY` in `~/.openclaw/.env` on the gateway host, then
      clear the pinned order:

      ```bash
      openclaw models auth order clear --provider anthropic
      ```

  </Accordion>

  <Accordion title="Why did it also try Google Gemini and fail?">
    Google Gemini is in your fallback list or aliases, but has no key. Add Google auth, or
    remove the Google models from `agents.defaults.model.fallbacks`.

    For `LLM request rejected: thinking signature required` with Google Antigravity, start a
    new session or send `/thinking off`.

  </Accordion>
</AccordionGroup>

## Auth profiles: what they are and how to manage them

See [OAuth](/concepts/oauth) for sign-in, token storage, and multi-account setups.

<AccordionGroup>
  <Accordion title="What is an auth profile?">
    A named credential (API key, token, or OAuth login) for one provider. Agents share the
    profiles in `~/.openclaw/state/openclaw.sqlite`. An agent's own profiles win over them and
    live in `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`.

    List them with `openclaw models auth list`. It does not show secrets. See
    [Models CLI](/cli/models#auth-profiles).

  </Accordion>

  <Accordion title="What are typical profile IDs?">
    `<provider>:<name>`, for example `anthropic:default`, `anthropic:<email>` for OAuth, or a
    name you choose, such as `anthropic:work`.

  </Accordion>

  <Accordion title="Can I control which auth profile is tried first?">
    Yes. Set `auth.order.<provider>` in config, or set an order for one agent with the
    commands below.

    OpenClaw skips a profile for a while after rate limits, timeouts, auth failures, or billing
    errors. See which ones under `auth.unusableProfiles` in `openclaw models status --json`.

    ```bash
    # Defaults to the configured default agent (omit --agent)
    openclaw models auth order get --provider anthropic

    # Lock rotation to a single profile
    openclaw models auth order set --provider anthropic anthropic:default

    # Or set an explicit order (fallback within provider)
    openclaw models auth order set --provider anthropic anthropic:work anthropic:default

    # Clear override (fall back to config auth.order / round-robin)
    openclaw models auth order clear --provider anthropic

    # Target a specific agent
    openclaw models auth order set --provider anthropic --agent main anthropic:default
    ```

    Check the result with `openclaw models status --probe`. A profile missing from an explicit
    order shows `excluded_by_auth_order`.

  </Accordion>

  <Accordion title="OAuth vs API key - what is the difference?">
    - **OAuth or CLI login** uses your subscription where the provider supports it. For
      Anthropic, check [current billing](/providers/anthropic) first.
    - **API keys** bill per token.

  </Accordion>
</AccordionGroup>

## Related

- [FAQ](/help/faq) — the main FAQ
- [FAQ — quick start and first-run setup](/help/faq-first-run)
- [Model selection](/concepts/model-providers)
- [Model failover](/concepts/model-failover)
