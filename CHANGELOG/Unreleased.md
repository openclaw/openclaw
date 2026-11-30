## Unreleased

### Changes

- Setup: `openclaw setup --baseline` no longer writes the starter workspace files (`AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, `BOOTSTRAP.md`) or runs `git init`; the agent's first conversation creates them. Scripts that edit the generated templates right after baseline setup should ship their own files instead; the first conversation keeps existing files.
- Models: OpenAI-protocol routes that accept the `strict` tool field (native OpenAI, Azure OpenAI, OpenRouter, or `compat.supportsStrictMode: true`) now send every tool with `strict: false`. Strict tools measured slower on gpt-6.2-sol (about +0.4 s per request) with no fewer invalid tool arguments. Custom endpoints that do not declare the field send tools exactly as before.

### Fixes

- vLLM: DeepSeek V4 reasoning efforts that resolve to an integer string (for example `thinkingLevelMap: { medium: "50" }`) are sent as JSON integers in `chat_template_kwargs.reasoning_effort`; the DeepSeek V4.1 template accepts integers 1 to 100 or named tiers and rejected the string.
- Memory: with no embedding provider configured, an OpenAI endpoint that has no embeddings route (404, 405, or 501) is asked once, remembered, and searched by keyword afterwards, also in later processes; later searches keep their keyword results instead of pausing. `openclaw memory status` names the refusal and the setting to change.
- Control UI: keep automation editor actions flush with the scroll area's bottom, including on narrow screens and when editing job scratch. (#172176) Thanks @brandon-julio-t!
