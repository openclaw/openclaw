---
summary: "What compaction does, when it runs, its settings, and where it surfaces"
read_when:
  - 'You are changing auto-compaction behavior or adding "pre-compaction" housekeeping'
  - "Tuning compaction thresholds or reserves"
title: "Compaction behavior and settings"
---

## Context windows vs tracked tokens

Two different concepts:

1. **Model context window**: hard cap per model (tokens visible to the model). Comes from the model catalog and can be overridden via config.
2. **Session store counters**: rolling stats written into the session row (used for `/status` and dashboards). `contextTokens` is a runtime estimate/reporting value - do not treat it as a strict guarantee.

Completed turns update session counters even when no compaction occurred. An ordered context replacement takes precedence over earlier model usage; if its size is unknown, the counters are marked stale instead of borrowing an older request's total. A superseded run cannot overwrite the current writer's counters.

More on limits: [/reference/token-use](/reference/token-use).

## Compaction: what it is

Compaction replaces older conversation with one checkpoint, saved as a `compaction` entry in the transcript, and keeps recent messages intact. After compaction, future turns see the checkpoint plus messages after `firstKeptEntryId`. Compaction is **persistent**, unlike session pruning - see [/concepts/session-pruning](/concepts/session-pruning).

The checkpoint has fixed sections, a stated budget, the previous checkpoint updated in place, and the user's own messages quoted verbatim (a very long message keeps its opening and a pointer to the full text). See [Compaction](/concepts/compaction#what-the-checkpoint-holds) for its contents, failure handling and the `qualityDegraded` marker.

Compaction runs on the session's own model and account. Its thinking level follows the provider's compaction preference when the provider declares one.

Branch-navigation summaries budget the text actually sent for summarization,
including bounded tool output, instructions, and output headroom. An older
summary cannot override that budget. If visible branch history cannot fit,
summarization reports a failure instead of claiming there was no content.

Plugins can add prompt context after compaction through `before_prompt_build`.

<a id="summary-input-and-tool-pairing" />

### Tool pairing

The compaction cut point keeps assistant tool calls paired with their matching `toolResult` entries: if the cut would land between a call and its result, OpenClaw moves it so the pair stays together in the retained tail.

## When compaction happens

The built-in OpenClaw runtime compacts before requests, during overflow recovery, and on `/compact`:

1. **Before a model request**: when the estimated request reaches the smaller of 85% of the context window and the window minus the compaction reserve. The check runs at each request boundary, including between settled tool rounds, and resumes the same turn after saving a checkpoint. A 1M window starts compaction at 850,000 tokens. If compaction fails and the request still fits, the turn continues; if it does not fit, the turn ends with an error.

   The request-boundary check also runs when active history reaches 80% of the 16 MiB or 10,000-entry history load limit, even below the token threshold. It uses the same saved-history guard across Control UI, channel groups and topics, and scheduled runs. A failed history-guard compaction stops the request rather than letting unsummarized history silently leave the loaded window. See [when compaction runs](/concepts/compaction#when-compaction-runs).

2. **Overflow recovery**: the provider rejects a request as too large (`request_too_large`, `context length exceeded`, `input exceeds the maximum number of tokens`, `input is too long for the model`, `ollama error: context length exceeded`, and other provider-shaped variants). OpenClaw compacts once and retries once; a second rejection surfaces a clear error.

   One provider shape is terminal rather than compaction-recoverable. When the refusal states a single request larger than the provider's entire token limit - Groq answers an oversized request with an HTTP 413 naming TPM and stating `Limit <n>, Requested <m>` - no bucket state can admit it. Compaction budgets against the model's context window rather than that per-request ceiling, and its own summarization request is refused by the same ceiling, so it can only spend further calls that cannot succeed. OpenClaw shows the requested and allowed token counts instead of compacting, adopting a successor transcript, or retrying. With prior conversation history, start a fresh chat with `/new` or `/reset`. On a first turn, try another model or provider. Ordinary TPM throttling, which states a requested size within the limit, stays a rate limit and keeps its normal backoff.

3. **Manual `/compact`**, with optional focus text.

The persisted `contextBudgetStatus` is a pre-prompt pressure estimate, not an execution command. Completed direct commands, normal replies, and queued follow-up replies record it when the runtime supplies one. `/status` can show this estimate, marked with `~` and `est`, when fresh token usage is unavailable. Compaction and session resets invalidate old estimates; a completed run without a diagnostic clears the previous one unless that run preserves the session's model state (for example, a heartbeat). Its `route` and `shouldCompact` fields can report pressure while the provider attempt is still admitted. Use completed compaction counts and transcript entries to verify that compaction actually happened.

`agents.defaults.compaction.maxActiveTranscriptBytes` (positive bytes or a size string such as `"20mb"`; unset or `0` disables it) bounds [fresh-thread seeds for Codex app-server](/plugins/codex-harness/compaction) and, when set lower than the default, the history a direct API model receives after a [model switch or fallback](/concepts/model-failover).

OpenAI-compatible Chat Completions output caps also reuse matching measurements within a tool continuation, after provider-specific tool-call ID normalization. A new user turn, missing usage, or changed request prefix keeps the conservative estimate; the previous turn's token count does not automatically replace that estimate.

Every embedded provider request must
fit its full context window. Between tool rounds, measured occupancy at the
client maintenance threshold also enters recovery. The hard check uses the
prepared provider-bound projection and adds only pending content to a matching
previous response's usage; it does not add a compaction reserve to the hard
window. Text tool results use the same CJK-aware character estimate as other
text, with dense encoded-data accounting. Content appended after a measured
response carries the estimator's safety margin; a request with no measurement
yet uses nominal occupancy. Deferring threshold maintenance does not disable
hard admission. Recovery still requires settled, replay-safe tool work.

The checkpoint request must also leave room for its output. The warm request
(the next request plus the checkpoint instruction) is sent only when it fits the
window together with the requested output; otherwise the cold request serves the
checkpoint. The cold request uses the latest context measurement to scale its
history budget only when the provider, model, and API match the summarizer.
This leaves room for summary output even with dense content such as JSON or
source code. If the provider rejects a cold request for exceeding the context
window without reporting an input token count, the next cold attempt applies
the safety margin to the history it actually sent. This can shorten older tool
results or omit earlier messages from the summary request. The stored transcript
stays intact.

## Compaction settings

```json5
{
  agents: {
    defaults: {
      compaction: {
        enabled: true,
        keepRecentTokens: 20000,
      },
    },
  },
}
```

OpenClaw enforces a built-in reserve for embedded runs and caps it at one quarter of the active model context window. The default reserve remains 20,000 tokens for windows of 80,000 tokens or larger. Smaller windows retain at least three quarters of their capacity for prompts and conversation, while the reserve leaves room for compaction summaries and housekeeping such as the memory flush.

Optional maintenance for chat replies and managed Gateway agent commands has a
fresh session owner and shares the turn's remaining timeout allowance across
memory flushing and compaction. It starts after actual delivery and persistence
settle, even if the bounded follow-up admission wait has already expired.
The completed reply returns first. A new foreground turn cancels and settles
optional maintenance before acquiring the session lane. Restart and session
replacement also cancel stale work. Accepted compaction commits remain accounted
for, and an unlimited command timeout remains unlimited. One-shot local commands using OpenClaw's managed loop
record an intentional skip without marking a memory flush successful.

A newly created isolated sub-agent skips transcript-based compaction estimation
before its first turn when its in-process launch carries the committed creation
fact. Forked and resumed children keep normal preflight maintenance. Later turns
use the child's current transcript and counters; the creation fact is not retained
as an empty-transcript cache.

Set `enabled: false` to disable compaction before model requests. Overflow-recovery compaction and manual `/compact` remain available.

`keepRecentTokens` (default: `20000`) sets how much recent conversation stays verbatim after the checkpoint.

OpenClaw adopts an explicit successor identity returned by a context engine. The built-in SQLite compactor keeps the current session identity. Compaction summaries and token savings remain in transcript history; ordinary session forking remains available.

Compaction checkpoint browsing, branching, and restoration are no longer available. OpenClaw does not create new checkpoint metadata or snapshot files.

Custom summary construction belongs to a [context engine](/concepts/context-engine).

## User-visible surfaces

- `/status` in any chat session: `🧹 Compactions: <count>`, with `degraded history (details may be lost)` after a degraded checkpoint
- `openclaw status` (CLI)
- `openclaw sessions` / `openclaw sessions --json`
- Gateway logs (`pnpm gateway:watch` or `openclaw logs --follow`)

A degraded checkpoint always writes a warning to the Gateway log. After automatic compaction, the chat shows a warning only with `notifyUser: true`. The reply to `/compact` always includes it.
It names the possible loss of older details, identifiers, or pending requests.
If older history is still missing after reload, the warning confirms that saved
history was not deleted. The transcript's
`details.qualityDegraded` and `details.historyDropped` fields preserve that distinction.
