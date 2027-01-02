## Unreleased

### Changes

- Control UI: show a dismissible Inbox notice in the last day of a Google AI Ultra plan sign-in, with a link to sign in again in Models. Dismissals stay saved for that sign-in after reloading.
- Setup: `openclaw setup --baseline` no longer writes the starter workspace files (`AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, `BOOTSTRAP.md`) or runs `git init`; the agent's first conversation creates them. Scripts that edit the generated templates right after baseline setup should ship their own files instead; the first conversation keeps existing files.
- Models: OpenAI-protocol routes that accept the `strict` tool field (native OpenAI, Azure OpenAI, OpenRouter, or `compat.supportsStrictMode: true`) now send every tool with `strict: false`. Strict tools measured slower on gpt-6.2-sol (about +0.4 s per request) with no fewer invalid tool arguments. Custom endpoints that do not declare the field send tools exactly as before.
- Using `event.messages` or `event.historyMessages` as the entire chat is deprecated. Both fields remain available. Use `ctx.history.readPage()` during an active chat when available. After a reset, `ctx.endedTranscript.readTail()` in `session_end` returns recent messages only.

### Fixes

- Google: `google/gemini-4-neon` and `google/gemini-4-carbon` run with a Gemini API key again. Since 2026.12.1, a run with only a Gemini API key stopped before the request with "This model route requires a subscription account, but this run requires an API key." With both a Google AI Ultra plan sign-in and a key, OpenClaw still uses the plan and does not move a plan turn to the key unless an explicit auth order allows it.
- Google: usage reports price Gemini API key requests on `google/gemini-4-neon` ($3 input, $15 output, $0.15 cached input per million tokens) and `google/gemini-4-carbon` ($4, $20, $0.20) at Google's Standard paid-tier rates instead of $0. Google AI Ultra plan requests still cost $0.
- Models: every config write that moves a configured model to another billing route now writes a "Billing route changed" line to the log, for example an `agents.update` model change that moves an agent from a plan sign-in to a metered API key. Before, only `config.set`, `config.patch` and `config.apply` reported it. Changes that only touch saved credentials or per-agent auth order are still not compared. (#197368)
- Google: with only a Google AI Ultra plan sign-in, `openclaw models list`, the Control UI model picker and `/model` show models outside the plan as needing a Gemini API key instead of available, and OpenClaw no longer sends them with the plan sign-in. With both a plan and a Gemini API key, routing is unchanged. A model ref with a thinking-level suffix, such as `google/gemini-4-neon-medium`, now fails before the request and names the base model and thinking setting to use instead.
- Memory: with no embedding provider configured, an OpenAI endpoint that has no embeddings route (404, 405, or 501) is asked once, remembered, and searched by keyword afterwards, also in later processes; later searches keep their keyword results instead of pausing. `openclaw memory status` names the refusal and the setting to change.
- Control UI: keep automation editor actions flush with the scroll area's bottom, including on narrow screens and when editing job scratch. (#172176) Thanks @brandon-julio-t!
