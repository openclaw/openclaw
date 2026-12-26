---
summary: "Prompt contribution, transport, Fast mode, compaction, and route compat"
read_when:
  - You are tuning transport, Fast mode, or service tier for openai/*
  - You need stricter GPT-5 agent execution behavior
  - You are debugging server-side compaction or OpenAI-compatible proxy behavior
title: "OpenAI advanced configuration"
sidebarTitle: "Advanced configuration"
---

## GPT-5 prompt contribution

OpenClaw adds an optional friendly style to GPT-5 prompts. GPT-6 models do not get it.
This setting controls the style:

| Value                  | Effect                                      |
| ---------------------- | ------------------------------------------- |
| `"friendly"` (default) | Enable the friendly interaction-style layer |
| `"on"`                 | Alias for `"friendly"`                      |
| `"off"`                | Disable only the friendly style layer       |

<Tabs>
  <Tab title="Config">
    ```json5
    {
      plugins: {
        entries: {
          openai: {
            config: { personality: "friendly" },
          },
        },
      },
    }
    ```
  </Tab>
  <Tab title="CLI">
    ```bash
    openclaw config set plugins.entries.openai.config.personality off
    ```
  </Tab>
</Tabs>

If config validation rejects an old `agents.defaults.promptOverlays` key, run
`openclaw doctor --fix` to move its value here.

## Advanced configuration

Setting `transport` or `serviceTier` makes an automatically routed model run on
OpenClaw instead of Codex. Fast mode settings do not. See
[Runtime selection](/concepts/agent-runtimes#runtime-selection).

<AccordionGroup>
  <Accordion title="Transport (WebSocket vs SSE)">
    Direct API-key requests use SSE by default. Set `params.transport` when you
    want Responses WebSocket mode on an eligible official OpenAI endpoint.

    | Value                 | Behavior |
    | --------------------- | -------- |
    | `"sse"` (default)     | Stream each request over SSE |
    | `"auto"`              | Prefer one WebSocket per session |
    | `"websocket-cached"`  | Use one WebSocket per session |
    | `"websocket"`         | Use a new WebSocket for each request |

    If a WebSocket cannot connect, OpenClaw uses SSE.

    ```json5
    {
      agents: {
        defaults: {
          models: {
            "openai/gpt-5.5": {
              agentRuntime: { id: "openclaw" },
              params: { transport: "auto" },
            },
          },
        },
      },
    }
    ```

    Related OpenAI docs:
    - [Responses API WebSocket mode](https://developers.openai.com/api/docs/guides/websocket-mode)
    - [Streaming API responses (SSE)](https://platform.openai.com/docs/guides/streaming-responses)

  </Accordion>

  <Accordion title="Fast mode">
    Set Fast mode for `openai/*` in either place:

    - **Chat/UI:** `/fast status|auto|on|off|ultrafast|default`
    - **Config:** `agents.defaults.models["<provider>/<model>"].params.fastMode`

    | Value | Behavior on the OpenClaw runtime |
    | --- | --- |
    | `true` | Sends `service_tier = "priority"` |
    | `"ultrafast"` | Sends `service_tier = "ultrafast"` and limits context to 260,000 tokens |
    | `"auto"` | Starts fast, then sends later calls in the turn at normal speed after 60 seconds. Change the time with `params.fastAutoOnSeconds`. |

    The Control UI offers only the speeds your model and account support. If your
    chosen speed is not available, OpenClaw uses the next slower one and keeps your
    preference. If OpenAI served a different speed, the Speed tooltip shows it.

    For a model entry you write yourself, list the tiers it accepts in
    `compat.supportedServiceTiers`. An explicit `service_tier` that the model does not
    support fails the request. A
    configured fallback model can still run.

    ```json5
    {
      agents: {
        defaults: {
          models: {
            "openai/gpt-5.5": {
              agentRuntime: { id: "openclaw" },
              params: { fastMode: "auto", fastAutoOnSeconds: 30 },
            },
          },
        },
      },
    }
    ```

    OpenClaw uses the first setting it finds: inline message, stored session,
    per-agent default, global default, then per-model `params.fastMode`.
    `/fast default` clears only the session setting. See
    [Thinking levels](/tools/thinking#fast-mode-%2Ffast) and
    [Codex harness](/plugins/codex-harness/commands#shared-fast-mode-and-codex-fast-mode).

    Fast mode costs more, and the price depends on the model. GPT-5.6 Sol costs 2×
    Standard token prices through the API. With a ChatGPT/Codex subscription, GPT-5.6
    and GPT-5.5 use 2.5× Standard credits. See
    [Fast mode](https://openai.com/api-priority-processing/),
    [API pricing](https://developers.openai.com/api/docs/pricing), and
    [Codex speed](https://learn.chatgpt.com/docs/agent-configuration/speed).

  </Accordion>

  <Accordion title="OpenAI API Fast mode with service_tier">
    Set an explicit tier for a model on the OpenClaw runtime:

    ```json5
    {
      agents: {
        defaults: {
          models: {
            "openai/gpt-5.5": {
              agentRuntime: { id: "openclaw" },
              params: { serviceTier: "priority" },
            },
          },
        },
      },
    }
    ```

    Supported values are `auto`, `default`, `flex`, `priority` (Fast mode), and
    `ultrafast`, depending on the account and model. A session or per-message speed
    wins over this setting.

    `flex` is OpenAI's slower, discounted tier, which OpenAI is
    [winding down](https://developers.openai.com/api/docs/guides/flex-processing)
    (not on GPT-6.2 Astra or Sol, nor future models). Flex responses can
    outlast the 120-second first-event and idle watchdogs: raise
    `models.providers.openai.timeoutSeconds` (OpenAI's examples use 900). It
    applies to every `openai/*` model; lower run or agent timeouts still win.

    <Warning>
    Native Codex ignores `params.serviceTier`. Set
    `plugins.entries.codex.config.appServer.serviceTier` for Codex instead.
    </Warning>

  </Accordion>

  <Accordion title="Saved item conflicts (Responses API)">
    If OpenAI rejects saved items with `item_conflict`, OpenClaw repairs the
    transcript and retries. If the reply says recovery failed, retry, run `/compact`,
    or switch models. Gateway logs record `item_conflict_recovery` with the outcome.

  </Accordion>

  <Accordion title="Strict-agentic GPT mode">
    GPT-5-family `openai` models on the OpenClaw runtime use `strict-agentic` by default. It retries empty or reasoning-only turns and offers `progress_card` for longer work, unless `tools.updatePlan` disables it. To opt out:

    ```json5
    {
      agents: {
        defaults: {
          embeddedAgent: { executionContract: "default" },
        },
      },
    }
    ```

    This setting has no effect on other models or on native Codex.

  </Accordion>

  <Accordion title="Native vs OpenAI-compatible routes">
    OpenClaw sends OpenAI-only fields (`service_tier`, `store`, prompt-cache hints, and
    strict tool schemas) to OpenAI and Azure OpenAI, but not to generic
    OpenAI-compatible proxies.

    For models set to `openai-completions` on `api.openai.com`, OpenClaw sends turns
    that use tools with reasoning to `/v1/responses`, because Chat Completions rejects
    them.

    To send extra request fields to a proxy such as vLLM, use `params.extraBody` (alias
    `extra_body`) or `params.chat_template_kwargs`.

    `params.extraBody` also works on OpenAI itself for models with
    `api: "openai-completions"`. For example, to send an
    [OpenAI safety identifier](https://developers.openai.com/api/docs/guides/safety-best-practices#implement-safety-identifiers):

    ```json5
    { extraBody: { safety_identifier: "<stable-user-id-hash>" } }
    ```

    Supply a stable hash that contains no personal data. This does not apply to
    `api: "openai-responses"` models or native Codex.

  </Accordion>
</AccordionGroup>
