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

OpenClaw adds a behavior contract (persona persistence, execution safety, tool
discipline, output shape, completion checks, verification) and an optional
friendly style only to GPT-5 prompts. GPT-6 models, including Astra and Sol,
get the shared instructions only. Native Codex threads also use OpenClaw's base
instructions; if you supply your own Codex base instructions, OpenClaw sends its
policy as developer instructions instead. This setting controls the friendly
style:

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

Values are case-insensitive. The retired `agents.defaults.promptOverlays` key
is rejected by config validation; `openclaw doctor --fix` migrates its
personality value into `plugins.entries.openai.config.personality`.

## Advanced configuration

`transport` and `serviceTier` are embedded-provider request settings: they keep
an `auto` route on OpenClaw instead of selecting Codex, and can select the
OpenClaw fallback even with `agentRuntime.id: "codex"`. `fastMode` /
`fast_mode` and cutoff keys do not affect runtime selection. See
[Runtime selection](/concepts/agent-runtimes#runtime-selection).

<AccordionGroup>
  <Accordion title="Transport (WebSocket vs SSE)">
    Direct API-key requests use SSE by default. Set `params.transport` when you
    want Responses WebSocket mode on an eligible official OpenAI endpoint.

    | Value                 | Behavior |
    | --------------------- | -------- |
    | `"sse"` (default)     | Stream each request over SSE |
    | `"auto"`              | Prefer a session-cached WebSocket, with pre-dispatch SSE fallback |
    | `"websocket-cached"`  | Explicitly use the session-cached WebSocket path, with the same pre-dispatch SSE fallback |
    | `"websocket"`         | Use a transient WebSocket for the request, with pre-dispatch SSE fallback |

    Cached modes keep one connection per session and send only new input with
    `previous_response_id` when history still matches. Idle connections expire
    after five minutes. A failure before dispatch falls back to SSE; after
    dispatch, unknown-outcome failures stop without replay. The rejections
    `previous_response_not_found`, `websocket_connection_limit_reached`, and
    Zero Data Retention `unsupported_parameter` for `previous_response_id`
    retry once over SSE with full history.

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

    Single SSE events over 16 MiB are cancelled.

    Related OpenAI docs:
    - [Responses API WebSocket mode](https://developers.openai.com/api/docs/guides/websocket-mode)
    - [Streaming API responses (SSE)](https://platform.openai.com/docs/guides/streaming-responses)

  </Accordion>

  <Accordion title="Fast mode">
    OpenClaw exposes a shared fast-mode toggle for `openai/*`:

    - **Chat/UI:** `/fast status|auto|on|off|ultrafast|default`
    - **Config:** `agents.defaults.models["<provider>/<model>"].params.fastMode`

    On the embedded runtime, fast mode sends `service_tier = "priority"`
    (OpenAI API Fast mode, formerly Priority processing). `/fast ultrafast` or
    `params.fastMode: "ultrafast"` sends `service_tier = "ultrafast"` and caps the
    context budget at **260,000 tokens** (smaller configured budgets still win).
    Fast mode does not change `reasoning` or `text.verbosity`.

    `fastMode: "auto"` starts new model calls fast, then runs retry, fallback,
    tool-result, and continuation calls after the cutoff without fast mode. The
    cutoff defaults to 60 seconds; set `params.fastAutoOnSeconds` on the model.

    The Control UI offers only tiers the model, route, and API account support
    (for example, GPT-6 Cyber shows Standard only); the hosted catalog can update
    `compat.supportedServiceTiers`. An unavailable preferred speed falls back
    Ultrafast → Fast → Standard, never upward, without changing the saved
    preference. An unsupported explicit `service_tier` fails that model's request
    locally; configured fallback models can run without that tier. Custom
    endpoints and ChatGPT account catalogs keep their own tier policy.

    If OpenAI rejects `service_tier` before any output, OpenClaw retries at the
    next slower tier. After two consecutive Ultrafast rejections on the same
    account and model, requests use Fast for ten minutes or twenty requests,
    then probe Ultrafast again; this cooldown resets on Gateway restart. If a
    response reports a different served tier, the Speed tooltip shows requested
    and served tiers for a minute. Tier errors are not retried after
    cancellation or an ambiguous connection failure.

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

    <Note>
    The full precedence is inline message, stored session, per-agent default,
    global default, per-model `params.fastMode`, then off. `/fast default`
    clears only the session layer. `/status` reports the resolved OpenClaw
    policy and runtime, not the upstream service tier actually honored or
    returned. See [Thinking levels](/tools/thinking#fast-mode-%2Ffast) and
    [Codex harness](/plugins/codex-harness/commands#shared-fast-mode-and-codex-fast-mode).
    </Note>

    Fast mode is premium-priced and model-specific. GPT-5.6 Sol API Fast mode
    currently costs 2× Standard token pricing, with long-context multipliers
    stacking as described in [context window defaults and long-context opt-in](/providers/openai/setup#context-window-defaults-and-long-context-opt-in). ChatGPT/Codex-credit Fast mode is a separate
    billing system: GPT-5.6 and GPT-5.5 currently consume 2.5× Standard credits,
    while API-key Codex runs use API token pricing. See
    [Fast mode](https://openai.com/api-priority-processing/),
    [API pricing](https://developers.openai.com/api/docs/pricing), and
    [Codex speed](https://learn.chatgpt.com/docs/agent-configuration/speed).

  </Accordion>

  <Accordion title="OpenAI API Fast mode with service_tier">
    OpenAI now calls this API product Fast mode; it was formerly Priority
    processing. OpenClaw sends the wire value
    `service_tier = "priority"`. Set an explicit tier per
    model on the embedded OpenClaw runtime:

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

    Supported values: `auto`, `default`, `flex`, `priority`, `ultrafast`,
    depending on route, account, and model. `serviceTier` / `service_tier` is a
    default: a session or per-message speed wins (Standard sends `default`, Fast
    `priority`, Ultrafast `ultrafast`). `/fast default` clears the session
    override. Speed changes apply to later requests, not one in flight.

    `flex` is OpenAI's slower, discounted tier, which OpenAI is
    [winding down](https://developers.openai.com/api/docs/guides/flex-processing)
    (not on GPT-6.2 Astra or Sol, nor future models). Flex responses can
    outlast the 120-second first-event and idle watchdogs: raise
    `models.providers.openai.timeoutSeconds` (OpenAI's examples use 900). It
    applies to every `openai/*` model; lower run or agent timeouts still win.

    <Warning>
    `params.serviceTier` is forwarded only by the embedded runtime on OpenAI
    Responses routes (including compatible base URLs) and ChatGPT endpoints
    (`chatgpt.com/backend-api`). Configure native Codex separately with
    `plugins.entries.codex.config.appServer.serviceTier`; the shared Fast-mode
    control can override it.
    </Warning>

  </Accordion>

  <Accordion title="Saved item conflicts (Responses API)">
    If the server rejects saved items with `item_conflict` before output starts,
    OpenClaw retries once with saved conversation text and tool results, without
    the rejected item IDs or reasoning, and saves the repair in the transcript.
    After output starts, the repair applies to the next request (`deferred`);
    the same turn retries only when the run is provably replay-safe. Gateway logs
    record `item_conflict_recovery` with the outcome (`started`, `recovered`,
    `failed`, or `deferred`). If recovery fails, the reply suggests retry,
    `/compact`, or switching models. Subagent completion deliveries retry up to
    three times.

    OpenAI Responses sessions on the embedded runtime compact with OpenClaw's own
    [checkpoint](/concepts/compaction) on every route.

  </Accordion>

  <Accordion title="Strict-agentic GPT mode">
    GPT-5-family `openai` models on the embedded runtime default to the
    `strict-agentic` execution contract. Opt out with:

    ```json5
    {
      agents: {
        defaults: {
          embeddedAgent: { executionContract: "default" },
        },
      },
    }
    ```

    Setting `"strict-agentic"` explicitly is a no-op: it is already the default
    on supported models and inert on other provider/model pairs.

    With `strict-agentic` active, OpenClaw:
    - Makes `progress_card` available for substantial work unless `tools.updatePlan` disables it
    - Retries structurally empty or reasoning-only turns with a visible-answer
      continuation
    - Uses explicit harness plan events when the selected harness provides
      them

    It does not apply to the native Codex app-server harness, which manages its
    own turn and plan behavior.

  </Accordion>

  <Accordion title="Native vs OpenAI-compatible routes">
    OpenClaw treats direct OpenAI, Codex, and Azure OpenAI endpoints
    differently from generic OpenAI-compatible `/v1` proxies:

    **Native routes** (`openai/*`, Azure OpenAI):
    - Keep `reasoning: { effort: "none" }` only for models that support the
      OpenAI `none` effort
    - Omit disabled reasoning for models or proxies that reject
      `reasoning.effort: "none"`
    - Default tool schemas to strict mode
    - Attach hidden attribution headers on verified native hosts only (Azure
      OpenAI does not get these headers, even though it is a native route)
    - Keep OpenAI-only request shaping (`service_tier`, `store`,
      reasoning-compat, prompt-cache hints)
    - Send tool-bearing turns for reasoning models configured with
      `openai-completions` on `api.openai.com` to `/v1/responses`, because
      Chat Completions rejects function tools with reasoning for current GPT
      models. Credentials, endpoint host, and proxy routes are unchanged.

    **Proxy/compatible routes:**
    - Use looser compat behavior
    - Strip Completions `store` from non-native `openai-completions` payloads
    - Accept advanced `params.extra_body`/`params.extraBody` pass-through JSON
      for OpenAI-compatible Completions proxies
    - Accept `params.chat_template_kwargs` for OpenAI-compatible Completions
      proxies such as vLLM
    - Do not force strict tool schemas or native-only headers

    Both native OpenAI and compatible `openai-completions` routes accept
    `params.extraBody` (alias `extra_body`). For example, to send an explicit
    [OpenAI safety identifier](https://developers.openai.com/api/docs/guides/safety-best-practices#implement-safety-identifiers),
    configure a model with `api: "openai-completions"` and set its per-model
    params:

    ```json5
    { extraBody: { safety_identifier: "<stable-user-id-hash>" } }
    ```

    Supply a stable, non-PII hash yourself; OpenClaw does not derive it from
    user identity. This passthrough applies on the embedded runtime only, not to
    `api: "openai-responses"` models or native Codex.

    If a tool schema is incompatible with strict mode, the request uses
    `strict: false` and debug logs report it under `openai-transport`.

  </Accordion>
</AccordionGroup>
