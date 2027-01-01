---
summary: "Prompt caching knobs, merge order, provider behavior, and tuning patterns"
title: "Prompt caching"
read_when:
  - You want to reduce prompt token costs with cache retention
  - You need per-agent cache behavior in multi-agent setups
  - You are tuning automation cadence and cache-ttl pruning together
---

Prompt caching lets a model provider reuse an unchanged prompt prefix (system instructions, tool definitions, earlier history) across turns instead of processing it again. It cuts token cost and latency on long sessions.

OpenClaw reports cached tokens as `cacheRead` and `cacheWrite` when the provider reports them. When a provider does not, its hit rate is unknown, not zero.

## Keep model settings stable

Changing the model always starts a new cache. Changing the thinking level can too, including on Anthropic. Some native OpenAI models keep the cache across thinking changes (see [OpenAI](/providers/openai)).

Choose the model and thinking level when you create a session and keep them. Start a new session for a planned change.

## Stable tools between turns

OpenClaw fixes the tool list and definitions at the first request of a session, so later turns can reuse the cache. A tool that the current turn does not allow stays listed, and the call is refused with a message. Listing a tool never grants access to it.

- Limits such as `toolsAllow`, group `tools`, and `toolsBySender` refuse calls instead of removing tools.
- MCP servers and tools that appear later reach the model as an added prompt update.
- Pairing or removing a compatible Android device can add or remove the Android UI control tool on normal turns without resetting the session. Cached side requests keep their original tool list and still check device availability at invocation.
- An invited participant sees the owner's tool list. Calls outside the participant's limits are refused. Code Mode is the exception: under its default `node` executor, participants see a different list, so switching between people loses the cache.
- An isolated cron run, and a [phone notification](/platforms/android#notification-forwarding) under Tool Search or Code Mode, starts its own list with only the allowed tools. `/btw` and Side chat reuse the session's list.

Changed tool definitions apply after compaction, `/new`, `/reset`, a model change, or a tool policy change.

<a id="keep-replayed-tool-results-stable" /><a id="session-prefix-stability" />

### What rebuilds the cached prompt

OpenClaw keeps the system prompt and tools of a session unchanged, and adds later changes to the end. The prompt is rebuilt only when:

- You start a session with `/new` or `/reset`.
- The session is compacted.
- You switch the model, provider, API, base URL, runtime, tool mode, or personal profile.
- The session moves from the default workspace into a project.

Edits to skills, workspace files, or permissions reach the model as an added update. To give the model a fully new prompt, use `/compact` or `/new`.

New sessions on the same agent, OpenAI route, and credential can reuse the system prompt and tools that an earlier session cached.

## Warm compaction requests

Automatic compaction sends its summary request as the session's next normal request, so it reads the cached history. On routes without caching it costs ordinary input. Manual `/compact` and overflow recovery use a background summary when there is one that fits the current settings. Without one, `/compact` can read the cached history while the cache is warm, if the last prompt was at least 50,000 tokens and the route supports [keep-warm](#idle-keep-warm). In all other cases, and for `/compact` with focus text, OpenClaw sends the history in a separate request. See [Compaction](/concepts/compaction#when-compaction-runs).

## Idle keep-warm

When an interactive session with a large cached prompt goes idle, the Gateway sends a small request shortly before the provider's cache expires. This keeps the cache alive for your next message. It adds nothing to the transcript.

Keep-warm runs only when:

- The last prompt was at least 50,000 tokens and the session is not near its compaction limit.
- The route has a known cache lifetime from 5 minutes to one hour. This covers native OpenAI Responses with GPT-5.6 and later, Anthropic cache writes, and Kimi on Moonshot's API. Gemini, ChatGPT sign-in, Vertex, Bedrock Converse, and local models are not supported.
- The session uses the built-in OpenClaw runtime, not Codex.
- `cacheRetention` is not `"none"`, and fast mode is not `auto`.
- A person used the session recently. Automations, subagents, and ACP sessions do not get keep-warm, except those eligible for an [idle summary](#idle-summary).

It stops when you send a message, after a cache miss or error, after 12 hours, or when its cost would reach half the cost of writing the cache again. The Gateway logs `Prompt cache keep-warm skipped` with the reason when a large session does not qualify.

The Control UI shows the time to cache expiry in the context ring's Usage table and in `/usage`.

To turn it off, set `agents.defaults.promptCacheKeepWarm: false`.

### Idle summary

Idle summaries are on by default. Turn them off in the Control UI under **Settings → Agents → Advanced settings → Defaults → Compaction → Idle compaction**, or in config:

```json5
{
  agents: {
    defaults: {
      compaction: { idle: false },
    },
  },
}
```

When a session with a last prompt of at least 150,000 tokens stays idle, OpenClaw writes a summary while the cache is still warm. It also runs the session's [memory flush](/concepts/compaction#memory-flush). In direct chats with a memory plugin that has its own provider, such as Knowledge, the flush waits until you return: it runs after the reply and reads the summary and recent messages.

At your next message:

- **The cache has expired:** OpenClaw compacts the session with that summary and logs `Idle compaction applied`. The Control UI marks that turn `Idle compacted` with the size before and after.
- **The cache is still warm:** OpenClaw keeps the summary and uses the full history. The summary is used later if the session reaches its compaction limit.

If no summary is ready after the cache expired, the [utility model](/gateway/config-agents/models#utility-model) writes one before the reply, so the first reply takes longer. This needs a utility model, or one of its fallbacks, on the session's own provider and account, other than the session's model and with room for the history. The history never goes to another provider for this.

If that is not possible or fails, a session of that size returns with a shorter [context handoff view](/concepts/model-failover#history-after-a-switch) instead of its full history, with the same `Idle compacted` mark. A history that is already short enough, or that shortening would barely reduce, is still sent whole. How the last reply ended does not matter: a stopped, failed, or silent reply, or a session waiting on subagents, gets the same view. The full transcript is kept, and the model can still look up earlier messages.

Automations and subagents get this view too when they can use `sessions_history`. Subagents without it, and subagents started with a copy of their parent's history, send their full history. Claude CLI, Codex, and ACP agents manage the history of a session they resume themselves.

### Summary before the limit

When a turn leaves a session within 60,000 tokens of its [compaction limit](/concepts/compaction#when-compaction-runs) (15% of the window if that is smaller), OpenClaw writes the summary in the background. This includes turns that wait for helpers and turns without a visible reply. A long turn starts it between two tool calls once it gets that close. If you stop that turn, OpenClaw stops the summary too, but the provider can still charge for it.

A session can also need compaction because its stored history is large, for example from saved reasoning or images, while it still has room for tokens. OpenClaw compacts at 80% of 16 MiB or 10,000 entries, and starts the background summary once a request finds the history at 70%. If the recent messages alone take up more than half of that limit, OpenClaw compacts in front of the request instead.

The same routes and minimum prompt size as keep-warm apply, and the same settings turn it off.

- **Below the limit:** requests keep sending the full history, so the cache stays useful.
- **At the limit:** OpenClaw compacts with that summary and keeps the messages sent after it. If the summary is still being written, the request waits for it. If it failed, OpenClaw compacts as usual.
- **Keep-warm requests** for that session pause while the summary is written.
- **After the cache expires:** the session uses the summary when you return, unless it had another reply since. Then the summary waits for the limit.

### When background summaries are off

Background summaries are off when `agents.defaults.promptCacheKeepWarm` or `agents.defaults.compaction.enabled` is `false`, or when you select a [context engine](/concepts/context-engine).

<a id="worker-turns" />

## Primary knobs

### `cacheRetention`

| Value     | Meaning                                                |
| --------- | ------------------------------------------------------ |
| `"none"`  | Send no cache markers, keys, or lifetime fields.       |
| `"short"` | The provider's default cache window (often 5 minutes). |
| `"long"`  | A longer window where the provider supports one.       |

Set it as a global default, per model, or per agent. Invalid values are ignored with a warning.

```yaml
agents:
  defaults:
    params:
      cacheRetention: "long" # none | short | long
    models:
      "anthropic/claude-opus-4-6":
        params:
          cacheRetention: "short" # overrides the global default for this model
  entries:
    alerts:
      params:
        cacheRetention: "none" # overrides both defaults for this agent
```

Merge order (later wins):

1. `agents.defaults.params` - global default for all models
2. `agents.defaults.models["provider/model"].params` - per-model override
3. `agents.entries.*.models["provider/model"].params` - agent-specific per-model override
4. `agents.entries.*.params` - agent-wide override, matched by agent id

### `contextPruning.mode: "cache-ttl"`

Removes old tool results from context after the cache expires, so the next request does not cache them again.

```yaml
agents:
  defaults:
    contextPruning:
      mode: "cache-ttl"
      ttl: "1h"
```

See [Session pruning](/concepts/session-pruning).

<a id="heartbeat-keep-warm" />

### Scheduled cache reuse

An automation that runs in the same persistent session can keep its cache warm between checks. Isolated jobs start a new session each time. For one-hour retention:

```bash
openclaw automations edit <job-id> --every 55m
```

Each run costs tokens. See [Automations](/automation/cron-jobs).

## Provider behavior

### Anthropic (direct API and Vertex AI)

- When `cacheRetention` is unset, OpenClaw uses `"short"` for `anthropic` and `anthropic-vertex`. For Claude on `amazon-bedrock` and custom `anthropic-messages` endpoints, set it yourself.
- `"short"` uses the 5-minute cache. `"long"` requests the 1-hour cache.
- `OPENCLAW_CACHE_RETENTION=long` selects 1 hour on `api.anthropic.com` and Vertex AI when you set no `cacheRetention`.

Keep `short` when requests are less than five minutes apart. Choose `long` for longer gaps: writes cost 2× input instead of 1.25×, and reads normally cost 0.1×. Each model has a minimum cacheable token count. See [Anthropic prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching).

### DeepInfra

`anthropic/*` models support caching. `"short"` and `"long"` both use the provider's default lifetime; `"none"` turns off OpenClaw's cache markers.

### Model Studio / DashScope (Qwen)

Caching works by default on Model Studio and DashScope endpoints, with `"short"` retention. `"long"` does not extend the lifetime. For a custom proxy, set `compat.cacheControlFormat: "anthropic"` only if the proxy supports these markers. Leave `compat.supportsPromptCacheKey` unset.

`cacheRetention: "none"` turns off OpenClaw's markers, but not Alibaba's automatic caching. See [Model Studio context caching](https://www.alibabacloud.com/help/en/model-studio/context-cache).

### OpenAI (direct API)

Caching is automatic on supported models. OpenClaw sends a `prompt_cache_key` on direct requests and on GPT Responses routes discovered at the default [ClawRouter](/providers/clawrouter) endpoint. ClawRouter sends the lifetime only when the catalog lists the OpenAI Platform API as the only eligible product. Subscription, mixed, and unannotated routes send only the key. Selecting a lifetime does not enable idle refreshes on ClawRouter.

| `cacheRetention` | Effect                                                                                                   |
| ---------------- | -------------------------------------------------------------------------------------------------------- |
| `"short"`        | Sends the key without a lifetime                                                                         |
| `"long"`         | Requests 30 minutes on GPT-5.6 and later, and 24 hours on earlier models that support extended retention |
| `"none"`         | Sends no key or lifetime. It does not turn off OpenAI's automatic caching                                |

| Compatibility key                   | Use                                                                                                                                                                                               |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compat.supportsPromptCacheKey`     | Set `true` to send the key to an OpenAI-compatible proxy (oMLX, llama.cpp, custom endpoints). Remove it if requests fail with HTTP 400 or 422. Set `false` on an Azure deployment that rejects it |
| `compat.supportsLongCacheRetention` | Default `true`, except for Together AI and Cloudflare. Set `false` if the endpoint rejects lifetime fields                                                                                        |

- `/status` shows `cache key: not sent` when the last request had no key.
- ChatGPT sign-in uses the key but no lifetime. With the Codex runtime, each new Codex thread normally starts without a cache.
- `cacheRead` grows in steps, so it can be lower than the full prompt. `cacheWrite` stays `0` when OpenAI does not report it.

See [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching).

### OpenAI 12-hour cache lifetime

Set `params.promptCacheTtl` to `"12h"` (or `"30m"`) for GPT-5.6 and later on the OpenAI Responses API:

```json5
{
  agents: {
    defaults: {
      models: {
        "openai/gpt-6.1-sol": {
          agentRuntime: { id: "openclaw" },
          params: { promptCacheTtl: "12h" },
        },
      },
    },
  },
}
```

It also works in `agents.defaults.params` or `agents.entries.<id>.params` (see [merge order](#primary-knobs)). It overrides the lifetime from `cacheRetention: "long"`; `"none"` turns it off. Older models, Chat Completions, and the ChatGPT/Codex backend ignore it.

Per [OpenAI's guide](https://developers.openai.com/api/docs/guides/prompt-caching#cache-lifetime), 30-minute writes cost 1.25× input and 12-hour writes 2.5×. Reads cost the same. The lifetime does not guarantee hits and does not change data retention.

### Amazon Bedrock

- **Claude:** set `cacheRetention` explicitly. One-hour retention works only on models that AWS documents as supporting it; others use five minutes.
- **Amazon Nova** (Micro, Lite, Pro, Premier, and Nova 2 Lite): set `cacheRetention` to `short` or `long`; both use five minutes. AWS requires at least 1K tokens and caches at most 20K.
- **Other models, and inference profile ARNs without `claude` in the name:** no caching unless you set `cacheRetention`.

See the [AWS prompt caching guide](https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html).

### OpenRouter

OpenClaw sends cache markers only when the base URL is on `openrouter.ai`.

- `openrouter/anthropic/*`: `"long"` requests one hour; `"none"` turns off the markers.
- `openrouter/google/gemini*`: `"short"` and `"long"` both use the default lifetime.

`contextPruning.mode: "cache-ttl"` works with `openrouter/anthropic/*`, `openrouter/deepseek/*`, `openrouter/moonshot/*`, `openrouter/moonshotai/*`, `openrouter/x-ai/*`, `openrouter/zai/*`, and Gemini 2.5 and later under `openrouter/google/`.

DeepSeek on OpenRouter can take a few seconds to build its cache, so an immediate follow-up may show no cached tokens. See [OpenRouter prompt caching](https://openrouter.ai/docs/guides/best-practices/prompt-caching).

### Google Gemini (direct API)

Google caches repeated prompts automatically. Gemini 4 supports only this automatic cache.

For `gemini-2.5*` and `gemini-3*`, set `cacheRetention` to make OpenClaw create a cache with the system prompt and tools. It lasts 5 minutes for `"short"` and one hour for `"long"`. To use a cache you created yourself, set its handle in `params.cachedContent`.

### CLI-harness providers (Claude Code, Gemini CLI)

The CLI manages its own cache. `cacheRetention` has no effect; OpenClaw only reports the cached tokens. The first compaction after a Gateway restart can miss the cache once.

### vLLM and SGLang

To see cache hits in `cacheRead`, start [vLLM](/providers/vllm#report-prompt-cache-hits)
with `--enable-prompt-tokens-details` or [SGLang](/providers/sglang) with `--enable-cache-report`.

### Ollama

Pruning applies to the native Ollama API (`api: "ollama"`) on both routes:

- the `ollama` provider on a local Ollama host, for local models and for signed-in `:cloud` models
- the `ollama-cloud` provider, calling `https://ollama.com` directly

After the configured `ttl` has elapsed since the last successful model request, OpenClaw can prune eligible tool results client-side. The usual [session pruning](/concepts/session-pruning) thresholds apply. This timer does not measure server-side cache expiration. A legacy `api: "openai-completions"` Ollama route uses the standard custom-provider check instead (`compat.supportsPromptCacheKey`).

### Other providers

If a provider supports none of these modes, `cacheRetention` has no effect.

## Chat Completions cache markers

For a custom OpenAI-compatible endpoint that supports Anthropic cache markers, set `compat.cacheControlFormat: "anthropic"` on the model.

For one-hour caching, also set `compat.supportsLongCacheRetention: true` and `cacheRetention: "long"`. By default OpenClaw requests one hour only for Anthropic models on OpenRouter. If the endpoint accepts only string message content, set `compat.requiresStringContent: true`; only the tools are then marked for caching.

<a id="system-prompt-cache-boundary" /><a id="openclaw-cache-stability-guards" />

## Tuning patterns

### Mixed traffic (recommended default)

Keep a long-lived baseline on your main agent and disable caching on bursty notifier agents:

```yaml
agents:
  defaults:
    model:
      primary: "anthropic/claude-opus-4-6"
    models:
      "anthropic/claude-opus-4-6":
        params:
          cacheRetention: "long"
  entries:
    research:
      default: true
    alerts:
      params:
        cacheRetention: "none"
```

### Cost-first baseline

- Set baseline `cacheRetention: "short"`.
- Enable `contextPruning.mode: "cache-ttl"`.
- Run a persistent-session automation more often than the cache lifetime only when the savings outweigh the extra turns.

<a id="live-regression-tests" /><a id="anthropic-live-expectations" /><a id="openai-live-expectations" />

## `diagnostics.cacheTrace` config

```yaml
diagnostics:
  cacheTrace:
    enabled: true
```

`enabled` defaults to `false`. Traces are written to `$OPENCLAW_STATE_DIR/logs/cache-trace.jsonl`. **They include messages, prompt text, and the system prompt by default.** Inspect a trace before you share it.

### Env toggles (one-off debugging)

| Variable                             | Effect                                |
| ------------------------------------ | ------------------------------------- |
| `OPENCLAW_CACHE_TRACE=1`             | Enables cache tracing                 |
| `OPENCLAW_CACHE_TRACE_FILE=path`     | Overrides output path                 |
| `OPENCLAW_CACHE_TRACE_MESSAGES=0\|1` | Toggles full message payload capture  |
| `OPENCLAW_CACHE_TRACE_PROMPT=0\|1`   | Toggles prompt text capture           |
| `OPENCLAW_CACHE_TRACE_SYSTEM=0\|1`   | Toggles system prompt capture         |
| `OPENCLAW_PROMPT_CACHE_ASSERT=1`     | Throws on an unexpected prefix change |

The capture switches remove only the named fields. Other fields can still contain content.

### What to inspect

`cacheRead` and `cacheWrite` show in `/usage tokens`, `/status`, session usage summaries, and `messages.usageTemplate` layouts.

When a cache read drops, the Gateway logs a warning such as `[prompt-cache] cache read dropped 6000 -> 0`. It names what changed, for example `model`, `cacheRetention`, `systemPrompt`, or `tools`, or gives a cause:

| Cause                                             | Meaning                                                                         |
| ------------------------------------------------- | ------------------------------------------------------------------------------- |
| `compaction`                                      | Expected after compaction                                                       |
| `tracked-input-change`, `provider-input-change:…` | Something in the request changed; `providerPrefix` names the first changed item |
| `provider-cache-reuse-lost:unchanged-prefix`      | The request was the same, but the provider did not reuse its cache              |
| `unattributed:…`                                  | OpenClaw could not compare the requests                                         |

`[prompt-cache] prefix changed within session outside a rebuild point` is a bug. Report it with the component it names.

## Quick troubleshooting

- **High `cacheWrite` on most turns:** something in the prompt changes on every request. Read the `[prompt-cache]` warning, and check that the model supports your cache settings.
- **Low OpenAI `cacheRead`:** the repeated part must be at least 1,024 tokens. Enable cache tracing and read the `[prompt-cache]` warning.
- **No effect from `cacheRetention`:** confirm the model key matches `agents.defaults.models["provider/model"]`.
- **Bedrock Nova without hits:** set `cacheRetention` explicitly to `short` or `long`, use a supported model, and meet AWS's token limits.

## Related

- [Token use and costs](/reference/token-use)
- [API usage and costs](/reference/api-usage-costs)
- [Usage tracking](/concepts/usage-tracking)
- [Anthropic](/providers/anthropic)
- [Session pruning](/concepts/session-pruning)
- [Gateway configuration reference](/gateway/configuration-reference)
