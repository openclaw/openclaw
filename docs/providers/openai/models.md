---
summary: "Pick an OpenAI model ref, including GPT-6.1 Sol, GPT-6 Astra, Sol, Luna, and the GPT-5.6 tiers"
read_when:
  - You are choosing which OpenAI model ref to run
  - You want to select GPT-6.1 Sol, GPT-6 Sol, or Luna
  - You want Astra async tools, mid-turn steering, or cached reasoning changes
  - Your account does not expose a GPT-5.6 tier
title: "OpenAI models"
sidebarTitle: "Models"
---

## GPT-6.2 Astra and Sol

Select `openai/gpt-6.2-astra` or `openai/gpt-6.2-sol` explicitly with an OpenAI
Platform API key or a paid ChatGPT/Codex subscription. The account catalog
decides availability.

Both accept text and images, with a 1,050,000-token physical context window,
922,000 maximum input tokens, and 128,000 maximum output tokens. OpenClaw keeps
the conservative 272,000-token default budget; opt into longer context as
described in [setup](/providers/openai/setup#context-window-defaults-and-long-context-opt-in).
Account-reported subscription budgets remain authoritative.

Reasoning cannot be disabled. Use `low`, `medium` (default), `high`, `xhigh`, or
`max`; `minimal` maps to `low`. Tool-bearing turns use the Responses API. Do not
send temperature, top-p, or log-probability controls.
Standard, Fast, and Ultrafast use the existing speed controls; account and
workspace policy can restrict a tier. Ultrafast requires Pro 200 for Sol,
Pro 500 for both models, or eligible workspace access.

Standard API pricing per million tokens is $8 input / $0.40 cached input /
$40 output for Astra, and $2 / $0.10 / $10 for Sol. Thirty-minute cache writes
cost $10 and $2.50 respectively; 12-hour writes cost $20 and $5. Above 272,000
input tokens, input/cache rates double and output rates multiply by 1.5 for
the full request. Fast costs 2× Standard. Ultrafast costs 3× through February
28, 2027, then 6× beginning March 1, 2027 (Pacific time). Subscription usage
and API billing remain separate.

See the official [Astra reference](https://developers.openai.com/api/docs/models/gpt-6.2-astra),
[Sol reference](https://developers.openai.com/api/docs/models/gpt-6.2-sol), and
[migration guide](https://developers.openai.com/api/docs/guides/latest-model).

## Quick choice

| Goal                                              | Use                                                                | Notes                                                               |
| ------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------- |
| ChatGPT/Codex subscription, native Codex runtime  | `openai/gpt-6-astra`                                               | Fresh subscription setup; sign in with Codex auth.                  |
| Direct API-key billing for agent turns            | `openai/gpt-6-astra` plus an ordered API-key auth profile          | Fresh API-key setup uses Astra.                                     |
| GPT-6.2 Astra or Sol                              | `openai/gpt-6.2-astra` or `openai/gpt-6.2-sol`                     | Select explicitly with API-key or eligible subscription auth.       |
| GPT-6.1 Sol                                       | `openai/gpt-6.1-sol`                                               | Select explicitly; reasoning cannot be disabled.                    |
| GPT-6 Sol                                         | `openai/gpt-6-sol`                                                 | Select explicitly; account access can differ between auth routes.   |
| Lower-cost GPT-6 Luna                             | `openai/gpt-6-luna`                                                | Select explicitly; check the account catalog for availability.      |
| Choose an exact GPT-5.6 tier                      | `openai/gpt-5.6-sol`, `-terra`, or `-luna`                         | Check `models list` for the tiers available to this account.        |
| Account without GPT-5.6 access                    | `openai/gpt-5.5`                                                   | Explicit recovery choice; OpenClaw does not silently downgrade.     |
| Direct API-key billing, explicit OpenClaw runtime | `openai/gpt-5.6` plus provider/model `agentRuntime.id: "openclaw"` | Select a normal `openai` API-key profile.                           |
| Latest ChatGPT Instant model alias                | `openai/chat-latest`                                               | Direct API-key only; moving alias, not the stable default.          |
| Image generation or editing                       | `openai/gpt-image-2`                                               | Works with `OPENAI_API_KEY` or Codex OAuth.                         |
| Transparent-background images                     | `openai/gpt-image-1.5`                                             | Set `outputFormat` to `png` or `webp` and `background=transparent`. |

Utility completions on the Codex runtime use the same account as the model
picker, so a model listed by your ChatGPT account needs no API key. An explicit
auth profile or utility-model override still applies.

### Retired subscription model references

GPT-5.4 and GPT-5.4 Mini are retired from the ChatGPT-account Codex route. Run
`openclaw doctor --fix` to replace persisted subscription references (defaults,
per-agent selections, automation overrides, and unlocked session overrides) with
`openai/gpt-5.6-terra` and `openai/gpt-5.6-luna`. The Platform API-key route is
unaffected. Doctor keeps a reference and warns when the successor is outside the
agent's model policy, or is retired or definitively unsupported on the account
route; unknown availability and temporary cooldowns do not block migration.
Review the output, restart the Gateway, and re-enable any automation disabled
after repeated failures.

## Models your API key lists

With an OpenAI API key, the picker offers every chat model your account's
`/v1/models` lists that runs on the Responses API, including models newer than
your OpenClaw release. Uncatalogued models get text input, a 128k context
window, and unknown cost. Embedding, image, video, audio, realtime, speech,
transcription, moderation, legacy completions, live, cyber, experiment, and
alpha IDs are hidden from the default picker, but
`openclaw models list --provider openai` and `--all` list them, and they still
run when referenced (for example `gpt-5.6-cyber`). Models past their shutdown date and search models
(Chat Completions only) are not listed.

GPT-3.5, GPT-4 (including GPT-4o and GPT-4.1), o1, o3, and o4 models are hidden
but can be selected by reference; OpenClaw runs them on its function-tool
runtime automatically. o1, o3-mini, GPT-3.5, GPT-4, GPT-4 Turbo, and GPT-4.1
nano reject OpenAI's hosted web search, so set `tools.web.search.provider` to a
managed provider such as `brave`, or `tools.web.search.enabled: false` (see
[Native OpenAI web search](/tools/web#native-openai-web-search)).

<a id="daybreak-blue-and-red" />

## Daybreak alias retirement

OpenAI [deprecated the Blue and Red aliases](https://developers.openai.com/api/reference/resources/responses/methods/retrieve).
The December 14, 2026 retirement date applied to organizations with an approved
exception. Check your project's current model access before replacing
`openai/gpt-daybreak-blue-latest` or `openai/gpt-daybreak-red-latest`.
OpenClaw preserves explicit references and never picks a successor from an alias.

1. Check your Daybreak settings and the specific model IDs your approved access
   covers. Listing a model is not proof of Daybreak entitlement.
2. Run `openclaw doctor --lint --only openai/daybreak-alias-retirement` to find
   configured aliases, session overrides, and scheduled jobs (read-only). To
   migrate, supply an explicit model and Access choice with
   [Doctor's model replacement option](/cli/doctor/running#daybreak-alias-migration);
   plain `doctor --fix` does not guess a successor. Rerun the lint check after.
3. For Responses API use, follow the
   [Daybreak guide](https://developers.openai.com/api/docs/guides/daybreak).
4. Select an access program in the chat Access control, or use Codex's own
   Daybreak controls with an approved model. Selecting a program does not grant
   access.

With no saved session Access choice, a replay-safe cyber refusal retries once on
the same model and account with authorized Blue Access. An explicit choice,
including Standard, is not escalated. Run `openclaw doctor --fix` to remove the
retired `cyberFailover.model` field from
`agents.defaults.embeddedAgent.cyberFailover` (OpenClaw runtime) or
`plugins.entries.codex.config.appServer.cyberFailover` (native Codex); `mode`
and `cooloffMs` are kept. See
[model failover](/concepts/model-failover#automatic-cyber-policy-escalation)
and [Codex runtime behavior](/plugins/codex-harness/runtime-behavior#automatic-daybreak-escalation).

### Chat Access control

The chat and new-session model controls show a **Daybreak** toggle when the
selected model and runtime advertise **Daybreak Blue** or **Daybreak Red** for
the account. Off selects **Standard**. A model that requires Daybreak keeps the
toggle on. Saved choices are scoped to the user and agent.

An unset session choice follows the configured model/agent Access default, or
Standard. Incompatible choices only downgrade (`daybreak_red` to
`daybreak_blue` or `standard`, `daybreak_blue` to `standard`), never escalate;
Red-only models require an explicit Daybreak Red selection. An empty
`accessPrograms: {}` keeps provider/native defaults. Automatic changes show a
one-time **System** notice, for example: “Access level `blue` not available on
this model, falling back to `standard`.”

The session choice survives `/new` and reset, is inherited by forks, and applies
from the next turn. A `sessions_spawn` child on the same agent and model keeps
it; pass [`cyberAccessProgram`](/tools/subagents/tool-reference#tool-parameters)
to choose explicitly. Non-OpenAI and CLI turns use Standard without clearing the
saved choice.

Operators with `operator.admin` can use eligible programs when their role omits
`accessPrograms`. `gateway.roles.definitions.<role>.accessPrograms.cyber` is a
ceiling for every operator: `[]` permits Standard only, and Blue and Red are
listed independently. Restricted operators without it get Standard only. The
role's model policy, account access, and provider entitlement still apply.

Entitlement comes only from authenticated `available_access_programs.cyber`
metadata (native Codex: `availableAccessPrograms.cyber`) for the selected
account, model, route, and runtime. Model listings and subscription type are not
entitlement, custom endpoints do not inherit grants, and the provider enforces
entitlement on every request. Both ChatGPT subscription and Platform API-key
authentication support explicit programs; the managed Codex runtime enables
API-key access programs unless the native feature is explicitly disabled.

### Responses access program and speed

For the OpenClaw runtime on an official OpenAI Platform or ChatGPT subscription
Responses endpoint, set the selected
model's `params.accessPrograms.cyber` to `standard`, `daybreak_blue`, or
`daybreak_red`. Omitting it defaults to Standard; `accessPrograms: {}` keeps
OpenAI's model/account/project defaults. Neither accepts `null`. Native Codex
also accepts this setting on ChatGPT authentication, and a session override
wins. It never grants access.

Daybreak and speed are separate request settings. For example, an approved
account using the publicly documented GPT-6.1 Sol route can request:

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

GPT-6.1 Sol and GPT-6 Astra require **Daybreak Red approval** and project
access even though their request value is `daybreak_blue`; `daybreak_red` is not
the correct value for those models. Match the program to the selected model in
the [Daybreak guide](https://developers.openai.com/api/docs/guides/daybreak).
The model and account must independently support the requested
[Fast](https://developers.openai.com/api/docs/guides/fast-mode) or
[Ultrafast](https://developers.openai.com/api/docs/guides/ultrafast-mode) tier.
OpenClaw keeps the deprecated aliases' Responses metadata only to interpret
saved selections: Blue specifies reasoning and Standard/Fast; Red also allows
reasoning off and specifies Standard. Neither lists Ultrafast, unknown cost
estimates do not mean requests are free, and these rows say nothing about
current availability. Their speed limits are not applied to specific model IDs.

## GPT-6 Astra

Select `openai/gpt-6-astra` with an OpenAI API-key profile or a ChatGPT/Codex
subscription that has access to Astra. The account catalog decides access; the
offline fallback list omits Astra.

```bash
openclaw models set openai/gpt-6-astra
```

Astra uses the Responses API for agent tool calls. It supports text and image
input, a 1,050,000-token context window, and up to 128,000 output tokens.
OpenClaw retains its ordinary 272,000-token active input budget by default.
The supported reasoning efforts are `low`, `medium`, `high`, `xhigh`, and `max`.
The default is `medium` on both runtimes when the account supports it. Explicit
agent, model, global, and session settings take precedence, and switching models
does not clear an override; use `/think default` to clear one. `minimal` maps to
`low`; Astra cannot disable reasoning, so `off` never sends `none`. Temperature
and `top_p` are not sent. Azure Responses deployments use their configured
capabilities.

`/think ultra` is also available on the OpenClaw and Codex runtimes. Ultra enables
proactive sub-agent orchestration; it is not a raw Responses API effort. OpenClaw
uses `max`, while native Codex selects Astra's model-defined effort (`xhigh`).

Standard pricing per million tokens is $10 input, $1 cache reads, $12.50 cache
writes, and $50 output. Requests above 272K input tokens have higher rates.
See the [Astra model reference](https://developers.openai.com/api/docs/models/gpt-6-astra)
and [migration guide](https://developers.openai.com/api/docs/guides/latest-model?model=gpt-6-astra).

### Async tools, steering, and reasoning changes

Use an OpenAI Platform API-key profile and the built-in OpenClaw runtime for
these Astra capabilities. They require the official `https://api.openai.com/v1`
Responses endpoint. Configure the existing model settings:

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

- **Async function calls:** Astra keeps reasoning while OpenClaw runs a direct
  function tool, and receives the result in the next request. Code-mode tools
  keep their existing execution flow, and `sessions_yield` stays synchronous.
- **Mid-turn steering:** [Steering messages](/concepts/queue#queue-modes) reach
  Astra while it reasons over the session's cached WebSocket (`auto` or
  `websocket-cached`). With SSE, steering waits for the next runtime boundary.
- **Reasoning changes without rebuilding the cached prefix:** Change the
  [thinking level](/tools/thinking), for example `/think high`, before the next
  user turn. OpenClaw keeps the original request effort and adds a
  `configuration_update`, over SSE or cached WebSockets. This excludes automatic
  truncation, pro mode, and API multi-agent mode. Rewritten or compacted
  history, or a changed model, route, session, or auth profile, starts a fresh
  request with the selected effort. If accepted steering waits for a tool result
  or approval and its history contains effort controls, finish it on a
  compatible Astra model before switching.

The native [Codex harness](/plugins/codex-harness) also applies cache-preserving
effort updates on managed threads for models its catalog marks eligible, but not
the async-tool or steering behavior.

## GPT-6.1 Sol

Select `openai/gpt-6.1-sol` with an OpenAI API-key profile or a
ChatGPT/Codex subscription that exposes it:

```bash
openclaw models set openai/gpt-6.1-sol
```

It uses the Responses API for tool calls, accepts text and images, and supports
a 1,050,000-token context window with up to 128,000 output tokens. Direct
OpenAI API-key traffic keeps its 272,000-token active input budget by default.
The OpenClaw harness defaults to a 500,000-token active window with ChatGPT/Codex
subscription auth; native Codex owns its context window. Account catalogs can
report smaller windows, which take precedence.

Reasoning defaults to `medium` and supports `low`, `medium`, `high`, `xhigh`,
and `max`. Unlike GPT-6 Sol, GPT-6.1 Sol cannot disable reasoning: `off` does
not send `none`, and `minimal` maps to `low`. OpenClaw offers `/think ultra`
through its existing orchestration mode; native Codex uses the account's
advertised efforts.

Standard API prices per million tokens are $2 input, $0.10 cache reads, $2.50
cache writes, and $10 output. Above 272K input tokens, input and cache rates
double and output costs 1.5 times the standard rate for the full request.
See the [GPT-6.1 Sol model reference](https://developers.openai.com/api/docs/models/gpt-6.1-sol)
for current capabilities, pricing, and regional availability.

## GPT-6 Sol and Luna

Select `openai/gpt-6-sol` or `openai/gpt-6-luna` with an OpenAI API-key
profile or a ChatGPT/Codex subscription that exposes the model. Check the
selected account's catalog, then choose the model:

```bash
openclaw models list --provider openai
openclaw models set openai/gpt-6-sol
```

Use `openclaw models set openai/gpt-6-luna` to select Luna. API organization
and Codex workspace access can differ; the account catalog decides, and the
offline fallback list omits both models. Fresh OpenAI setup uses Astra.

Both models use the Responses API for agent tool calls and support text and
image input, a 1,050,000-token context window, and up to 128,000 output tokens.
OpenClaw defaults to a 272,000-token active input budget. Native Codex follows
the selected account's advertised context limits.

The API reasoning efforts are `none`, `low`, `medium`, `high`, `xhigh`, and
`max`. OpenClaw defaults to `medium` when available; existing explicit thinking
settings still take precedence. `/think off` selects `none`, and `/think default`
clears a session override. Native Codex uses the effort levels reported by the
selected account. OpenClaw's `/think ultra` mode uses `max`; native Codex offers
Ultra only when the account advertises it.

Standard API pricing per million tokens:

| Model      | Input | Cache reads | Cache writes | Output |
| ---------- | ----- | ----------- | ------------ | ------ |
| GPT-6 Sol  | $2    | $0.20       | $2.50        | $10    |
| GPT-6 Luna | $0.10 | $0.01       | $0.125       | $0.50  |

See the [GPT-6 Sol model reference](https://developers.openai.com/api/docs/models/gpt-6-sol)
and [GPT-6 Luna model reference](https://developers.openai.com/api/docs/models/gpt-6-luna)
for current capabilities and pricing.

## GPT-5.6 limited preview

OpenClaw recognizes the exact `openai/gpt-5.6-sol`,
`openai/gpt-5.6-terra`, and `openai/gpt-5.6-luna` model ids. All three expose
`xhigh` and `max` reasoning in the current catalog. OpenAI describes Sol as
the flagship tier, Terra as the balanced tier, and Luna as the fast,
lower-cost tier. See the
[GPT-5.6 launch announcement](https://openai.com/index/previewing-gpt-5-6-sol/)
and [access guide](https://help.openai.com/en/articles/20001325-a-preview-of-gpt-5-6-sol-terra-and-luna).

OpenAI's [GPT-5.6 Sol model page](https://developers.openai.com/api/docs/models/gpt-5.6-sol)
documents the bare `openai/gpt-5.6` id as an alias for Sol;
`openclaw doctor --fix` rewrites persisted bare refs to the full Sol id. Check
which tiers the current account has with:

```bash
openclaw models list --provider openai
```

API organization and Codex workspace access can differ. If GPT-5.6 is not
available, select GPT-5.5 explicitly:

```bash
openclaw models set openai/gpt-5.5
```

OpenClaw surfaces the upstream access error and does not silently replace a
GPT-5.6 selection with GPT-5.5.

<Note>
Official HTTPS routes may select the bundled Codex app-server runtime when
runtime policy is unset or `auto`; Completions routes, custom endpoints, and
transport overrides stay on OpenClaw, and plaintext HTTP official endpoints are
rejected. See [Implicit agent runtime](/providers/openai/runtimes#implicit-agent-runtime).
Run `openclaw doctor --fix` to repair legacy Codex, `codex-cli/*`, or stale
runtime session pins.
</Note>
