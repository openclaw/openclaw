---
summary: "Usage tracking surfaces and credential requirements"
read_when:
  - You are wiring provider usage/quota surfaces
  - You need to explain usage tracking behavior or auth requirements
title: "Usage tracking"
---

OpenClaw reads usage and quota directly from each provider's usage endpoint: plan names, quota windows, balances, spend, and budgets. It never estimates provider billing. Session token counts and estimated costs are separate and come from your local session logs.

<a id="what-it-is" />

Quota windows show as `X% left`. Providers without resettable windows show a summary instead, such as a balance. Provider usage is cached for 60 seconds; set `models.usage.cacheTtlMs` to change this (`0` disables reuse).

When the current pace would use up a Claude or Codex quota window before it resets, the context ring and the provider cards also show roughly when it runs out, such as **Runs out ~1:10 PM**. The estimate is the average pace since the window opened, so heavy early use followed by a pause gives an earlier time than you'll actually reach. It appears once a tenth of the window, and at least an hour, has passed. It disappears when that time passes.

## Where it shows up

| Surface                             | Shows                                                                                                                                                                              |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/status` in chats                  | Session tokens, estimated cost (API key models only), and usage for the **current model provider** when available.                                                                 |
| `/usage off\|tokens\|full` in chats | Per-response [usage footer](#default-usage-footer-mode).                                                                                                                           |
| `/usage cost` in chats              | A local cost report. **stale** marks an older count, and **Session n/a** an unavailable one.                                                                                       |
| `openclaw status --usage`           | Full per-provider usage/quota breakdown.                                                                                                                                           |
| `openclaw models status`            | OAuth/token auth profiles with a usage summary per provider.                                                                                                                       |
| `openclaw gateway usage-cost`       | Recorded cache state and totals.                                                                                                                                                   |
| Control UI **Usage**                | Provider plan and billing cards, plus session tokens and estimated cost. See [Usage page](#control-ui-usage-page).                                                                 |
| Control UI context ring             | **Plan usage** for subscription providers: 5-hour, weekly, and model-scoped windows with reset times, plan, and extra-usage credits. API-billed sessions show `Est. cost` instead. |
| macOS menu bar                      | A "Usage" section below Context. See [Menu bar](/platforms/mac/menu-bar).                                                                                                          |

In chat channels and the TUI, the **Last 30d** total in `/usage cost` starts at midnight 29 days ago in the Gateway's local time.

## Account-scoped quotas

With admin access, expand a provider in **Models → Providers** to see each
supported account's limits or balance. After sign-in, the new account appears
automatically. Use **Refresh** to update the readings. You don't need to run
**Test access**. Read-only viewers see the provider summary.

**Limits for one account** means the provider reported a single reading.
Organization costs cover the organization. Multiple saved keys can share the
same billing account, so don't add their balances together.

In chat, `/status` looks up quota for the saved account shown under **Auth**.
Another account may have handled the last reply during failover. The **today**
line totals this session's activity across models and accounts.

The chat composer shows quota only for the session's selected auth profile. When the
account is selected automatically, unattributed, or conflicting, it shows **Quota
account unknown**. Token-cost estimates stay hidden when the session provider has a
subscription credential, even if quota data is unavailable.

In a Claude CLI chat, `/status` follows an explicit account pin, otherwise the account
recorded for the conversation. A chat on a setup token reports quota as unavailable.
Host-wide `openclaw status --usage` can still use the native login.

The `models.authStatus` response includes an optional `usage.authProfileId` that names
the saved credential behind a measurement. `usage.status` omits it.

## Control UI Usage page

**Usage** opens with the last 30 calendar days. Use **Today**, **7d**, **30d**, **90d**, **1y**, **All**, or the date inputs to change the range. Filter by provider, model, channel, tool, creator, or `key:value` terms. Filters and totals cover every matching session, not only the 50 rows loaded at a time. Exports require complete usage data. JSON exports include a versioned `context` with the date range, effective timezone, grouping, and filters.

- **Partial totals.** A report that takes longer than 15 seconds is marked partial, and its totals are incomplete. Narrow the date range or select one session, then select **Refresh**. `usage.cost` returns an unavailable error when no summary is ready in time.
- **Empty values.** **—** means a session has no usage summary yet. **Unpriced** means the usage has no known price; a recorded zero cost still shows as zero.
- **Started by** groups usage by session creator, not by turn participant or provider account. Sessions without a recorded creator appear as **Unattributed**. To compare recorded tokens for a model or provider, select it in **Started by**. If you select both, only tokens for that exact combination count. This changes the table only. If saved usage cannot establish the selected comparison, it is unavailable. Select a model across all providers to see each provider’s token count and share when at least two providers served it. If some tokens lack a recorded provider, the creator ranking stays visible without the provider breakdown. With **All models and providers** selected, expand a creator’s token total to see each recorded model’s count and share without filtering the report. This works on complete date ranges, not individual chart-day or session selections. If the model counts don’t add up to the total, no shares are shown. The page filters still match whole sessions, including sessions that switched models.
- **Mixed-provider sessions.** The `modelProvider` and `model` on a `sessions.usage` row name only one of the models used. Use the provider breakdown for attribution.

What counts toward totals depends on the agent database:

| Case                                 | SQLite                                                                                   | PostgreSQL                                   |
| ------------------------------------ | ---------------------------------------------------------------------------------------- | -------------------------------------------- |
| Aborted, rewound, or abandoned turns | Counted                                                                                  | Not counted once removed from the transcript |
| Deleted sessions                     | Stay in overview totals and `usage.cost`, but leave the session table and channel groups | Only stored transcripts count                |

On SQLite, a forked session counts only its own turns.

A deleted session's spend is visible to the operator who started it and to roles that see every shared session, unless it was a draft or its visibility was never recorded. Other operators' draft sessions never appear in Usage.

In `sessions.usage`, p95 latency is `aggregates.latency.p95Ms`, from the newest 10,000 timed turns. With more than one agent, it is the highest per-agent value. It leaves out deleted and cold-stored sessions, so a range with only those can report 0. Daily entries have no `p95Ms`. Pass `projection: "overview"` for the overview totals.

## Usage date ranges

`usage.cost` and `sessions.usage` read date ranges in UTC by default. To use local
calendar days, set `mode: "specific"` and one of these fields:

| Field                | Value                                                                                                          |
| -------------------- | -------------------------------------------------------------------------------------------------------------- |
| `timeZone`           | IANA name such as `Europe/Vienna`. Follows daylight saving changes. Takes precedence over `utcOffset`.         |
| `utcOffset` (legacy) | Fixed offset from `UTC-12:00` to `UTC+14:00`, such as `UTC+5:30`. An invalid offset returns `INVALID_REQUEST`. |

Omit `utcOffset` instead of sending a blank value.

## Anthropic and OpenAI cost history

Subscription credentials show plan quota windows. Admin credentials show organization billing instead and take precedence. They add provider-reported today, 7-day, and 30-day spend, daily trends, token totals, top models, and cost categories.

| Provider  | Admin credential                                                                                                                   |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Anthropic | `ANTHROPIC_ADMIN_KEY` or `ANTHROPIC_ADMIN_API_KEY`. A provider credential beginning with `sk-ant-admin` is detected automatically. |
| OpenAI    | `OPENAI_ADMIN_KEY` with Usage Dashboard access, and optional `OPENAI_PROJECT_ID` for one project.                                  |

OpenClaw never sends inference credentials from `OPENAI_API_KEY`, provider config, or auth profiles to organization APIs. Provider-reported totals are not combined with local session estimates.

## Default usage footer mode

`/usage off|tokens|full` sets the footer for a session and is remembered. With no
argument, `/usage` cycles off → tokens → full → off from the mode you currently see.
`messages.responseUsage` sets the mode for sessions that have not chosen one, for
every channel or per channel with a `default` fallback:

```jsonc
{
  "messages": {
    "responseUsage": "tokens",
    // or: { "default": "off", "discord": "full" }
  },
}
```

Accepted values: `"off"`, `"tokens"`, `"full"`, and the legacy alias `"on"` (treated as `"tokens"`).

<a id="config" />
<a id="toggle-behavior" />
<a id="three-distinct-session-states" />

### Precedence

Effective mode = session override → channel config entry → `default` → `off`.

| Session `responseUsage`         | Effective mode                                               |
| ------------------------------- | ------------------------------------------------------------ |
| absent (inherit)                | `messages.responseUsage` config default, then `off`          |
| `"off"` (stored)                | Always off. A config default cannot turn the footer back on. |
| `"tokens"` or `"full"` (stored) | That mode, regardless of config default                      |

<a id="resetting-vs-turning-off" />

`/usage reset` (aliases: `default`, `inherit`, `inherited`, `clear`, `unpin`) clears the
session override. `/reset`, `/new`, and session rollover keep it.

## Custom `/usage full` footer

`/usage tokens` shows `Usage: X in / Y out` with cache counters when available.
Missing counts show `?`, and a total without a split shows as `Usage: 1.3k total`. It
never estimates cost.

`/usage full` shows a built-in compact footer with model, reasoning, fast/slow,
context window, and cost when those fields are available.

For a custom layout, set `messages.usageTemplate` to a JSON file path (supports `~`) or
an inline object. It replaces the built-in footer. A file is reloaded live on change.

```json
{
  "messages": {
    "usageTemplate": "~/.openclaw/usage-footer.json"
  }
}
```

Missing or empty templates fall back to the built-in footer. Unreadable or invalid
templates do too, and emit an operator warning.

Start from the built-in shape, then edit the parts you want to change:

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
      { "when": "cost.turn_usd_lower_bound", "text": " 💰≥{cost.turn_usd_lower_bound|fixed:4}" },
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
        { "when": "cost.turn_usd_lower_bound", "text": " 💰≥{cost.turn_usd_lower_bound|fixed:4}" },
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

Each surface is an ordered list of **pieces**. Empty pieces are dropped and the rest are
joined with `sep`. A surface with no entry uses
`output.default`.

### Contract Paths

A piece reads values for the current turn by dot-path. Absent values are empty. Provider
quota windows are not available here.

| Path                                                                                | Meaning                                                                                               |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `surface`                                                                           | channel id (`discord`/`telegram`/etc.)                                                                |
| `agentId` / `chat_type`                                                             | owning agent id / chat surface kind                                                                   |
| `model.id` / `model.display_name` / `model.provider`                                | model id / display name / provider id                                                                 |
| `model.actual`, `model.resolved_ref`                                                | provider/model ref actually used for the turn                                                         |
| `model.requested`                                                                   | provider/model ref requested (before fallback)                                                        |
| `model.reasoning`                                                                   | effort (`off` through `xhigh`)                                                                        |
| `model.is_fallback` / `model.is_override`                                           | bool: fallback used / model pinned                                                                    |
| `model.override_source` / `model.auth_mode`                                         | override source label / credential mode (`oauth`, `api-key`, `token`, `mixed`, `aws-sdk`, `unknown`)  |
| `state.fast_mode`                                                                   | bool: fast vs slow                                                                                    |
| `state.compactions`                                                                 | compaction count for the session                                                                      |
| `context.max_tokens` / `context.used_tokens` / `context.pct_used`                   | window budget / occupied tokens / 0-100 used                                                          |
| `usage.input_tokens` / `usage.output_tokens` / `usage.total_tokens`                 | turn aggregate                                                                                        |
| `usage.cache_read_tokens` / `usage.cache_write_tokens`                              | cache-read and cache-write tokens for the turn                                                        |
| `usage.has_tokens` / `usage.has_split_tokens` / `usage.has_total_only_tokens`       | token display guards                                                                                  |
| `usage.cache_hit_pct`                                                               | share of measured prompt tokens read from cache. Omits unmeasured calls. Empty without a sample       |
| `usage.last.input_tokens` / `usage.last.output_tokens` / `usage.last.cache_hit_pct` | final model call only (also has `cache_read_tokens`, `cache_write_tokens`, `total_tokens`)            |
| `cost.turn_usd` / `cost.available`                                                  | estimated total / whether a total is available; use `cost.turn_usd_lower_bound` when fees are missing |
| `timing.duration_ms`                                                                | wall-clock turn duration                                                                              |
| `identity.name` / `identity.emoji` / `identity.avatar`                              | agent identity name / emoji / avatar                                                                  |
| `session.id`                                                                        | session id                                                                                            |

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

`fixed:N` and `meter:W:SCALE` accept only complete decimal integers. The meter width is
1 through 100, or blank for the default 5 (`meter::braille`). Invalid arguments make
that interpolation empty.

Use `{timing.duration_ms|durms}` to show response time.

### Piece forms

- `{ "text": "📚 {context.max_tokens|num}" }`: literal + interpolation.
- `{ "when": "<path>", "text": "..." }`: render only if the path is truthy.
- `{ "map": "<path>", "cases": { "true": "⚡", "false": "🐌" } }`: value to glyph (a `_default` case covers unmatched values).
- `{ "each": "<array-path>", "item": "{label}" }`: iterate an array-valued path.

<a id="example" />

The built-in template renders, for example, `anthropic🤖sonnet46🌗🐌 | 📚[⣿⣿⣿⣿⣧]272k 💰0.0377`.

## Providers + credentials

Usage is hidden when no usable provider usage auth can be resolved. Plugin
authors add a provider by declaring `contracts.usageProviders` and implementing
`resolveUsageAuth` and `fetchUsageSnapshot`.

| Provider                                                | Credential                                                                                                                                                                                                                                                                            | Shows                                                                                                                                        |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| **Anthropic (Claude)**                                  | OAuth tokens in auth profiles. Without the `user:profile` scope, a `claude.ai` web session (`CLAUDE_AI_SESSION_KEY`, `CLAUDE_WEB_SESSION_KEY`, or a `sessionKey=` cookie in `CLAUDE_WEB_COOKIE`). Setup-token profiles use that web session or a file-backed native Claude CLI login. | Quota windows, model-scoped limits, and extra-usage spend/budgets                                                                            |
| **ClawRouter**                                          | `CLAWROUTER_API_KEY`                                                                                                                                                                                                                                                                  | Monthly budget window and USD budget, or aggregate spend with requests/tokens/cost                                                           |
| **DeepSeek**                                            | `DEEPSEEK_API_KEY` via env/config/auth store                                                                                                                                                                                                                                          | Balance per currency                                                                                                                         |
| **GitHub Copilot**                                      | OAuth tokens in auth profiles                                                                                                                                                                                                                                                         | Quota                                                                                                                                        |
| **MiniMax** (`minimax`, `minimax-cn`, `minimax-portal`) | MiniMax OAuth profile first, then `MINIMAX_CODE_PLAN_KEY`, `MINIMAX_CODING_API_KEY`, or `MINIMAX_API_KEY`                                                                                                                                                                             | Coding Plan quota                                                                                                                            |
| **OpenAI (Codex/ChatGPT plan)**                         | OAuth tokens in auth profiles                                                                                                                                                                                                                                                         | Plan, Codex windows, and a credit balance (not dollars)                                                                                      |
| **OpenRouter**                                          | `OPENROUTER_API_KEY` or an auth profile                                                                                                                                                                                                                                               | Account balance/spend, key budget, and daily/weekly/monthly usage. `openclaw status --usage --json` includes the cause of transport failures |
| **Venice**                                              | `VENICE_API_KEY` via env/config/auth store                                                                                                                                                                                                                                            | USD and DIEM balances, plus DIEM epoch usage when reported                                                                                   |
| **Xiaomi MiMo**                                         | `XIAOMI_API_KEY` (pay-as-you-go) or `XIAOMI_TOKEN_PLAN_API_KEY` (Token Plan)                                                                                                                                                                                                          | No quota windows today                                                                                                                       |
| **z.ai**                                                | `ZAI_API_KEY` or `Z_AI_API_KEY` via env/config/auth store                                                                                                                                                                                                                             | Token periods, including weekly windows, and monthly tool quotas                                                                             |

MiniMax uses the region saved by API key setup (`minimax:global` or
`minimax:cn`) even if the last key you added changed the default region.
A custom API proxy URL still takes precedence. OAuth checks the saved token
endpoint against the portal region. Without an account route, MiniMax checks
`models.providers.minimax-portal.baseUrl`, then `models.providers.minimax.baseUrl`,
and defaults to MiniMax CN.

OpenRouter shows a single provider reading when a proxy replaces the
account key through `request.auth` or an explicit `Authorization` header.

## Related

- [Token use and costs](/reference/token-use)
- [API usage and costs](/reference/api-usage-costs)
- [Prompt caching](/reference/prompt-caching)
- [Menu bar](/platforms/mac/menu-bar)
