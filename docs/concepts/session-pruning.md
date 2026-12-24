---
summary: "Trimming old tool results to keep context lean and caching efficient"
title: "Session pruning"
read_when:
  - You want to reduce context growth from tool outputs
  - You want to understand Anthropic prompt cache optimization
---

Session pruning trims **old tool results** (exec output, file reads, search results)
from what the model sees. It leaves normal conversation text alone, and your full
history stays in the transcript.

Tool output fills the context window, raises cost, and forces
[compaction](/concepts/compaction) sooner. Pruning can reduce future input costs, but changing a cached
prefix can cost more than reading it again.

## Enable or disable

Pruning is off by default, except with an Anthropic auth profile (see
[Smart defaults](#smart-defaults)). To enable it:

```json5
{
  agents: {
    defaults: {
      contextPruning: { mode: "cache-ttl", ttl: "5m" },
    },
  },
}
```

| Key under `agents.defaults.contextPruning` | Default                             | Meaning                                                          |
| ------------------------------------------ | ----------------------------------- | ---------------------------------------------------------------- |
| `mode`                                     | `"off"`                             | `"cache-ttl"` enables pruning.                                   |
| `ttl`                                      | `5m`                                | How long to wait after the last model request. Client-side only. |
| `tools.allow`, `tools.deny`                | All tools                           | Which tools' results can be pruned.                              |
| `hardClear.enabled`                        | `true`                              | Allow whole results to be replaced. Client-side only.            |
| `hardClear.placeholder`                    | `[Old tool result content cleared]` | Replacement text. Client-side only.                              |

With `mode: "off"`, results that were already trimmed stay trimmed for that session
until compaction or a reset.

For a custom OpenAI-compatible provider, also set the model's
`compat.supportsPromptCacheKey` to `true`. This works with the `openai-responses`,
`openai-completions`, and `openai-chatgpt-responses` APIs.

## How it works

### Direct Anthropic API-key requests

For direct `anthropic` API-key requests to the default endpoint or
`api.anthropic.com`, **cached requests keep tool results by default**. Clearing
an early result can force a new cache write for everything after it. Keeping
results can fill the context window sooner and trigger compaction earlier.

To opt in to [server-side clearing](https://platform.claude.com/docs/en/build-with-claude/context-editing),
set `enabled: true`. The three thresholds are optional. Setting thresholds alone
does not enable clearing on cached requests.

```json5
{
  agents: {
    defaults: {
      contextPruning: {
        mode: "cache-ttl",
        anthropicToolClearing: {
          enabled: true,
          triggerInputTokens: 150000,
          keepToolUses: 8,
          clearAtLeastInputTokens: 40000,
        },
      },
    },
  },
}
```

With `cacheRetention: "none"`, `cache-ttl` still enables clearing unless you set
`anthropicToolClearing.enabled: false`. The client-side `ttl` and `hardClear`
settings do not control server edits. When enabled, the defaults are:

| Parameter           | Value                                                        |
| ------------------- | ------------------------------------------------------------ |
| `trigger`           | Input tokens: `max(50000, floor(contextWindow * 0.3))`       |
| `keep`              | The 3 most recent tool uses and their results                |
| `clear_at_least`    | Input tokens: `max(12500, floor(contextWindow * 0.05))`      |
| `exclude_tools`     | Tools excluded by `tools.deny` or missing from `tools.allow` |
| `clear_tool_inputs` | `false`, so tool-call arguments stay                         |

The request uses the `clear_tool_uses_20250919` edit and the
`context-management-2025-06-27` beta header. If you set `context_management`
yourself, OpenClaw does not change it. The prompt-cache observer logs
`server-tool-result-clearing` when Anthropic reports more cleared tool uses.
It shows newly cleared results and input tokens, total cache writes, and the
estimated USD cost of **all writes on that call**, including new content.
This is not a measure of wasted spend.

`estimatedResavedTokens` subtracts cache reads and newly cleared tokens from the
previous reusable prefix, bounded between zero and the current write count.
`estimatedResavedCostUsd` uses the call’s average write price for that subset.
Do not add it to the total. Without a comparable baseline or
pricing, the corresponding estimate is `unknown`.

### Client-side pruning

Amazon Bedrock, Google, Microsoft Foundry, OAuth, proxies, Vertex, and other
eligible routes prune inside OpenClaw:

1. OpenClaw waits until `ttl` has passed since the last successful model request.
2. If the context is below roughly 30% of the model's window, nothing is pruned.
3. Tool results over 4,000 characters keep their first and last 1,500 characters.
4. If the context is still at roughly 50% or more, and at least 50,000 characters of tool output can be pruned, whole results are replaced with the placeholder.

The last three assistant turns are never pruned. Neither is anything before your
first message, which protects files such as `SOUL.md` and `USER.md`. The thresholds
are built in.

Trimmed results stay trimmed after a Gateway restart. `/new` and a session reset
start clean.

<a id="legacy-image-cleanup" />

## Image history

Images stay in the conversation until compaction or a history limit removes the turn
they belong to. The transcript keeps the originals.

## Smart defaults

With an Anthropic auth profile, including the Claude CLI, the Anthropic plugin fills
in the values you have not set:

| Auth mode                                | `contextPruning.mode` | `contextPruning.ttl` | Initial proactive-check cadence |
| ---------------------------------------- | --------------------- | -------------------- | ------------------------------- |
| OAuth/token (including Claude CLI reuse) | `cache-ttl`           | `1h`                 | `1h`                            |
| API key                                  | `cache-ttl`           | `1h`                 | `30m`                           |

The cadence is set once, when setup creates the proactive-check job. To change it
later, run `openclaw automations edit <job-id> --every <duration>`.

## Pruning vs compaction

|           | Pruning            | Compaction              |
| --------- | ------------------ | ----------------------- |
| **What**  | Trims tool results | Summarizes conversation |
| **Scope** | Tool results only  | Entire conversation     |

<a id="further-reading" />

## Related

- [Compaction](/concepts/compaction)
- [`agents.defaults.contextPruning`](/gateway/config-agents/heartbeat-compaction-and-streaming#agents.defaults.contextpruning): config reference
- [Session management](/concepts/session)
- [Session tools](/concepts/session-tool)
- [Context engine](/concepts/context-engine)
- [Transcript hygiene](/reference/transcript-hygiene)
