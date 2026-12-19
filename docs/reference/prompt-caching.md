---
summary: "Prompt caching knobs, merge order, provider behavior, and tuning patterns"
title: "Prompt caching"
read_when:
  - You want to reduce prompt token costs with cache retention
  - You need per-agent cache behavior in multi-agent setups
  - You are tuning automation cadence and cache-ttl pruning together
---

Prompt caching lets a model provider reuse an unchanged prompt prefix (system instructions, tool definitions, earlier history) across turns instead of processing it again. It cuts token cost and latency on long sessions.

OpenClaw normalizes provider usage into `cacheRead` and `cacheWrite` wherever the upstream API exposes those counters. OpenAI-compatible routes accept both nested `prompt_tokens_details.cached_tokens` and top-level `cached_tokens`. Usage summaries (`/status` and similar) fall back to the last transcript usage entry when the live session snapshot has no cache counters; a nonzero live value wins. When a provider omits cache counters, its hit rate is unknown, not zero. Cache hit rates leave out calls without a cache read count, but their tokens and cost still count toward usage totals.

Provider references: [Anthropic prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching), [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching).

## Keep model settings stable

Cache reuse depends on request configuration as well as prompt text. Changing the model always starts a new cache lineage. Changing the thinking or reasoning level can also invalidate reuse; Anthropic documents this for thinking budget, effort, and mode changes. Supported native OpenAI Responses requests keep the original effort and append turn-scoped controls instead (see [OpenAI](/providers/openai)); other OpenAI models or modes can reprocess the full prefix.

If cache continuity matters, choose the model and thinking level when you create the session and keep them. Start a new session for a planned change. A miss does not delete the provider's older cache entry before its normal expiry.

## Stable tools between turns

The tool set and every tool definition are fixed at the first request of a prompt series, whatever starts a later turn (user, cron, wake, subagent completion, or restart recovery). Per-turn limits refuse a call instead of removing the tool from the list:

- The `nodes` tool lists allowed SSH machines in its `status` result. Adding or removing a machine leaves the tool definition unchanged.
- Tool Search settings (`tools.toolSearch` on or off, any `mode`, `include`, or `exclude`) and Code Mode do not change the list between turns.
- `message` is listed on every turn of a session that has a supported source or a configured messaging route. A turn whose delivery or tool policy does not allow it refuses the call with a visible message. A session with neither, such as `openclaw agent --local` without channels, omits it. Its description and schema follow the session's channel, bound account, and configured bindings, not the current turn's source.
- A run's `toolsAllow` (scheduled runs, queued follow-ups, cross-session events) and group `tools` / `toolsBySender` policy keep tools listed and refuse calls they do not allow, including calls through `dispatch_action`. A group or sender deny of an MCP tool (`bundle-mcp`, `group:plugins`, `<server>__*`, or the exact tool name) keeps the server connected and refuses that sender's calls. The first narrowed turn waits for those servers to list their tools. CLI backends and the Codex harness still connect only the servers the current turn allows.
- Tools that need a client capability (`screen`, plugin tools with `requiredClientCaps`) and `ask_user` are listed on every turn. A turn that lacks the capability refuses the call and names it. Their definitions do not depend on the requesting client: `show_widget` and `screen` keep the same guidance on a client such as the TUI.
- The deferred MCP tool directory is part of the system prompt, not the `tool_search` definition. MCP servers that connect, disconnect, or change tools later reach the model as an appended prompt update. With `agents.defaults.experimental.usageRankedToolIndex`, a server that reconnects keeps its tools' learned rank, so the directory returns to the same text. A change to a requester's MCP listing starts a new series.
- With Tool Search or Code Mode active, `computer` and `github_publish` can stay deferred for the whole series. Code Mode keeps its `exec` and `wait` schemas stable when the catalog changes; a changed callable index arrives as an appended prompt update.
- The automations definition depends only on `tools.gatewayPolicy.automations.scope`, `allowCommandJobs`, `cron.triggers.enabled`, and whether the session is a job-scoped automation session. Each call is then checked against the turn's own authority. `scope: "caller"` keeps the narrower schema.

An invited participant's turn lists the owner's tools, so switching between owner and participant keeps the cache. A call outside the participant's limit (including through Tool Search) is refused with a message that says whether the session creator can grant that tool. Under the QuickJS Code Mode executor, a participant turn reuses the owner's Code Mode list once an owner turn started it and it covers the participant's tools. Under the default `node` executor, or without QuickJS, participant turns run without Code Mode, so the owner and a participant see different lists. An isolated cron run starts its own series with only the tools allowed for that run; `/btw` and Side chat questions fork the session and reuse its series.

A tool already in the pinned list keeps its pinned definition. If a turn builds it with a different description or schema, the pinned definition is sent, calls are validated against it, and the Gateway logs `tool definition differs from the session pin` once per session and tool. The new definition applies after compaction, `/new` or `/reset`, a model or route change, or a tool policy change. Listing a tool never grants it: execution gates still check each call against the current turn.

Per-turn facts (delivery instructions, exec and elevated state, watched groups, `sessions_send` results) travel beside the current turn, so channel, heartbeat, and inter-session turns share one prefix. `sessions_send` turns and subagent completions run on the internal channel, and exec completions keep their producer's route, yet the system prompt still describes the session's recorded conversation, including its group activation and reply visibility; the turn's runtime context decides delivery. Settled-turn finalization after a `NO_REPLY` turn resends the last request with `tool_choice: none` on OpenAI Responses and Anthropic Messages.

## Keep replayed tool results stable

OpenClaw applies the same image sanitization and tool-result text cap on first send and on replay, so later turns replay the same bytes. When a preflight check predicts overflow, OpenClaw caps results from the current batch or compacts history; it does not truncate already-sent results. Recovery after an actual provider rejection can still truncate them. OpenAI Chat Completions keeps valid native tool-call IDs on replay.

OpenAI requests use one cache key per agent, provider, API, base URL, model, and auth profile unless the caller supplies an explicit key. A new session on the same route and credential reads the system prompt and tools the previous session cached.

## Warm compaction requests

Automatic compaction at a request boundary sends its summary request as the session's next normal request: the same system prompt, tools, `tool_choice`, output limit, thinking settings, cache key, and history, plus one appended user item asking for the summary. The provider reads the cached prefix instead of a separate summarizer prompt. On routes without caching it costs ordinary input.

This applies on every built-in route except sessions whose compaction belongs to a context engine, and memory-flush turns. Manual `/compact` and overflow recovery send a separate summary request. See [Compaction](/concepts/compaction#when-compaction-runs).

## Idle keep-warm

When an interactive session goes idle with a large cached prompt, the Gateway sends one read-only prewarm shortly before the provider's cache lifetime ends. The prewarm is the session's own next request with one trailing placeholder item, sent so the provider generates no output:

- Anthropic Messages (direct API, setup-token, compatible proxies, GitHub Copilot Claude): `max_tokens: 0` without streaming.
- OpenAI Responses: `prompt_cache_options.prewarm: true`, with the session's lifetime. With a live `previous_response_id` chain it sends only the placeholder; otherwise the full history.
- Chat Completions (OpenRouter, Moonshot, and other compatible routes): an output cap of 1 token.

The prewarm restarts the cache lifetime. Nothing is written to the transcript; usage is recorded as a background `model.usage` diagnostic.

A session gets prewarms only when all of these hold:

- The route has a known cache lifetime from 5 minutes to one hour: OpenAI Responses on the native API (30 minutes, GPT-5.6 and later), the cache-write tier the session's responses reported (5 minutes or 1 hour, which covers Anthropic markers on any route), or a lifetime the provider plugin declares (Kimi on Moonshot's API, 5 minutes). Routes whose cache outlives an idle half hour (DeepSeek, Z.AI GLM, xAI Grok) and the 12-hour OpenAI lifetime need none. Gemini, ChatGPT sign-in, third-party open-model hosts, Kimi through OpenRouter, Vertex, and local models get none.
- The transport can send a prewarm (Anthropic Messages, OpenAI Responses, or Chat Completions). Bedrock Converse and Chat Completions on the native OpenAI API get none. `cacheRetention: "none"` gets none.
- The session runs on the embedded OpenClaw runtime (not Codex or Agents API).
- Fast mode is not `auto`, and the request would not ask for OpenAI's `ultrafast` service tier.
- The request does not use Anthropic budget thinking, a forced tool, or structured output. On Chat Completions routes any reasoning setting blocks the prewarm.
- The last reply settled on the current route with no compaction, reset, or model change after it, its prompt was at least 50,000 tokens, and it is below the compaction threshold. A successful `sessions_yield` handoff counts as settled once every tool call in that batch has its result (prewarms only, no idle summary); a yield that found nothing to wait on, deferred, or failed does not. A running tool call does not.
- A person used the session within one cache lifetime of its last request. Automation runs, subagents, and ACP sessions get none, except that sessions eligible for an [idle summary](#idle-summary) get prewarms whatever started their last turn (not subagent, cron-run, ACP, or internal sessions).

Prewarms stop when the user sends a message, after a miss (the prewarm read less than half the prompt, wrote more than it read, or generated more than 16 output tokens), after an error (15-minute provider pause), after 12 hours, and after a budget that keeps all prewarms below half the cost of one cache rewrite: `(write − read) / (2 × read)` prices relative to input, at most 24, or 3 when the route has no prices. A prewarm that cannot leave 10 seconds before expiry sends nothing.

When a session with a settled prompt of at least 50,000 tokens is ruled out, the Gateway logs `Prompt cache keep-warm skipped` at info with the reason and a session-key hash, once per reason: `route changed`, `fast mode auto`, `model unavailable`, `near context limit`, `no known warmable lifetime`, `prewarm unsupported on the ultrafast tier`, `prewarm unsupported on this route`, or `not interactive`. A failed prewarm logs a warning.

The schedule survives a Gateway restart, and cache-TTL pruning treats a prewarm as a cache touch. The Control UI counts down to the cache expiry in the context ring's Usage table and in `/usage`.

Set `agents.defaults.promptCacheKeepWarm: false` to turn it off.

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

With it on, a session whose last prompt was at least 150,000 tokens ends its prewarm series with a summary instead of a third prewarm. The summary is a [warm compaction request](#warm-compaction-requests) sent as a background fork with `tool_choice: none`; no separate cold summary is ever sent. The fork reuses the session's runtime context without refreshing live facts such as the current date. Right after it, while the cache is warm, the session runs its [memory flush](/concepts/compaction#memory-flush). The summary is stored on the session row, so a restart or update keeps it.

At the session's next request:

- **The cache has expired:** OpenClaw commits the summary as an automatic compaction and sends the request on the compacted history. The Gateway logs `Idle compaction applied` with `precomputed: true`.
- **The cache is still warm:** the summary is discarded and the request reads the full cached history.

The summary is also discarded if the session moved on (another reply, compaction, reset, or model or route change).

When no summary can be applied, a cold return of a session whose last prompt was at least 150,000 tokens gets a bounded [context handoff view](/concepts/model-failover#history-after-a-switch) instead of the whole history, but only when the view cuts the history it would otherwise replay by at least 15%. A session that returns again soon after an idle view, with little new history, replays that view and the turns since it rather than building a new one that saves only the recent growth. Nothing is compacted; the Gateway logs `idle return view for`, and the Control UI marks the turn `Idle compacted` with the prompt size before (recorded with the view from the last reply) and after (the returning reply's own prompt). Replies recorded without the before size show the plain label. Warm returns, smaller prompts, turns that ended waiting on tools or subagents, operator forks, and cron runs keep the full history. Turning off `compaction.idle` or `compaction.enabled` stops new idle views; an open view stays until the next compaction or model switch. A session whose history window is cut by a switch view, the channel history limit, or `agents.defaults.compaction.maxActiveTranscriptBytes` gets prewarms but no idle summary if interactive, and neither if automation-driven.

Edge cases:

- A request on another model keeps a summary held for the previous model: a direct API model that took over reads it, read-only, as the prefix of its switch view. Only the model the summary was written for can commit it.
- If applying a held summary fails, the Gateway keeps it for the next eligible request and reloads the transcript first. A failed reload stops the request; rewritten history invalidates the summary.
- Turning `compaction.idle` off discards a held summary at the next request; turning it back on before then keeps it.

Idle summaries follow the same off switches as compaction: `compaction.idle: false`, `agents.defaults.promptCacheKeepWarm: false`, `agents.defaults.compaction.enabled: false`, or a selected [context engine](/concepts/context-engine). Direct chats skip idle summaries while a memory plugin with its own provider (such as Knowledge) holds the memory slot.

## Primary knobs

### Worker turns

Gateway-proxied worker inference uses the same OpenAI cache-key derivation as local turns: an explicit Gateway key wins; otherwise the key combines the session ID with the transcript's reset and compaction count. Unchanged delivered worker skills keep the prefix stable. Moving a session between runtimes or workspaces can still invalidate it.

### `cacheRetention`

| Value     | Meaning                                                |
| --------- | ------------------------------------------------------ |
| `"none"`  | Send no cache markers, keys, or lifetime fields.       |
| `"short"` | The provider's default cache window (often 5 minutes). |
| `"long"`  | A longer window where the provider supports one.       |

Configurable as a global default, per model, and per agent. `"standard"` is not an alias. Invalid values are ignored with a warning.

```yaml
agents:
  defaults:
    params:
      cacheRetention: "long" # none | short | long
    models:
      "anthropic/claude-opus-4-6":
        params:
          cacheRetention: "short" # overrides the global default for this model
  list:
    - id: "alerts"
      params:
        cacheRetention: "none" # overrides both defaults for this agent
```

Merge order (later wins):

1. `agents.defaults.params` - global default for all models
2. `agents.defaults.models["provider/model"].params` - per-model override
3. `agents.entries.*.models["provider/model"].params` - agent-specific per-model override
4. `agents.entries.*.params` - agent-wide override, matched by agent id

### `contextPruning.mode: "cache-ttl"`

Prunes old tool-result context after the cache TTL elapses, so a post-idle request does not re-cache oversized history.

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

An agent-turn automation on the same persistent session can keep its prefix warm between useful checks; isolated jobs start a new session each time. For one-hour retention, adjust the job's schedule:

```bash
openclaw automations edit <job-id> --every 55m
```

Each run costs tokens, and active hours or idle-only admission can delay it beyond the cache window. See [Automations](/automation/cron-jobs) and [Heartbeat migration](/gateway/heartbeat).

## Provider behavior

### Anthropic (direct API and Vertex AI)

- The tool prefix is checkpointed separately from the system prompt where the route supports tool cache control. Up to two conversation checkpoints cover recent user messages or tool results.
- `cacheRetention` works for `anthropic` and `anthropic-vertex`, and for Claude on `amazon-bedrock` and custom `anthropic-messages` endpoints when set explicitly. When unset, OpenClaw uses `"short"` for `anthropic` and `anthropic-vertex` only.
- `cache_read_input_tokens` and `cache_creation_input_tokens` map to `cacheRead` and `cacheWrite`.
- `"short"` uses the 5-minute ephemeral cache. `"long"` requests the 1-hour TTL (`cache_control: { type: "ephemeral", ttl: "1h" }`). `OPENCLAW_CACHE_RETENTION=long` without an explicit `cacheRetention` upgrades to 1 hour only on `api.anthropic.com` and Vertex AI (`aiplatform.googleapis.com` / `*-aiplatform.googleapis.com`) hosts.

Keep `short` for requests less than five minutes apart. Choose `long` for longer gaps: writes cost 2× input instead of 1.25×, and reads normally cost 0.1×. The TTL starts when the request begins. Each model has a minimum cacheable token count.

### DeepInfra

`anthropic/*` models use the [shared marker layout](#chat-completions-cache-markers). `"none"` disables markers; `"short"` and `"long"` both use ephemeral markers without a TTL override.

### Model Studio / DashScope (Qwen)

Native or default Model Studio / DashScope routes use the [shared marker layout](#chat-completions-cache-markers) through `compat.cacheControlFormat: "anthropic"`; explicit model compat settings win. Custom proxies get no default; set `compat.cacheControlFormat: "anthropic"` only if the proxy supports these markers. The schema accepts only `"anthropic"`.

Model Studio caches tool definitions with the system prompt, so OpenClaw puts no marker on tools. Qwen3.5 and later support message-level checkpoints only. Leave `compat.supportsPromptCacheKey` unset. The default retention is `"short"`; `"long"` keeps ephemeral markers without a one-hour TTL. `cacheRetention: "none"` disables OpenClaw's markers; Alibaba's implicit caching cannot be disabled. See [Model Studio context caching](https://www.alibabacloud.com/help/en/model-studio/context-cache) and [explicit cache guidance](https://docs.modelstudio.console.alibabacloud.com/en/model-studio/explicit-cache-guide).

### OpenAI (direct API)

- Caching is automatic on supported models; OpenClaw adds no block-level markers.
- OpenClaw sends a stable `prompt_cache_key`. Before GPT-5.6 it helps routing; on GPT-5.6 and later it separates cache accounting. Direct `api.openai.com` requests send it automatically; `compat.supportsPromptCacheKey: false` disables it. OpenAI-compatible proxies (oMLX, llama.cpp, custom endpoints) need `compat.supportsPromptCacheKey: true` to opt in; it is never auto-detected. Remove it if requests fail with HTTP 400 or 422.
- `/status` shows `cache key: not sent` after the endpoint when the last completed request to an OpenAI-style route had no `prompt_cache_key` (route not opted in, `cacheRetention: "none"`, or `compat.supportsPromptCacheKey: false`).
- `cacheRetention: "long"` requests `prompt_cache_options: { ttl: "30m" }` for GPT-5.6 and later. Earlier models get `prompt_cache_retention: "24h"` only for OpenAI's extended-retention models: GPT-5.5 / GPT-5.5 Pro, GPT-5.4, GPT-5.2, GPT-5.1 / Codex / Codex Max / Codex Mini / Chat Latest, GPT-5 / Codex, and GPT-4.1 (including dated snapshots). See [OpenAI cache lifetime](https://developers.openai.com/api/docs/guides/prompt-caching#cache-lifetime).
- Lifetime fields need cache-key support and `compat.supportsLongCacheRetention` (default `true`; Together AI and Cloudflare profiles disable it). Opted-in proxies use the GPT-5.6+ mapping and otherwise get `"24h"`.
- `"short"` sends the key without lifetime fields. `"none"` suppresses the key and lifetime fields; it does not disable OpenAI's automatic caching.
- ChatGPT-backed Responses routes send the same key, honor `none`, and omit lifetime fields. With the Codex runtime on ChatGPT, each new Codex thread normally starts cold; runs with their own cache key (isolated automations, session forks) send a session id derived from that key, the agent, and the account, so repeated runs of one automation reuse the prefix.
- Azure OpenAI Responses sends the key by default and honors `none`; set `compat.supportsPromptCacheKey: false` on deployments that reject it.
- Hits come from `usage.prompt_tokens_details.cached_tokens` (Chat Completions) or `input_tokens_details.cached_tokens` (Responses), mapped to `cacheRead`. `input_tokens_details.cache_write_tokens` and `prompt_tokens_details.cache_write_tokens` map to `cacheWrite` when present; otherwise `cacheWrite` stays `0`.
- On native Responses routes the system prompt is pinned and sent unchanged as `instructions`. Per-turn facts (temporal context, channel guidance, reasoning setting) travel as runtime context. Later changes to persistent sections (skills, workspace files, the tool directory, permissions) arrive as instruction messages after the current user turn, so the cached `instructions` and earlier history stay byte-identical. Changing the route or personal profile, resetting, or compacting starts a new series. See [Context](/concepts/context#how-openclaw-builds-the-system-prompt) and [Session prefix stability](#session-prefix-stability).
- Models with `compat.cachesInstructions: false` (including GPT-6.2 Astra and Sol) never cache `instructions`. On the API-key Responses route OpenClaw sends the pinned prompt as a `developer` input item instead. `/responses/compact` still uses `instructions`.
- Reported reuse grows in provider-sized steps (observed: 1,024 tokens on the ChatGPT-backed route), so `cacheRead` can lag the full prompt.

### OpenAI 12-hour cache lifetime

Set `params.promptCacheTtl` to `"12h"` (or `"30m"`) for GPT-5.6 and later on the OpenAI Responses API. It maps to `prompt_cache_options.ttl` and does not add breakpoints:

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

It also works in `agents.defaults.params` or `agents.entries.<id>.params` (see [merge order](#primary-knobs)). An explicit value overrides the lifetime from `cacheRetention: "long"`; `"none"` suppresses it. Older models, Chat Completions, and the ChatGPT/Codex backend ignore it. Compatible endpoints must opt into prompt-cache keys and keep long retention enabled.

Per [OpenAI's guide](https://developers.openai.com/api/docs/guides/prompt-caching#cache-lifetime), 30-minute writes cost 1.25× input and 12-hour writes 2.5× (total rates); reads cost the same. The lifetime is a minimum, not a guarantee of hits, and does not change data retention. Cost estimates price `ttl_30m_tokens` and `ttl_12h_tokens` from `input_tokens_details.cache_write_tokens_details` separately.

### Amazon Bedrock

- Claude refs (`amazon-bedrock/*anthropic.claude*`, plus `us.`/`eu.`/`global.anthropic.claude*` inference profiles) pass explicit `cacheRetention` through. One-hour retention is sent only for generations AWS documents as supporting it (including Haiku 5.5); older models keep five-minute checkpoints.
- The stable system prefix is checkpointed separately from runtime additions; conversation checkpoints advance through history.
- Nova Micro, Lite, Pro, Premier (`amazon.nova-{micro,lite,pro,premier}-v1:0`) and Nova 2 Lite (`amazon.nova-2-lite-v1:0`) support opt-in checkpoints in `system` and `messages`: set `cacheRetention` explicitly to `short` or `long` (both use a five-minute TTL). Unset retention and `OPENCLAW_CACHE_RETENTION` add no Nova checkpoints. AWS limits Nova to a 1K-token minimum, four checkpoints, and 20K cached tokens. Nova caching is not yet live-verified against AWS.
- Other non-Claude models and opaque application inference profile ARNs (without `claude`) stay at `cacheRetention: "none"` unless set explicitly.

See the [AWS prompt caching guide](https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html).

### OpenRouter

`openrouter/anthropic/*` refs (including `openrouter/~anthropic/*-latest`) use the [shared marker layout](#chat-completions-cache-markers) only on verified OpenRouter routes (`openrouter` on its default endpoint, or a base URL on `openrouter.ai`). `"long"` requests `ttl: "1h"`; `"none"` disables markers. See [OpenRouter prompt caching](https://openrouter.ai/docs/guides/best-practices/prompt-caching).

`openrouter/google/gemini*` refs (including `~google/` aliases and `:variant` suffixes) get one `cache_control: { type: "ephemeral" }` breakpoint on the whole system message, with Runtime facts moved to the first user turn. `"short"` and `"long"` use the default window.

`contextPruning.mode: "cache-ttl"` is allowed for `openrouter/anthropic/*`, `openrouter/deepseek/*`, `openrouter/moonshot/*`, `openrouter/moonshotai/*`, `openrouter/x-ai/*`, `openrouter/zai/*`, and `openrouter/google/gemini-*` from Gemini 2.5 on, including Gemini 4 and Gemini Helium. Gemini 1.x, 2.0 and other `google/*` models are excluded.

DeepSeek cache construction on OpenRouter can take a few seconds, so an immediate follow-up may show `cached_tokens: 0`.

### Google Gemini (direct API)

- `google-interactions` and `google-generative-ai` move `Runtime:` facts to a dedicated first user item, so sessions with identical instructions and tools can share Google's implicit cache. Upstream `cachedContentTokenCount` maps to `cacheRead`.
- Gemini 4 uses implicit caching only.
- For `gemini-2.5*` and `gemini-3*` on `google-generative-ai` (not `gemini-live-2.5-flash-preview`), setting `cacheRetention` makes OpenClaw manage a `cachedContents` resource with the system prompt and tools. TTL is `300s` for `"short"` and `3600s` for `"long"`. Changing prompt, tools, credentials, or request headers creates a new resource; on creation failure the request falls back to inline instructions.
- A handle in `params.cachedContent` (or legacy `params.cached_content`) skips automatic management.

### CLI-harness providers (Claude Code, Gemini CLI)

CLI backends with `jsonlDialect: "claude-stream-json"` or `"gemini-stream-json"` map a `cached` counter to `cacheRead` and derive input as `input_tokens - cached` when needed. This is usage normalization only; `cacheRetention` has no effect.

For Claude Code, agent turns send OpenClaw's full system prompt as the replacement system prompt; one-shot side completions use `--append-system-prompt-file`. Manual `/compact` resumes with the last turn's exact prompt (`--system-prompt-file`) and tools, so it reads the warm cache; the first compaction after a Gateway restart can miss once. With Claude Code 2.1.98 or newer, bundled `claude-cli` passes `--exclude-dynamic-system-prompt-sections`. One-shot CLI helper runs (such as Active Memory recall) carry the Runtime line in the user turn so repeated runs share the system prompt.

### Other providers

If a provider supports none of these modes, `cacheRetention` has no effect.

## Chat Completions cache markers

OpenAI-compatible routes with `compat.cacheControlFormat: "anthropic"` share one marker layout (OpenRouter Gemini excepted):

- The last tool definition, when the route supports tool markers. Tools stay sorted by name.
- The stable system block, with the volatile suffix in a separate unmarked block.
- The latest eligible user text or tool result, advancing through tool loops.
- On an opening OpenRouter Anthropic turn only, a fourth checkpoint before Runtime facts.

`cacheRetention: "none"` emits none. A change to the volatile suffix invalidates later conversation checkpoints but keeps the stable-system checkpoint where the backend supports block caching. With `compat.requiresStringContent: true`, message content stays as strings and only the tool marker remains.

Defaults request `ttl: "1h"` only for Anthropic models on verified OpenRouter routes. For a custom endpoint with one-hour Anthropic caching, set `compat.cacheControlFormat: "anthropic"`, `compat.supportsLongCacheRetention: true`, and `cacheRetention: "long"`. Setting `compat.supportsLongCacheRetention: false` disables the one-hour TTL even on OpenRouter.

## System-prompt cache boundary

OpenClaw splits the system prompt into a stable prefix (tool definitions, skills metadata, workspace files) and a volatile suffix (timestamps and other per-turn metadata). The boundary applies on Anthropic-family, OpenAI-family, Google, and CLI transports. Prompt fingerprints ignore whitespace, line endings, and ordering noise.

If `cacheWrite` spikes after a config or workspace change, check whether the change lands above or below the boundary.

OpenAI Responses and Chat Completions routes without explicit message breakpoints move the Runtime facts line to the first user message and keep it there. Behavioral instructions keep their system role.

## OpenClaw cache-stability guards

- Active exec sessions, subagent state, and media progress travel in Runtime Context carriers after the user message. Delivery instructions sit below the boundary.
- Subagent completion and `sessions_send` turns reuse the session's conversation metadata and configured owners (`commands.ownerAllowFrom`).
- User-message metadata and timestamps replay as first sent. Prompt-hook prepend/append context and model-prompt replacements are captured on the user record and replayed byte for byte.
- MCP tool catalogs, message-tool action enums, and native Ollama tools are sorted so discovery order does not churn the prefix.
- An omitted image stays omitted; resend it in a new turn to retry. Legacy sessions keep image blocks of the 3 most recent completed turns and replace older ones with a text marker.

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
  list:
    - id: "research"
      default: true
    - id: "alerts"
      params:
        cacheRetention: "none"
```

### Cost-first baseline

- Set baseline `cacheRetention: "short"`.
- Enable `contextPruning.mode: "cache-ttl"`.
- Keep a persistent-session automation's cadence below the cache TTL only when measured savings outweigh the extra turns.

## Live regression tests

```sh
OPENCLAW_LIVE_TEST=1 OPENCLAW_LIVE_CACHE_TEST=1 pnpm test:live:cache
pnpm test:docker:live-cli-backend:claude:cache
```

The first runs the combined live cache gate (repeated prefixes, tool, image, and MCP-style turns, and an Anthropic no-cache control); set `OPENCLAW_VITEST_RUNTIME=bun` to run provider calls on Bun. The second checks Claude Code session reuse. See [Prompt-cache regression coverage](https://github.com/openclaw/openclaw/blob/main/contributing/help/testing/suites.md#prompt-cache-regression-coverage).

### Anthropic live expectations

Expect `cacheWrite` on warmup and near-full history reuse on repeated turns. Floor misses fail the test.

### OpenAI live expectations

Expect `cacheRead` only (`cacheWrite` stays `0` on Chat Completions), growing in provider-sized steps. Floors are watch-only: a miss logs a warning.

| Scenario             | `cacheRead` floor | Hit-rate floor |
| -------------------- | ----------------: | -------------: |
| Stable prefix        |             4,608 |           0.90 |
| Tool transcript      |             4,096 |           0.85 |
| Image transcript     |             3,840 |           0.82 |
| MCP-style transcript |             4,096 |           0.85 |

## `diagnostics.cacheTrace` config

```yaml
diagnostics:
  cacheTrace:
    enabled: true
```

`enabled` defaults to `false`. Traces write to `$OPENCLAW_STATE_DIR/logs/cache-trace.jsonl` and include messages, prompt text, and the system prompt by default.

### Env toggles (one-off debugging)

| Variable                             | Effect                                               |
| ------------------------------------ | ---------------------------------------------------- |
| `OPENCLAW_CACHE_TRACE=1`             | Enables cache tracing                                |
| `OPENCLAW_CACHE_TRACE_FILE=path`     | Overrides output path                                |
| `OPENCLAW_CACHE_TRACE_MESSAGES=0\|1` | Toggles full message payload capture                 |
| `OPENCLAW_CACHE_TRACE_PROMPT=0\|1`   | Toggles prompt text capture                          |
| `OPENCLAW_CACHE_TRACE_SYSTEM=0\|1`   | Toggles system prompt capture                        |
| `OPENCLAW_PROMPT_CACHE_ASSERT=1`     | Throws on an unexpected prefix change (test default) |

Stream options omit internal tool-repeat state because its comparison keys contain
tool arguments. These switches suppress the named payload fields; other diagnostic
metadata can still contain content, so inspect traces before sharing them.

### What to inspect

- `cacheRead` and `cacheWrite` show in `/usage tokens`, `/status`, session usage summaries, and `messages.usageTemplate` layouts. Anthropic reports both; OpenAI reports `cacheRead` and, on Responses payloads that include it, `cacheWrite`. Use the usage payload, not headers such as `x-request-id` or `x-ratelimit-*`, for cache accounting.
- Trace events are JSONL with stages such as `session:loaded`, `prompt:before`, `stream:context`, and `session:after`.
- OpenClaw compares each request's cache read with the prefix the previous request made reusable (its read plus write) and logs `[prompt-cache] cache read dropped`, for example `cache read dropped 6000 -> 0 (previous read 0 + write 6000)`. A response without a valid read count is treated as unavailable, not as a miss.
- The warning lists tracked changes since the last request (`model`, `cacheRetention`, `transport`, `streamStrategy`, `systemPrompt`, `systemPromptSuffix`, `tools`, `aggregateToolResultTruncation`) and names changed sections or facts without printing values. With no tracked change, it records a cause: `compaction`, `tracked-input-change`, `provider-input-change:<part>`, `provider-cache-reuse-lost:unchanged-prefix`, or `unattributed:<reason>` (for example `unattributed:provider-prompt-unavailable` on Anthropic Messages).
- `systemPromptSeries=pinned` means the saved series was reused; `systemPromptSeries=restarted:<reason>` gives `new`, `history`, `model-change`, or `route:<part>` (`provider`, `model`, `api`, `baseUrl`, or `personalProfile`).
- `providerPrefix` names the first changed item (for example `message:3.encrypted_content` or `parameters:prompt_cache_key`); `prefix-match` means only output caps changed, `order` means only key order changed, and `continuation:` marks a `previous_response_id` delta. `historyRewrite` means history did not extend the previous request; it compares request history before provider serialization, ignoring message `timestamp` and `usage` (use `providerPrefix` for wire-level changes), and a request after a declared compaction or pruning is charged to that rewrite instead. `no tracked cache input change` does not rule out cache expiry.

## Compare two local Ollama runs offline

Use one row per foreground provider request, not one per chat turn. A turn can make several requests. A session's last cache-read count describes one request; summing cache reads counts reused token positions across requests, not unique tokens or time saved. You can make this comparison locally without enabling tracing or uploading a transcript.

1. **Select evidence.** Use [transcript entries](/reference/session-management-compaction/schema) for ordered assistant usage and committed `compaction` markers. A failed `openclaw.compaction-attempt` is evidence of an attempt, not a commit. Use an existing cache observation to fill a request field only when you can match the same request; it is not another request. A session snapshot, sampled chart, or commit marker alone cannot tell you how many requests or failed attempts are missing.
2. **Make a private worksheet.** For each selected session, preserve the original event sequence across all parts. Match by session **and** sequence, collapse identical overlaps, then sort numerically within each session. Don't use the line number within each part. If records conflict, the order is missing, or sources have no reliable join, mark the affected result unknown. Don't align records by timestamp alone.
3. **Separate counts from estimates.** On native Ollama, `prompt_eval_count` includes `prompt_eval_cached_count`. When both are reported, fresh = prompt − cached. In normalized assistant usage, use measured `contextUsage.promptTokens` for prompt size and `cacheRead` for cached tokens only when cache telemetry is available. Don't use `totalTokens` (includes output), fallback token estimates, or zero-filled unavailable counters. Convert a recorded `prompt_eval_duration` from nanoseconds to milliseconds; combined processing time is not prompt-evaluation time.
4. **Build a new report, not a redacted export.** Use fixed run labels A and B, request ordinals, event kinds, numeric measurements, and controlled outcome words. Include only a public model/backend family and a verified effective context window; use **unknown** rather than a custom model alias, endpoint, or configured maximum. A prompt budget is not the full window. Omit original keys, sequence numbers, timestamps, paths, prompts, tool arguments, fingerprints, and operator metadata. Never copy free text or whole source rows into the report.

### Worked comparison

These CSV fragments are synthetic worksheet rows, **not** an OpenClaw export format. Empty cells mean unknown. Each attempt in this example has one terminal record: an unsuccessful attempt or a commit. If your source also logs an attempt starting, don't count its terminal record as a second attempt.

Part 1:

```csv
run,seq,event,prompt,cached,before_estimate,after_estimate
A,87,request,,43142,,
A,88,unsuccessful,,,,
A,89,commit,,,44649,45654
B,87,request,2000,0,,
```

Part 2:

```csv
run,seq,event,prompt,cached,before_estimate,after_estimate
A,89,commit,,,44649,45654
A,90,request,33386,21692,,
B,88,request,8000,6000,,
```

Reading the parts in either order gives this shareable timeline. Both runs used Ollama; the public model family and effective windows are unknown. Run A had a reported prompt budget of 49,152 tokens. Prompt-evaluation time is unknown for every request.

| Run | Event               | Prompt tokens | Fresh tokens | Cached tokens |
| --- | ------------------- | ------------: | -----------: | ------------: |
| A   | Request 1           |       unknown |      unknown |        43,142 |
| A   | Attempt: no summary |             — |            — |             — |
| A   | Attempt: committed  |             — |            — |             — |
| A   | Request 2 (last)    |        33,386 |       11,694 |        21,692 |
| B   | Request 1           |         2,000 |        2,000 |             0 |
| B   | Request 2 (last)    |         8,000 |        2,000 |         6,000 |

**Run A:** two attempts, one commit. The first measured post-commit prompt was 33,386 tokens. The 44,649 before and 45,654 after estimates cover different inputs. The earlier 43,142 measures only cached tokens. **Change in provider prompt size: unknown.** The provider request completed and the task continued; its terminal outcome is unknown.

**Compare weighted shares:** divide the sum of cached tokens by the sum of prompt tokens **over the same requests with both measurements**. For A, coverage is 1 of 2 requests: 21,692 / 33,386 = **65.0%** (rounded), not a rate for the unmeasured request. For B, coverage is 2 of 2: 6,000 / 10,000 = **60%**, although the last request alone reused **75%**. A reported zero counts; a missing measurement does not. If the measured denominator is zero or no request qualifies, report unknown. Provider completion alone does not establish whether the task succeeded or failed.

## Session prefix stability

Every embedded Gateway session pins its system prompt and tool definitions at start, on every route. Each later request extends the previous one byte for byte.

State snapshots in runtime-context carriers (exec sessions, subagents, media tasks, approved executables, temporal context, watched sessions, granted deferred tools) are sent only when they change. Runtime facts (exec wakes, inter-session input, subagent completions) go out as appended user-side context. The turn environment (channel messaging, formatting, approval-card, and reaction guidance, the reasoning setting, the channel and active node) is one of these snapshots, so a channel switch or `/reasoning` toggle does not change the system prompt. Persistent prompt changes (skills, workspace files, the deferred tool directory, permissions) arrive as their own `System prompt update.` message, framed as OpenClaw runtime context: an in-history system message where the API supports one, otherwise a separate user-role message (cloud workers append it to the runtime-context message after the user prompt). An update is never added to the user's own text; the stable system prompt names these updates as runtime context, so the same header pasted by a user stays ordinary user text. A rebuild drops earlier updates from history, including those inside a worker's runtime-context message. A turn that renders the same prompt, including a `continuation-skip` turn with unchanged workspace files, sends no update. Reordering existing `##` sections appends an update with the complete prompt in its new order; text edits send only the changed sections. The pinned prefix and earlier messages stay unchanged.

The session prompt rebuilds only at these points:

- A new session: the first request, `/new`, or `/reset`.
- An explicit compaction (`/compact` or automatic compaction).
- A move from the default workspace into a project when the session had the project move tool.
- A model or provider switch, including a change of API, base URL, agent harness, tool surface (direct tools, tool search, or Code Mode), or the session's selected personal profile.

Use `/compact` or `/new` to make the model see a fully re-rendered prompt.

Routes that merge consecutive user turns (strict Chat Completions, Google, Bedrock) can rewrite the last message once when a turn with a prompt update ends without a stored assistant reply, so the next input merges into that update.

Outside these points, a changed prefix is a bug. Tests fail on it (`OPENCLAW_PROMPT_CACHE_ASSERT=1`). The Gateway logs one `[prompt-cache] prefix changed within session outside a rebuild point` warning per session and changed component (`systemPrompt`, `systemPromptSuffix`, `tools`, or `historyRewrite`).

## Quick troubleshooting

- **High `cacheWrite` on most turns:** look for volatile system-prompt inputs and check that the model supports your cache settings.
- **High `cacheWrite` on Anthropic:** the breakpoint may land on content that changes every request. Look for `systemPromptSuffix` in cache observations.
- **Low OpenAI `cacheRead`:** check that the stable prefix is at the front, the repeated prefix is at least 1024 tokens, and turns reuse the same `prompt_cache_key`. Enable cache tracing and read the `[prompt-cache]` warning; its `requests` field pairs the last hit with the dropping request using hashes only.
- **No effect from `cacheRetention`:** confirm the model key matches `agents.defaults.models["provider/model"]`.
- **Bedrock Nova without hits:** set `cacheRetention` explicitly to `short` or `long`, use a supported variant, and meet AWS's token limits.

## Related

- [Token use and costs](/reference/token-use)
- [API usage and costs](/reference/api-usage-costs)
- [Usage tracking](/concepts/usage-tracking)
- [Anthropic](/providers/anthropic)
- [Session pruning](/concepts/session-pruning)
- [Gateway configuration reference](/gateway/configuration-reference)
