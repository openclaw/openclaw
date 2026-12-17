---
summary: "Usage tracking surfaces and credential requirements"
read_when:
  - You are wiring provider usage/quota surfaces
  - You need to explain usage tracking behavior or auth requirements
title: "Usage tracking"
---

## Account-scoped quotas

The account-aware `models.authStatus` response includes an optional
`usage.authProfileId` when the Gateway knows which saved credential supplied the
measurement. This is account attribution, not a credential or a new
account-selection setting. The general `usage.status` response omits this
profile identity.

The chat composer joins quota facts to the session’s selected auth profile, never
to the first response for a provider. Automatic account selection, measurements
without attribution, and conflicting account measurements show **Quota account
unknown** instead of guessing. Model pickers and account summaries likewise do
not borrow a plan name measured for another account.

In a Claude CLI chat, `/status` follows an explicit account pin. Otherwise,
it uses the account recorded for the conversation. Before the first turn, it
uses the same account selection as Claude CLI, without binding the chat or
sending an inference request. Saving another account
does not change the quota shown for a chat that keeps using the native Claude
login. A chat running on a setup token reports quota as unavailable rather
than borrowing the native login’s quota. Host-wide `openclaw status --usage`
can still use the native login.

An unknown quota account does not change subscription billing into token-based
billing. The composer keeps token-cost estimates hidden when the session
provider has a subscription credential, even with automatic account selection or
unavailable quota data. Until usage records attribute each run to its credential,
providers with both subscription and API-key credentials keep this conservative
subscription display.

## What it is

- Pulls provider usage/quota directly from each provider's usage endpoint. No estimated provider billing; only provider-reported plan names, quota windows, balances, spend, budgets, daily cost history, token/model attribution, or account-state summaries.
- Human-readable quota-window output is normalized to `X% left`, even when a provider reports consumed quota, remaining quota, or only raw counts. Providers without resettable quota windows show provider summary text instead (for example a balance).
- Claude quota windows and extra-usage amounts accept finite numbers or numeric strings. Malformed numeric values are ignored without hiding valid sibling windows.
- Session-level `/status` and the `session_status` tool fall back to the session's transcript log when the live session snapshot is missing token/model data. That fallback fills missing token/cache counters, can recover the active runtime model label, and prefers the larger prompt-oriented total when session metadata is missing or smaller (`totalTokensFresh !== true`, zero, or below the transcript-derived value). Nonzero live values always win over the fallback.

Provider usage is cached for 60 seconds; set `models.usage.cacheTtlMs` to change this (`0` disables reuse).

## Where it shows up

- `/status` in chats: status card with session tokens and estimated cost (API key models only). Provider usage shows for the **current model provider** when available, as a normalized `X% left` window or provider summary text.
- `/usage off|tokens|full` in chats: per-response usage footer.
- `/usage cost` in chats: local cost summary aggregated from OpenClaw session logs.
- CLI: `openclaw status --usage` prints a full per-provider usage/quota breakdown.
- CLI: `openclaw models status` lists OAuth/token auth profiles and shows a usage-window summary next to each provider that has one.
- Control UI: **Usage** shows provider plan and billing cards above OpenClaw's session-derived token and estimated-cost analysis. Anthropic and OpenAI Admin API credentials add provider-reported today, 7-day, and 30-day spend, daily trends, token totals, top models, and cost categories.
- Control UI: the chat composer's context ring popover shows **plan usage** for subscription providers — per-window bars (5-hour, weekly, model-scoped) with reset times, the provider plan when known (for example `Max (20x)`), and extra-usage credits. Sessions billed through a plan hide per-token dollar estimates; API-billed sessions keep `Est. cost` and the cost-by-type breakdown. Claude Code CLI (`claude-cli`) setups reuse the same Anthropic subscription usage.
- macOS menu bar: a root "Usage" section appears below Context when provider usage snapshots are available. See [Menu bar](/platforms/mac/menu-bar).

Since v2026.5.7, `openclaw channels list` no longer prints provider usage; it points users to `openclaw status` or `openclaw models list` instead.

`/usage cost` sends one report. It allows up to ten seconds in total for pending
usage records to be counted. During the wait, you can keep using the TUI or
send another message in Telegram. If counting is still in
progress, the report shows the available totals with an incomplete-data warning.
Run the command again later for a new report. The **Session** total is marked
**stale** when it uses an older count. If the session total is unavailable at the
requested time, it shows **Session n/a**. The CLI
`openclaw gateway usage-cost` also reports the recorded cache state before its
totals.

The Control UI checks incomplete provider usage again after 5, 10, and 20 seconds.
The background refresh commits completed session summaries in batches and
carries remaining sessions forward when a batch reaches its read budget. Usage
updates as each batch is published. Until a cold cache has any usage data, the
page shows a loading placeholder. A session with no usage summary shows **—**,
and measured zero values show zero. Available partial totals stay visible. If a
refresh fails, select **Refresh** to try again. A refresh that exhausts worker
memory leaves the affected totals incomplete and waits five minutes before
accepting another refresh for the same sessions.

In a selected session's conversation details, search ignores case and matches
canonically equivalent composed and decomposed Unicode text. Filtering does not
rewrite the displayed or stored messages.

Detailed report batches share one short wait per agent for pending usage updates.
Session reports have a 15-second data-read budget. If it expires, completed
batches remain visible as a partial report, with a hint to narrow the date
range or select a session. Partial totals are not complete billing totals.
If OpenClaw reaches its memory limit while reading usage, narrow the date range
or select one session and try again.
Disconnecting still cancels the request without publishing a response. The
`usage.cost` method has the same 15-second budget; when no summary is available
in time, it returns an unavailable error rather than zero totals. Its
request-owned refresh stops when the response is sent. Independently scheduled
projection updates continue, and the overview retains its background backfill.

Session reports preserve agent attribution when agents share a session store. A
background usage refresh does not invalidate a selected report when its session
store is unchanged.
Retained SQLite transcripts with legacy colon-containing IDs remain included in
usage totals and do not interrupt background refresh.

Usage opens with the last 30 calendar days selected. **Today**, **7d**, **30d**,
**90d**, **1y**, **All**, or the date inputs change the reporting range. Historical
lineage includes retained earlier instances of a session; the date range still
controls which activity appears in the chart. Totals and daily charts come from
the same session report, including sessions beyond the visible list limit.

Session rows in `sessions.usage`, including the Usage page and exports, preserve
stored `modelProvider` and `model` values. Missing fields come from the measured
`usage.modelUsage` entry with the most total tokens; ties keep the first entry.
When one field is stored, only entries matching that provider or model are
eligible, so the filled field stays consistent with the stored one. If both
fields are missing, they come from the same entry. Missing fields stay empty
when there is no consistent measured entry.
For mixed-provider sessions, these fields are representative metadata, not an
attribution of every token or cost. Provider breakdowns, totals, and filters
continue to use the measured usage independently.

On agent databases stored in SQLite, usage totals count provider-reported tokens
and estimated costs as each turn is committed, including aborted, rewound or
abandoned branches, so totals reflect actual spend rather than only the active
conversation path. A session forked from another session, such as a subagent
started with `context: "fork"`, counts only its own turns: the history it copied,
and any later rewrite of that copied history, stays counted once in the source
session. Earlier versions charged a fork again for its copied history; after an
upgrade, the first full usage refresh recounts forks with intact database
transcripts once, including sessions archived in place. Deleted and cold-stored
sessions and JSONL transcripts keep their retained totals. If you downgrade and
an older version counts copied history again, upgrading again does not repeat
the one-time repair. A session
whose history was rewritten, or written by an older OpenClaw version, is
recounted from its stored transcript. Agent databases on
PostgreSQL count the turns in the stored transcript instead, so a turn removed
from the transcript no longer counts.

On SQLite agent databases, the Usage overview keeps a session's counted usage while
it is recounted and shows that totals are still updating. Deleting a session does
not remove its spend from the overview totals, its agent, its **Started by** group
or the `usage.cost` summary; it leaves the session table and the channel groups,
because the channel is not stored. An archived transcript of a session never
counts its spend a second time. A deleted session's spend is visible to the
operator who started it and to roles that see every shared session, unless it was
a draft or its visibility was never recorded; invited viewers do not see it, because a deleted session has no members.
Roles that see every shared session do not see other operators' draft sessions in
Usage.

On SQLite agent databases, the detail report's turn latency p95 (`aggregates.latency.p95Ms`
in a `sessions.usage` reply without `projection: "overview"`) is the p95 of 10,000 timed
turns from the most recently active sessions in the range: sessions newest first, each
session's newest turns first. When the range has 10,000 or fewer timed turns, it is exact.
A session selection narrows it to the selected sessions; other filters do not. With more
than one agent, the report shows the highest per-agent p95. Each session row's p95 is
exact for its turns in the range. Like spend, p95 leaves out history a fork copied from
its source session and rewritten copies of a turn.
Turns of deleted or cold-stored sessions have no transcript to read and are outside p95;
the count, average, minimum and maximum still include them. When none of a range's (or
a session row's) timed turns has a transcript, the p95 is the largest stored
per-quarter p95, as before. Turns recorded as each turn is saved store no p95, so a
range whose timed turns are all cold-stored and were recorded that way reports 0.
The Usage overview (`projection: "overview"`) reads only the usage tables, never a
transcript: its p95, for the report and for each row, is the largest stored per-quarter
p95. Daily latency entries no longer carry `p95Ms`. Agent databases on PostgreSQL keep
the stored per-quarter value.

A recorded zero-dollar cost is valid cost data. If the selected usage has no
known price, the cost total and the cost per minute under **Throughput** show
**Unpriced** instead of `$0.00`. Token throughput still appears when turn timing
is available. The **Cost** hint identifies reports that include unpriced usage.

**Started by** groups usage by the recorded session creator. Select an identity
to filter the full report, including its history and totals. Human profiles,
agents, and system-created sessions remain distinct; historical sessions without
a recorded creator appear as **Unattributed**. This attributes the whole session
to its creator, not individual turns to participants or charges to provider API
accounts. Current account settings are not used to guess historical attribution.

Selecting chart days narrows creator totals and session counts across the full
report. A session active on several selected days counts once. Text, creator,
and hour filters also cover every matching session, including sessions beyond
the visible page. The table loads 50 rows at a time; sorting and paging do not
change chart totals. Selecting sessions narrows the charts while retaining the
comparison table. JSON export loads the full matching report.

The overview uses a rebuildable usage projection maintained after committed
transcript changes. A refresh that overlaps agent database creation joins that
database's preparation before writing its projection. An empty store stays absent
until a transcript needs a rollup. Background refresh waits for 30 seconds without new usage
or an active agent turn. After five minutes of pending work, it can start in the
next idle gap without another quiet period. Overview reads return the committed
aggregates immediately and request background refresh for missing or stale sessions.
They show partial coverage until that refresh publishes progress; opening the page
does not wait for large transcripts to be scanned. Explicit session cost reads flush
pending updates within the same bounded report wait. This display batching does not delay Goal budgets or
provider billing limits. A restart or pricing change can require background backfill;
the page shows partial totals while it advances. A pricing change (a new build or
model catalog update) rescans only sessions with a turn that has no recorded cost;
sessions whose turns all recorded their cost keep their projection. Sessions without a cached
projection remain pending without waiting for transcript statistics. Background
backfill yields between completed transcripts after ten seconds of scanning or
50 transcripts, whichever comes first. One large transcript or the initial
inventory can take longer. Transcripts
remain the source of truth. Detailed reports retain exact timestamp boundaries and the recorded
order of floating-point cost additions. SQLite summary and detail reads use recorded quarter aggregates, checkpoints,
and transcript mutation facts instead of recounting transcript payloads. Complete
cost summaries and session reports remain reusable until the owning usage, transcript,
session, pricing, profile, or visibility facts change. Unchanged detail polls do not
reread stored rollups just because 30 seconds have passed. Detailed month reads use indexed
session ranges even when SQLite statistics describe an older, smaller cache.
Cold SQLite statistics are read in cancellable pages;
refresh discovery applies its batch limit before collecting those statistics.
Hot payload reads yield between pages, with physical reads paced to 16 MiB/s where
kernel accounting is available. A single oversized row can exceed a page budget.
Cold archives retain whole-archive verification, with cancellation checks between records.
After an append, background refresh also reuses the checkpoint's size and event
count and reads only the appended rows. A transcript rewrite or missing checkpoint
still requires a full recount before the new totals are published.

Background refresh budgets, result-cache eviction, and the Control UI's
context-breakdown retry backoff use elapsed time, so wall-clock corrections do not
extend the quiet period, retain idle cache entries longer, or shorten retry delays.
Report dates and recorded timestamps still follow the wall clock.

## Usage date ranges

The Gateway methods `usage.cost` and `sessions.usage` interpret date ranges in
UTC by default. In `mode: "specific"`, use a valid IANA `timeZone`, such as
`Europe/Vienna`, to follow local calendar days and daylight saving changes.
It takes precedence over the legacy `utcOffset` field.

Without a `timeZone`, a fixed `utcOffset` must be between `UTC-12:00` and
`UTC+14:00`, inclusive (for example, `UTC+5:30`). An invalid, nonblank offset
returns `INVALID_REQUEST` instead of silently using UTC. Omitting both fields
uses UTC. `usage.cost` also treats a blank offset as omitted; `sessions.usage`
requires any supplied offset to match the UTC offset format, so omit the field
instead of sending a blank value.

## Anthropic and OpenAI cost history

Subscription quota and API billing are different provider surfaces:

- Anthropic subscription/setup credentials continue to show Claude quota windows and optional extra-usage budgets. Set `ANTHROPIC_ADMIN_KEY` or `ANTHROPIC_ADMIN_API_KEY` to show organization Usage and Cost API history instead. An Anthropic provider credential beginning with `sk-ant-admin` is detected automatically.
- OpenAI ChatGPT/Codex OAuth continues to show plan, quota windows, and credit balance. Set `OPENAI_ADMIN_KEY` to show organization cost and completions-usage history instead; optionally set `OPENAI_PROJECT_ID` to scope it to one project. OpenClaw never sends inference credentials from `OPENAI_API_KEY`, provider config, or auth profiles to organization APIs because those keys may belong to custom endpoints.

Admin credentials take precedence because they provide actual organization billing. OpenClaw does not combine these provider-reported totals with its local session estimates; the two sections intentionally answer different questions.

OpenAI Admin token totals include text, audio, and images. The input breakdown
separates uncached input, cache reads, and cache writes; both 30-minute and
12-hour cache writes appear in the cache-write category. Audio and other
modality breakdowns are already included in the totals and are not added again.
See the [OpenAI Completions Usage API](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/completions).

## Default usage footer mode

`/usage off|tokens|full` sets the footer for a session and is remembered for that
session. `messages.responseUsage` seeds that mode for sessions that have not
chosen one, so the footer can be on by default without typing `/usage` each time.

Set one mode for every channel, or a per-channel map with a `default` fallback:

```jsonc
{
  "messages": {
    "responseUsage": "tokens",
    // or: { "default": "off", "discord": "full" }
  },
}
```

Accepted values: `"off"`, `"tokens"`, `"full"`, and the legacy alias `"on"` (treated as `"tokens"`).

### Three distinct session states

A session's `responseUsage` field has three representable states, each with
different semantics:

| State               | Stored value                    | Effective mode                                                        |
| ------------------- | ------------------------------- | --------------------------------------------------------------------- |
| **Unset / inherit** | `undefined` (absent)            | Falls through to `messages.responseUsage` config default, then `off`. |
| **Explicit off**    | `"off"` (stored)                | Always off, a non-off config default cannot re-enable the footer.     |
| **Explicit on**     | `"tokens"` or `"full"` (stored) | That mode, regardless of config default.                              |

### Precedence

Effective mode = session override → channel config entry → `default` → `off`.

An explicit `/usage off` is **persisted** as the literal value `"off"` in the
session, not the same as "unset." A non-off `messages.responseUsage`
default cannot turn the footer back on once the user has explicitly disabled it.

### Resetting vs. turning off

- `/usage off` forces the footer off and persists that choice. A configured
  non-off default cannot override this.
- `/usage reset` (aliases: `default`, `inherit`, `inherited`, `clear`, `unpin`) clears the session
  override. The session then **inherits** the effective config default
  (`messages.responseUsage`). If no default is configured, the footer stays off.
- A full session reset (`/reset` or `/new`) or a session rollover **preserves**
  the explicit usage-mode preference so the user's display choice survives
  session rollovers. Only `/usage reset` (and its aliases) clears the override.

### Toggle behavior

`/usage` with no arguments cycles: off → tokens → full → off. The starting point
for the cycle is the **effective** current mode (session override falling through
to the config default when unset), so the cycle always matches what
the user currently sees in the footer.

### Config

With no config the prior behavior holds (footer off until `/usage`). Use
`/usage reset` to clear a session override and re-inherit the configured default.

## Custom `/usage full` footer

`/usage tokens` renders a plain `Usage: X in / Y out` line with cache counters
when available. Missing input or output counts stay `?`; OpenClaw does not infer
the split from a total. When neither direction is reported, a known total appears
as `Usage: 1.3k total`. Cache counters remain visible even when input, output, and
total counts are unavailable. This mode never estimates cost. Only `/usage full`
renders the richer footer described below.

`/usage full` shows a built-in compact footer with model, reasoning, fast/slow,
context window, and cost when those fields are available. No template file is
required for the built-in footer.
Context windows of one million tokens or more use `m` units, such as `1.0m` or
`2.0m`; smaller windows keep `k` units, such as `200k`.

`messages.usageTemplate` is only for advanced custom layouts. The value is a
JSON file path (supports `~`) or an inline object, and it replaces the built-in
footer when valid. A file path is watched and reloaded live on change.

```json
{
  "messages": {
    "usageTemplate": "~/.openclaw/usage-footer.json"
  }
}
```

Missing or empty templates fall back to the built-in footer quietly. Unreadable
or invalid configured templates (bad JSON, or a shape with no renderable output
pieces) also fall back to the built-in footer and emit an operator warning.

Start custom templates from the built-in shape, then edit the parts you want to
change:

```jsonc
{
  "schema": "openclaw.usageBar.v1",
  "scales": {
    "braille": "⠐⡀⡄⡆⡇⣇⣧⣷⣿",
    "block": "░▏▎▍▌▋▊▉█",
    "shade": "░▒▓█",
    "moon": "🌑🌘🌗🌖🌕",
    "level": "▁▂▃▄▅▆▇█",
    "weather": ["🥶", "☁️", "🌥", "⛅️", "🌤", "☀️"],
    "plants": ["🪾", "🍂", "🌱", "☘️", "🍀", "🌿"],
    "moons6": ["🌑", "🌚", "🌘", "🌗", "🌖", "🌝"],
  },
  "aliases": {
    "models": {
      "claude-opus-4-6": "opus46",
      "claude-opus-4-8": "opus48",
      "claude-sonnet-4-6": "sonnet46",
      "claude-haiku-4-5": "haiku45",
      "gpt-5.5": "gpt5.5",
    },
    "reasoning": {
      "off": "🌑",
      "minimal": "🌚",
      "low": "🌘",
      "medium": "🌗",
      "high": "🌕",
      "xhigh": "🌝",
    },
  },
  "output": {
    "sep": "",
    "default": [
      { "text": "{model.provider}{identity.emoji|🤖}{model.display_name|alias:models}" },
      { "map": "model.is_fallback", "cases": { "true": "🔄" } },
      { "map": "model.is_override", "cases": { "true": "📌" } },
      { "when": "model.reasoning", "text": "{model.reasoning|alias:reasoning}" },
      { "map": "state.fast_mode", "cases": { "true": "⚡️", "false": "🐌" } },
      {
        "when": "context.max_tokens",
        "text": " | 📚[{context.pct_used|meter:5:braille}]{context.max_tokens|num}",
      },
      { "when": "cost.turn_usd", "text": " 💰{cost.turn_usd|fixed:4}" },
    ],
    "surfaces": {
      "discord": [
        { "text": "-# -\n" },
        { "text": "-# {model.provider}{identity.emoji|🤖}{model.display_name|alias:models}" },
        { "map": "model.is_fallback", "cases": { "true": "🔄" } },
        { "map": "model.is_override", "cases": { "true": "📌" } },
        { "when": "model.reasoning", "text": "{model.reasoning|alias:reasoning}" },
        { "map": "state.fast_mode", "cases": { "true": "⚡️", "false": "🐌" } },
        {
          "when": "context.max_tokens",
          "text": " | 📚[{context.pct_used|meter:5:braille}]{context.max_tokens|num}",
        },
        { "when": "cost.turn_usd", "text": " 💰{cost.turn_usd|fixed:4}" },
      ],
    },
  },
}
```

### Shape

```jsonc
{
  "schema": "openclaw.usageBar.v1",
  "scales": { "<name>": "low-to-high glyphs" }, // string (1 glyph/char) or array
  "aliases": { "<table>": { "<value>": "<label>" } },
  "output": {
    "sep": "", // joins surviving pieces
    "default": [/* pieces */], // fallback for any surface
    "surfaces": {
      "discord": [/* pieces */],
      "telegram": [/* pieces */],
    },
  },
}
```

Each surface is an ordered list of **pieces**; the engine renders each, drops
empties, and joins survivors with `sep`. A surface with no entry uses
`output.default`.

### Contract Paths

A piece reads values from the per-turn contract by dot-path. Absent values are
empty (so a `when` guard or a `|fallback` keeps the piece clean).

| Path                                                                                | Meaning                                                                                              |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `surface`                                                                           | channel id (`discord`/`telegram`/etc.)                                                               |
| `agentId` / `chat_type`                                                             | owning agent id / chat surface kind                                                                  |
| `model.id` / `model.display_name` / `model.provider`                                | model id / display name / provider id                                                                |
| `model.actual`, `model.resolved_ref`                                                | provider/model ref actually used for the turn                                                        |
| `model.requested`                                                                   | provider/model ref requested (before fallback)                                                       |
| `model.reasoning`                                                                   | effort (`off` through `xhigh`)                                                                       |
| `model.is_fallback` / `model.is_override`                                           | bool: fallback used / model pinned                                                                   |
| `model.override_source` / `model.auth_mode`                                         | override source label / credential mode (`oauth`, `api-key`, `token`, `mixed`, `aws-sdk`, `unknown`) |
| `state.fast_mode`                                                                   | bool: fast vs slow                                                                                   |
| `state.compactions`                                                                 | compaction count for the session                                                                     |
| `context.max_tokens` / `context.used_tokens` / `context.pct_used`                   | window budget / occupied tokens / 0-100 used                                                         |
| `usage.input_tokens` / `usage.output_tokens` / `usage.total_tokens`                 | turn aggregate                                                                                       |
| `usage.cache_read_tokens` / `usage.cache_write_tokens`                              | cache-read and cache-write tokens for the turn                                                       |
| `usage.has_tokens` / `usage.has_split_tokens` / `usage.has_total_only_tokens`       | token display guards                                                                                 |
| `usage.cache_hit_pct`                                                               | share of measured prompt tokens read from cache. Omits unmeasured calls. Empty without a sample      |
| `usage.last.input_tokens` / `usage.last.output_tokens` / `usage.last.cache_hit_pct` | final model call only (also has `cache_read_tokens`, `cache_write_tokens`, `total_tokens`)           |
| `cost.turn_usd` / `cost.available`                                                  | estimated turn cost / whether a cost table resolved                                                  |
| `timing.duration_ms`                                                                | wall-clock turn duration                                                                             |
| `identity.name` / `identity.emoji` / `identity.avatar`                              | agent identity name / emoji / avatar                                                                 |
| `session.id`                                                                        | session id                                                                                           |

(Provider rate-limit windows are **not** in this contract; there is no array-valued path today, so an `each` piece has nothing to iterate.)

### Verbs

Pipe a value through verbs left to right; a non-verb segment is the fallback.

| Verb            | Effect                                | Example                           |
| --------------- | ------------------------------------- | --------------------------------- |
| `num`           | compact count                         | `272000 -> 272k`                  |
| `fixed:N`       | N decimals (`0..100`, default 2)      | `0.0377`                          |
| `dur`           | seconds to duration                   | `14820 -> 4h07m`                  |
| `durms`         | milliseconds to duration              | `45000 -> 45s`                    |
| `pct`           | append `%`                            | `96 -> 96%`                       |
| `inv`           | `100 - x`                             | for used to remaining             |
| `alias:TABLE`   | lookup in `aliases`, echo if unlisted | `medium -> 🌗`                    |
| `meter:W:SCALE` | W-cell glyph bar over a 0-100 value   | `[⣿⣿⠐⠐⠐]` (`meter:1` = one glyph) |

Use `{timing.duration_ms|durms}` to show response time in a custom footer.

`fixed:N` accepts only a complete decimal integer from 0 through 100. Invalid
precision arguments make that interpolation empty.

`meter:W:SCALE` accepts only a complete decimal integer width from 1 through 100. Leave the width blank to use the default 5 (`meter::braille`); invalid
widths make that interpolation empty.

### Piece forms

- `{ "text": "📚 {context.max_tokens|num}" }`: literal + interpolation.
- `{ "when": "<path>", "text": "..." }`: render only if the path is truthy.
- `{ "map": "<path>", "cases": { "true": "⚡", "false": "🐌" } }`: value to glyph (a `_default` case covers unmatched values).
- `{ "each": "<array-path>", "item": "{label}" }`: iterate an array-valued path (no current contract path is an array).

### Example

```jsonc
{
  "schema": "openclaw.usageBar.v1",
  "scales": { "braille": "⠐⡀⡄⡆⡇⣇⣧⣷⣿" },
  "aliases": { "reasoning": { "medium": "🌗", "high": "🌕" } },
  "output": {
    "surfaces": {
      "discord": [
        { "text": "{model.display_name}" },
        { "when": "model.reasoning", "text": " {model.reasoning|alias:reasoning}" },
        { "map": "state.fast_mode", "cases": { "true": " ⚡", "false": " 🐌" } },
        {
          "when": "context.max_tokens",
          "text": " | 📚 [{context.pct_used|meter:5:braille}]{context.max_tokens|num}",
        },
      ],
    },
  },
}
```

renders e.g. `claude-sonnet-4-6 🌗 🐌 | 📚 [⣿⣿⣿⣿⣧]272k`.

## Providers + credentials

Usage is hidden when no usable provider usage auth can be resolved. OpenClaw
automatically discovers enabled provider plugins that declare
`contracts.usageProviders` and implement both `resolveUsageAuth` and
`fetchUsageSnapshot`; there is no separate core provider allowlist. The static
contract keeps discovery scoped without importing every provider plugin. Each
plugin owns its upstream endpoint and response mapping. The
shared snapshot keeps plan names, quota windows, balances, spend, and budgets
provider-neutral for CLI, app, and Control UI consumers.

- **Anthropic (Claude)**: OAuth tokens in auth profiles. If the OAuth token lacks
  `user:profile` scope, falls back to a `claude.ai` web session (`CLAUDE_AI_SESSION_KEY`,
  `CLAUDE_WEB_SESSION_KEY`, or a `sessionKey=` cookie in `CLAUDE_WEB_COOKIE`) when set.
  Stored setup-token profiles never call the OAuth usage endpoint: they use that web
  session, or fall back to a file-backed native Claude CLI login when configured.
  Native Claude CLI quota is polled only on demand (`/status`, `openclaw status --usage`,
  Control UI Usage) directly from Anthropic's usage endpoint and stays local. Model-scoped limits and enabled extra-usage monthly spend/budgets are included
  when Anthropic reports them. An explicit Anthropic Admin API key, or an
  auto-detected `sk-ant-admin...` provider profile, instead shows 30-day
  organization cost and Messages API history.
- **ClawRouter**: API key (`CLAWROUTER_API_KEY`). Shows a monthly budget window
  and typed USD budget when configured; otherwise shows aggregate spend and a
  request/token/cost summary.
- **DeepSeek**: API key via env/config/auth store (`DEEPSEEK_API_KEY`).
  Shows each provider-reported currency balance.
- **GitHub Copilot**: OAuth tokens in auth profiles.
- **MiniMax**: API key or MiniMax OAuth auth profile. OpenClaw treats
  `minimax`, `minimax-cn`, and `minimax-portal` as the same MiniMax quota
  surface, prefers stored MiniMax OAuth when present, and otherwise falls back
  to `MINIMAX_CODE_PLAN_KEY`, `MINIMAX_CODING_API_KEY`, or `MINIMAX_API_KEY`.
  Usage polling derives the Coding Plan host from `models.providers.minimax-portal.baseUrl`
  or `models.providers.minimax.baseUrl` when configured, and otherwise uses the
  MiniMax CN host.
  MiniMax's raw `usage_percent` / `usagePercent` fields mean **remaining**
  quota, so OpenClaw inverts them before display; count-based fields win when
  present.
  - Window labels come from provider hours/minutes fields when present, then
    fall back to the `start_time` / `end_time` span.
  - If the coding-plan endpoint returns `model_remains`, OpenClaw prefers the
    chat-model entry, derives the window label from timestamps when explicit
    `window_hours` / `window_minutes` fields are absent, and includes the model
    name in the plan label.
- **OpenAI (Codex/ChatGPT plan)**: OAuth tokens in auth profiles (`ChatGPT-Account-Id`
  header sent when an account id is present). Shows the ChatGPT plan, resettable
  Codex windows, and a credit balance when reported. Credits remain provider
  credits; OpenClaw does not label them as dollars. `OPENAI_ADMIN_KEY` adds
  30-day organization cost and completions-usage history when the key has Usage
  Dashboard access. Inference credentials are never forwarded to organization APIs.
- **OpenRouter**: API key or OAuth-backed API key (`OPENROUTER_API_KEY` or an auth
  profile). Combines the account credits endpoint with the key quota endpoint,
  so account balance/spend, key budget, and daily/weekly/monthly usage appear
  when the credential can access them. Either endpoint can enrich the snapshot
  independently. Transport failures include their underlying cause in the usage
  error shown by `openclaw status --usage --json`.
- **Venice**: API key via env/config/auth store (`VENICE_API_KEY`). Shows USD and
  DIEM balances plus DIEM epoch allocation usage when reported.
- **Xiaomi MiMo**: two separate usage surfaces. Pay-as-you-go uses an API key
  (`XIAOMI_API_KEY`); the Token Plan uses a separate key (`XIAOMI_TOKEN_PLAN_API_KEY`).
  Neither currently reports quota windows.
- **z.ai**: API key via env/config/auth store (`ZAI_API_KEY` or `Z_AI_API_KEY`).
  Shows provider-reported token periods, including weekly windows, and monthly
  tool quotas. Reset countdowns accept epoch milliseconds or date strings;
  missing or invalid resets leave the quota visible without a countdown.

## Control UI Usage page

**Usage** keeps session-derived token and estimated-cost analysis separate from
provider billing. Provider cards call `usage.status` for live plan names, quota
windows, balances, spend, and budgets; a provider failure shows on its own card
without blocking the rest of the page.

- Overview charts and totals cover every session that matches the active
  filters. The Sessions card pages 50 rows; Shift-click selects a range within
  the page.
- Filter with the provider, model, channel, or tool menus, or type
  case-insensitive `key:value` terms. Values in one category match as
  alternatives. Selecting days narrows totals to those days.
- Select **Local** or **UTC** for hourly charts and peak error hours.
- Totals count measured turns. A turn with unknown provider usage, such as a
  failed request, adds no tokens or cost but still counts as a message.
- Drag the handles in a session's timeline (or use Tab, arrow keys, and
  Home/End) to inspect an interval. Interval counts use timestamped entries in
  the loaded conversation and can be incomplete. **Open conversation** opens the
  original chat.
- If a request exceeds its time budget or archived data cannot be represented
  exactly, the page says the result is partial. Narrow the date range or select
  a session, then **Refresh**. Sessions without a committed rollup show that
  usage is still being computed.
- If a background refresh fails, committed totals stay visible with a paused
  notice for that agent scope; use **Refresh** to retry.
- Sessions CSV and JSON exports include selected sessions that match the
  filters, or all matching sessions when nothing is selected. Exports require
  complete usage data; otherwise they show an error instead of partial totals.
- Selecting a session loads its full system-prompt breakdown; the `has:context`
  filter works before you open details. **By type** shows only categorized
  tokens.

## Related

- [Token use and costs](/reference/token-use)
- [API usage and costs](/reference/api-usage-costs)
- [Prompt caching](/reference/prompt-caching)
- [Menu bar](/platforms/mac/menu-bar)
