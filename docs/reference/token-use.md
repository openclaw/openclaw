---
summary: "What fills the context window, how to see token usage, and how costs are estimated"
read_when:
  - Explaining token usage, costs, or context windows
  - Debugging context growth or compaction behavior
title: "Token use and costs"
---

Models count **tokens**, not characters. Most OpenAI-style models average about 4 characters per token for English text.

## How the system prompt is built

OpenClaw builds its own system prompt on every run. It includes:

- the tool list with short descriptions
- the skills list. Only names and descriptions are included; the agent reads the instructions when it needs them.
- workspace files: `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, `BOOTSTRAP.md` when new, and `MEMORY.md` when present
- the time, runtime details, reply rules, and self-update instructions

| Key                                      | Default | Limits                                                                                                 |
| ---------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------ |
| `agents.defaults.bootstrapMaxChars`      | `20000` | Characters per workspace file.                                                                         |
| `agents.defaults.bootstrapTotalMaxChars` | `60000` | Characters for all workspace files together.                                                           |
| `skills.limits.maxSkillsPromptChars`     | `18000` | Size of the skills list. Override per agent with `agents.entries.*.skillsLimits.maxSkillsPromptChars`. |

Daily notes in `memory/*.md` are not included. The agent reads them with memory tools. The first turn after a reset or start can include recent daily notes, controlled by `agents.defaults.startupContext`.

Native Codex turns get a short pointer to `MEMORY.md` instead of its text when memory tools are available.

See [System prompt](/concepts/system-prompt) for the full breakdown.

## What counts in the context window

Everything the model receives counts toward its limit:

- the system prompt
- conversation history
- tool calls and tool results
- images, audio, and files
- compaction summaries
- text that the provider adds, which you cannot see

To see the size of each workspace file, tool, and skill, use `/context list` or `/context detail`. See [Context](/concepts/context).

### Limits on tool results and images

A single tool result is limited to 30% of the context window, and to:

| Context window      | Maximum characters |
| ------------------- | ------------------ |
| Below 100K tokens   | `16000`            |
| 100K tokens or more | `32000`            |
| 200K tokens or more | `64000`            |

`agents.defaults.contextLimits.memoryGetMaxChars` (default `12000`) limits what `memory_get` returns. Override it per agent under `agents.entries.*.contextLimits`.

`agents.defaults.imageMaxDimensionPx` (default `1200`) sets the largest side of an image. Lower values use fewer tokens. Higher values keep more detail in screenshots.

### Large context windows

OpenClaw does not turn on a large window when it changes cost or latency. For example, direct OpenAI GPT-5.5 and GPT-5.6 have a `1050000` token window, but OpenClaw uses `272000` by default. You can opt in to `922000` input tokens. OpenAI then charges a higher price for the whole request once input exceeds `272000` tokens. See [OpenAI context window defaults](/providers/openai/setup#context-window-defaults-and-long-context-opt-in).

## How to see current token usage

| Where                     | What it shows                                                                                              |
| ------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `/status`                 | Model, context usage, tokens of the last response, and cost.                                               |
| `/usage tokens`           | Adds token and cache details to every reply in this session.                                               |
| `/usage full`             | Adds model, context, and cost to every reply. Change the layout with `messages.usageTemplate`.             |
| `/usage off`              | Removes the footer. `/usage reset` (also `inherit`, `clear`, `default`) returns to the configured default. |
| `/usage cost`             | Cost summary from local session logs.                                                                      |
| Control UI                | Output tokens for the current run, across all its model calls. Input tokens are not included.              |
| `openclaw status --usage` | How much of your provider quota is left (`X% left`). Also in `openclaw channels list`.                     |

Quota is available for Claude (Anthropic), ClawRouter, Copilot (GitHub), DeepSeek, MiniMax, OpenAI, OpenRouter, Venice, xAI, Xiaomi, Xiaomi Token Plan, and z.ai. Plugins can add more. OpenClaw signs in with the provider's own method, then with matching credentials from auth profiles, env, or config.

If a response is interrupted before the provider reports usage, its tokens and cost are unknown. `/status` clears the old numbers, and cost summaries are marked incomplete.

In chat replies and `openclaw gateway usage-cost`, a fully priced cost that would round to zero shows extra decimal places. The built-in `/usage full` footer, costs in Control UI chat, totals on the Control UI Usage page, and the macOS menu bar can still round it to zero. When prices are missing, partial lower bounds round down and can show `≥ $0.0000 (partial)`.

Context usage is the size of the latest request, not the total for the run. A run with many tool calls can use far more tokens than its context size.

## Cost estimation (when shown)

If the provider reports a billed amount, OpenClaw shows that. Otherwise it estimates cost from the model's price:

```text
models.providers.<provider>.models[].cost
```

Prices are **USD per 1M tokens** for `input`, `output`, `cacheRead`, and `cacheWrite`. Without a billed amount or a price, `/usage full` leaves cost out.

OpenClaw uses the first price it finds:

1. Agent-local `models.json`.
2. `models.providers.*.models[].cost` in your config, including explicit zero prices.
3. The model catalog.

- Leave `cost` out, or set it to `{}`, to use the catalog price.
- An explicit flat price, including all zeros, turns off the catalog's tiered prices. Rates you leave out can still come from the catalog.
- A custom proxy without its own price uses the price of the vendor that publishes the same model id. The id must match exactly. Private and loopback endpoints never get a published price.
- OpenRouter `:nitro` and `:floor` use the base model's price if they have none of their own.
- Priority and flex billing can differ from the estimate.

**Tiered prices.** With `tieredPricing`, the prompt size of each request (uncached input, cache reads, and cache writes) selects one tier. That tier's rates apply to every token in the request. Ranges are `[start, end)`, and `[start]` for the last one. If a runtime reports only totals for several requests, a tiered cost cannot be calculated and is left out.

**Price updates.** The hosted model catalog delivers new prices without a restart. New prices do not change costs that were already recorded. To stop this traffic on an offline or restricted network, set `models.catalogRefresh.enabled: false`. Prices that ship with OpenClaw still work.

## Cache TTL and pruning impact

A provider's prompt cache lasts only for its TTL. Cache reads cost much less than input tokens, and cache writes can cost more. See [Anthropic's prompt caching prices](https://platform.claude.com/docs/en/build-with-claude/prompt-caching).

- **Cache-TTL pruning** trims old tool results after the cache expires, so the next request writes less to the cache. See [Session pruning](/concepts/session-pruning).
- **Cache retention** can be set per agent with `agents.entries.*.params.cacheRetention`.

For every setting, see [Prompt caching](/reference/prompt-caching).

<a id="example-keep-1h-cache-warm-with-heartbeat" />

### Example: reuse a one-hour cache

```yaml
agents:
  defaults:
    model:
      primary: "anthropic/claude-opus-4-6"
    models:
      "anthropic/claude-opus-4-6":
        params:
          cacheRetention: "long"
```

An automation that runs in the same session every 55 minutes keeps this cache in use: `openclaw automations edit <job-id> --every 55m`. An isolated job does not. Every turn costs tokens, so do this only for checks you need.

### Example: mixed traffic with per-agent cache strategy

```yaml
agents:
  defaults:
    model:
      primary: "anthropic/claude-opus-4-6"
    models:
      "anthropic/claude-opus-4-6":
        params:
          cacheRetention: "long" # default baseline for most agents
  entries:
    research:
      default: true
    alerts:
      params:
        cacheRetention: "none" # avoid cache writes for bursty notifications
```

`agents.entries.*.params` merges over the model's `params`, so other model settings stay the same.

### Anthropic 1M context

OpenClaw uses the 1M context window for Claude 4.x models that support it, such as Opus 4.8, Opus 4.7, Opus 4.6, and Sonnet 4.6. You do not need `params.context1m: true`. That setting does not give older Claude models a 1M window.

Your credential must be eligible for long-context usage. If it is not, Anthropic returns a rate limit error.

## Tips for reducing token pressure

- Use `/compact` to summarize long sessions.
- Trim large tool outputs in your workflows.
- Lower `agents.defaults.imageMaxDimensionPx` for screenshot-heavy sessions.
- Keep skill descriptions short, because the list is in every prompt. See [Skills](/tools/skills) for the size formula.
- Prefer smaller models for verbose, exploratory work.

## Related

- [API usage and costs](/reference/api-usage-costs)
- [Prompt caching](/reference/prompt-caching)
- [Usage tracking](/concepts/usage-tracking)
