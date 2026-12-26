---
summary: "When compaction runs, its reserve and history limits, and where it surfaces"
read_when:
  - "You need the exact thresholds that trigger compaction"
  - "Tuning compaction thresholds or reserves"
title: "Compaction behavior and settings"
---

This page covers thresholds and limits. For what a checkpoint contains, how failures are handled, and every setting, see [Compaction](/concepts/compaction).

## Context windows vs tracked tokens

Two different numbers:

1. **Model context window**: the hard cap per model. It comes from the model catalog, and config can override it.
2. **Session counters**: the totals shown by `/status` and dashboards. `contextTokens` is an estimate, not a guarantee.

More on limits: [Token use and costs](/reference/token-use).

## Compaction: what it is

Compaction replaces older conversation with one checkpoint, saved as a `compaction` entry in the transcript. Later turns see the checkpoint plus every message from `firstKeptEntryId` on. Compaction is **persistent**, unlike [session pruning](/concepts/session-pruning).

Compaction runs on the session's own model and account.

Plugins can add prompt context after compaction through `before_prompt_build`. To build your own summaries, write a [context engine](/concepts/context-engine).

<a id="summary-input-and-tool-pairing" />

### Tool pairing

Compaction never separates a tool call from its `toolResult`. If the cut would land between them, both stay in the recent messages.

## When compaction happens

1. **After a reply**, when the provider measured the chat at the compaction trigger or more. The trigger is the smaller of 85% of the context window and the window minus the compaction reserve. A 1M window compacts at 850,000 tokens. The Gateway saves memory notes and then compacts, one chat at a time. A new message stops this work and is answered first; the next reply starts it again. If the recent messages to keep leave nothing to summarize, the Gateway waits until the chat grows by 5% of the window. Sub-agent, cron, ACP and incognito sessions, and sessions with a context engine plugin, skip this step. So does a turn whose `before_prompt_build` hook replaced the system prompt or limited the tools, and every turn when `notifyUser` is `true`.

2. **Before a model request**, when the estimated request reaches the same trigger and does not fit. It fits when it leaves room for the compaction reserve and for the model's reply limit. If the reply limit is unknown, a `before_model_request` hook can change it, a `before_prompt_build` hook replaced the system prompt or limited the tools for this turn, or `notifyUser` is `true`, OpenClaw compacts at the trigger. The check also runs between tool rounds, and the same turn then continues. If compaction fails, the turn continues when the request still fits and ends with an error when it does not.

3. **Before the history load limit**, when active history reaches 80% of 16 MiB or 10,000 entries, even below the token threshold. If this compaction fails, the request stops.

4. **After the provider rejects a request as too large**, for example `request_too_large` or `context length exceeded`. OpenClaw compacts once and retries once. A second rejection shows an error.

   Compaction cannot help when one request is larger than the provider's whole token limit, such as a Groq HTTP 413 that states `Limit <n>, Requested <m>`. OpenClaw shows both numbers instead of retrying. Start a fresh chat with `/new` or `/reset`. If it happens on the first turn, use another model or provider.

5. **On `/compact`**, with optional focus text.

6. **After a long idle period**, for eligible sessions. See [Idle summary](/reference/prompt-caching#idle-summary).

To confirm that compaction happened, check the compaction count in `/status` or the `compaction` entries in the transcript. The `contextBudgetStatus` field on a session is only an estimate of pressure. `/status` marks that estimate with `~` and `est`.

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

| Key                        | Default | Notes                                                                                                                                                                                                       |
| -------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                  | `true`  | `false` turns off compaction after replies, before requests and after idle. Overflow recovery and `/compact` still work.                                                                                    |
| `keepRecentTokens`         | `20000` | How much recent conversation stays verbatim after the checkpoint.                                                                                                                                           |
| `maxActiveTranscriptBytes` | unset   | Bounds [fresh-thread seeds for Codex app-server](/plugins/codex-harness/compaction) and the history a direct API model receives after a [model switch or fallback](/concepts/model-failover). `0` disables. |

The other keys are in the [compaction configuration table](/concepts/compaction#configuration).

The reserve is built in and not configurable here. It is 20,000 tokens, capped at one quarter of the context window, so windows below 80,000 tokens get a smaller reserve.

## User-visible surfaces

- `/status` in any chat session: `🧹 Compactions: <count>`, with `degraded history (details may be lost)` after a degraded checkpoint
- `openclaw status` (CLI)
- `openclaw sessions` / `openclaw sessions --json`
- Gateway logs (`openclaw logs --follow`)

A degraded checkpoint always writes a warning to the Gateway log. After automatic compaction, the chat shows a warning only with `notifyUser: true`. The reply to `/compact` always includes it. In the transcript, look for `details.qualityDegraded` and `details.historyDropped`. See [Degraded checkpoints](/concepts/compaction#degraded-checkpoints).
