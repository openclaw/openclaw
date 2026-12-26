---
summary: "Pick an OpenAI model ref, including GPT-6.3 Astra, GPT-6.1 Sol, GPT-6 Astra, Sol, Luna, and the GPT-5.6 tiers"
read_when:
  - You are choosing which OpenAI model ref to run
  - You want to select GPT-6.1 Sol, GPT-6 Sol, or Luna
  - You want Astra async tools, mid-turn steering, or cached reasoning changes
  - Your account does not expose a GPT-5.6 tier
title: "OpenAI models"
sidebarTitle: "Models"
---

## GPT-6.3 Astra

Select `openai/gpt-6.3-astra` if your OpenAI API key or ChatGPT subscription
has access to the model. The Codex harness requires Codex `0.177.0` or later.
If the model is missing, see [Codex model discovery](/plugins/codex-harness/model-discovery#a-model-fails-or-is-missing).
The OpenClaw harness has no Codex version requirement.

## GPT-6.2 Astra and Sol

Select `openai/gpt-6.2-astra` or `openai/gpt-6.2-sol` with an OpenAI API key or a paid
ChatGPT/Codex subscription. Your account must have access to the model.

| Property       | Value                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------- |
| Input          | Text and images                                                                                               |
| Context        | 1,050,000 tokens; up to 922,000 input                                                                         |
| Default budget | 272,000 input tokens; [use more](/providers/openai/setup#context-window-defaults-and-long-context-opt-in)     |
| Maximum output | 128,000 tokens                                                                                                |
| Reasoning      | `low`, `medium` (default), `high`, `xhigh`, or `max`; cannot be turned off                                    |
| Speed          | Standard, Fast, or Ultrafast. Ultrafast needs Pro 200 for Sol, Pro 500 for both, or eligible workspace access |

These models do not support temperature, top-p, or log-probability settings. With Chat
Completions, `max` is sent as `xhigh`.

Standard API pricing per million tokens:

| Model         | Input | Cached input | Output | 30-minute cache writes | 12-hour cache writes |
| ------------- | ----- | ------------ | ------ | ---------------------- | -------------------- |
| GPT-6.2 Astra | $8    | $0.40        | $40    | $10                    | $20                  |
| GPT-6.2 Sol   | $2    | $0.10        | $10    | $2.50                  | $5                   |

Above 272,000 input tokens, input and cache rates double and output costs 1.5 times as
much for the full request. Fast costs 2× Standard. Ultrafast costs 3× through February
28, 2027, then 6× from March 1, 2027 (Pacific time).

See the official [Astra reference](https://developers.openai.com/api/docs/models/gpt-6.2-astra),
[Sol reference](https://developers.openai.com/api/docs/models/gpt-6.2-sol), and
[migration guide](https://developers.openai.com/api/docs/guides/latest-model).

## Quick choice

| Goal                                    | Use                                                 | Notes                                                               |
| --------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------- |
| ChatGPT/Codex subscription              | `openai/gpt-6-astra`                                | Default for new subscription setups.                                |
| API-key billing                         | `openai/gpt-6-astra` plus an API-key auth profile   | Default for new API-key setups.                                     |
| GPT-6.2 Astra or Sol                    | `openai/gpt-6.2-astra` or `openai/gpt-6.2-sol`      | API key or eligible subscription.                                   |
| GPT-6.1 Sol                             | `openai/gpt-6.1-sol`                                | Reasoning cannot be turned off.                                     |
| GPT-6 Sol                               | `openai/gpt-6-sol`                                  | API and subscription access can differ.                             |
| Lower-cost GPT-6 Luna                   | `openai/gpt-6-luna`                                 | Check `models list` for availability.                               |
| Choose an exact GPT-5.6 tier            | `openai/gpt-5.6-sol`, `-terra`, or `-luna`          | Check `models list` for availability.                               |
| Account without GPT-5.6 access          | `openai/gpt-5.5`                                    | OpenClaw does not switch to it for you.                             |
| API-key billing on the OpenClaw runtime | `openai/gpt-5.6` plus `agentRuntime.id: "openclaw"` | Select an `openai` API-key profile.                                 |
| Latest ChatGPT Instant model            | `openai/chat-latest`                                | API key only; the model behind this name changes.                   |
| Image generation or editing             | `openai/gpt-image-2`                                | Works with `OPENAI_API_KEY` or Codex OAuth.                         |
| Transparent-background images           | `openai/gpt-image-1.5`                              | Set `outputFormat` to `png` or `webp` and `background=transparent`. |

<a id="retired-subscription-model-references" />

GPT-5.4 and GPT-5.4 Mini no longer work with a ChatGPT/Codex subscription; they still work with an API key. Run [`openclaw doctor --fix`](/cli/doctor/running) to move saved refs to `openai/gpt-5.6-terra` and `openai/gpt-5.6-luna`. Then restart the Gateway and turn on any automation that repeated failures disabled.

## Models your API key lists

With an API key, the picker lists the chat models your account can use on the Responses
API, including models newer than your OpenClaw version. Models OpenClaw does not know
get text input, a 128k context window, and unknown cost.

The picker hides specialized models, such as embedding, image, audio, realtime, and
cyber models, and older GPT-3.5, GPT-4, o1, o3, and o4 models. You can still select them
by ref. `openclaw models list --provider openai` lists the specialized models.

o1, o3-mini, GPT-3.5, GPT-4, GPT-4 Turbo, and GPT-4.1 nano reject OpenAI's hosted web
search. Set `tools.web.search.provider` to another provider such as `brave`, or set
`tools.web.search.enabled: false`. See
[Native OpenAI web search](/tools/web#native-openai-web-search).

<a id="daybreak-blue-and-red" />
<a id="daybreak-alias-retirement" />

## Daybreak

Daybreak gives approved accounts access to cybersecurity models and programs. Choosing a
model or program in OpenClaw does not grant access.

OpenAI [deprecated](https://developers.openai.com/api/reference/resources/responses/methods/retrieve)
the `openai/gpt-daybreak-blue-latest` and `openai/gpt-daybreak-red-latest` aliases.
OpenClaw does not replace them for you. Follow
[Daybreak alias migration](/cli/doctor/running#daybreak-alias-migration) to choose a
specific model and program.

`openai/gpt-6.2-cyber` needs an API key from a project with Daybreak Red and OpenAI's
approval for the model. A ChatGPT sign-in cannot run it. Turn on Daybreak in the chat, or
set `params.accessPrograms.cyber` to `daybreak_red` for the model.

If you have not chosen an access level and OpenAI refuses a request for cyber reasons,
OpenClaw can retry once with Blue access, if your account has it. An explicit choice,
including Standard, is never raised. See
[model failover](/concepts/model-failover#automatic-cyber-policy-escalation)
and [Codex runtime behavior](/plugins/codex-harness/runtime-behavior#automatic-daybreak-escalation).
To remove a retired `cyberFailover.model` setting, run `openclaw doctor --fix`.

### Chat Access control

The model controls in chat show a **Daybreak** toggle when your account has **Daybreak
Blue** or **Daybreak Red** for the selected model. Off means **Standard**. If a model
requires Daybreak, the toggle stays on.

- Your choice applies from the next turn. It survives `/new` and reset, and forks
  inherit it.
- If a model does not support your choice, OpenClaw lowers it and shows a **System**
  notice. It never raises it. Red-only models need an explicit Red selection.
- Sub-agents on the same agent and model keep your choice. To set one explicitly, pass
  [`cyberAccessProgram`](/tools/subagents/tool-reference#tool-parameters).

To limit access by role, set
`gateway.roles.definitions.<role>.accessPrograms.cyber`. An empty list permits Standard
only; list Blue and Red separately. Without this setting, `operator.admin` can use any
program the account has, and restricted operators get Standard only.

Access depends on the account, model, and runtime. OpenAI checks it on every request.
Custom endpoints do not inherit it. Both ChatGPT subscriptions and API keys can have
access.

### Responses access program and speed

To set a default for a model, set `params.accessPrograms.cyber` to `standard` (default),
`daybreak_blue`, or `daybreak_red`. `accessPrograms: {}` uses OpenAI's own default. A
choice made in chat wins. This works on official OpenAI and ChatGPT endpoints, not
custom ones.

Speed is a separate setting. For example:

```json5
{
  agents: {
    defaults: {
      models: {
        "openai/gpt-6.1-sol": {
          agentRuntime: { id: "openclaw" },
          params: {
            accessPrograms: { cyber: "daybreak_blue" },
            serviceTier: "ultrafast", // "priority" for Fast
          },
        },
      },
    },
  },
}
```

GPT-6.1 Sol and GPT-6 Astra use the value `daybreak_blue`, but need **Daybreak Red
approval** and project access. See the
[Daybreak guide](https://developers.openai.com/api/docs/guides/daybreak) for the right
program for each model. The model and account must also support the
[Fast](https://developers.openai.com/api/docs/guides/fast-mode) or
[Ultrafast](https://developers.openai.com/api/docs/guides/ultrafast-mode) tier you set.

## GPT-6 Astra

Select `openai/gpt-6-astra` with an API-key profile or a ChatGPT/Codex subscription that
has access to it.

```bash
openclaw models set openai/gpt-6-astra
```

Astra accepts text and images, with a 1,050,000-token context window and up to 128,000
output tokens. OpenClaw uses 272,000 input tokens by default.

Reasoning is `low`, `medium` (default), `high`, `xhigh`, or `max`. Astra cannot turn
reasoning off. Your own thinking settings win; `/think default` clears a session
setting. OpenClaw does not send temperature or `top_p`.

`/think ultra` lets the agent start sub-agents on its own. OpenClaw then uses `max`
reasoning, and native Codex uses `xhigh`.

Standard pricing per million tokens is $10 input, $1 cache reads, $12.50 cache
writes, and $50 output. Requests above 272K input tokens have higher rates.
See the [Astra model reference](https://developers.openai.com/api/docs/models/gpt-6-astra)
and [migration guide](https://developers.openai.com/api/docs/guides/latest-model?model=gpt-6-astra).

### Async tools, steering, and reasoning changes

These features need an OpenAI API-key profile, the OpenClaw runtime, and the official
`https://api.openai.com/v1` endpoint:

```json5
{
  agents: {
    defaults: {
      models: {
        "openai/gpt-6-astra": {
          agentRuntime: { id: "openclaw" },
          params: {
            transport: "auto",
          },
        },
      },
    },
  },
}
```

- **Async function calls:** Astra keeps reasoning while a tool runs.
- **Mid-turn steering:** [Steering messages](/concepts/queue#queue-modes) reach Astra
  while it reasons. This needs `transport: "auto"` or `"websocket-cached"`. With SSE,
  steering waits for the next tool or model step.
- **Reasoning changes:** You can change the [thinking level](/tools/thinking), for
  example with `/think high`, and keep the prompt cache. Compaction or a change of
  model, session, or auth profile starts a new cache.

## GPT-6.1 Sol

Select `openai/gpt-6.1-sol` with an OpenAI API-key profile or a
ChatGPT/Codex subscription that exposes it:

```bash
openclaw models set openai/gpt-6.1-sol
```

It accepts text and images, with a 1,050,000-token context window and up to 128,000
output tokens. OpenClaw uses 272,000 input tokens by default with an API key, and
500,000 with a ChatGPT/Codex subscription. Your account can have a smaller limit.
Native Codex uses its own limit.

Reasoning is `low`, `medium` (default), `high`, `xhigh`, or `max`. Unlike GPT-6 Sol, it
cannot be turned off. `/think ultra` is also available.

Standard API prices per million tokens are $2 input, $0.10 cache reads, $2.50
cache writes, and $10 output. Above 272K input tokens, input and cache rates
double and output costs 1.5 times the standard rate for the full request.
See the [GPT-6.1 Sol model reference](https://developers.openai.com/api/docs/models/gpt-6.1-sol)
for current capabilities, pricing, and regional availability.

## GPT-6 Sol and Luna

Select `openai/gpt-6-sol` or `openai/gpt-6-luna` with an OpenAI API-key
profile or a ChatGPT/Codex subscription that has the model. Check what your account has, then choose:

```bash
openclaw models list --provider openai
openclaw models set openai/gpt-6-sol
```

API and subscription access can differ.

Both models accept text and images, with a 1,050,000-token context window and up to
128,000 output tokens. OpenClaw uses 272,000 input tokens by default. Native Codex uses
your account's limit.

Reasoning is `none`, `low`, `medium` (default), `high`, `xhigh`, or `max`. `/think off`
selects `none`. `/think ultra` uses `max`; native Codex offers it only when your account
does.

Standard API pricing per million tokens:

| Model      | Input | Cache reads | Cache writes | Output |
| ---------- | ----- | ----------- | ------------ | ------ |
| GPT-6 Sol  | $2    | $0.20       | $2.50        | $10    |
| GPT-6 Luna | $0.10 | $0.01       | $0.125       | $0.50  |

See the [GPT-6 Sol model reference](https://developers.openai.com/api/docs/models/gpt-6-sol)
and [GPT-6 Luna model reference](https://developers.openai.com/api/docs/models/gpt-6-luna)
for current capabilities and pricing.

## GPT-5.6 limited preview

GPT-5.6 has three tiers: Sol is the flagship, Terra is balanced, and Luna is the fast,
lower-cost tier. All three support `xhigh` and `max` reasoning. `openai/gpt-5.6` is an
alias for Sol. See OpenAI's
[access guide](https://help.openai.com/en/articles/20001325-a-preview-of-gpt-5-6-sol-terra-and-luna)
and [GPT-5.6 Sol model page](https://developers.openai.com/api/docs/models/gpt-5.6-sol).

Check which tiers your account has:

```bash
openclaw models list --provider openai
```

If you do not have GPT-5.6, OpenClaw shows OpenAI's access error. Select GPT-5.5
yourself:

```bash
openclaw models set openai/gpt-5.5
```

To see which runtime handles a model, see
[Implicit agent runtime](/providers/openai/runtimes#implicit-agent-runtime).
