---
summary: "Which OpenAI capabilities OpenClaw exposes, embeddings, and spend reporting"
read_when:
  - You want to know which OpenAI capability maps to which OpenClaw surface
  - You are reconciling subscription quota against Platform API billing
  - You are pointing memory_search at OpenAI embeddings
title: "OpenAI coverage and cost"
sidebarTitle: "Coverage and cost"
---

## Usage and cost tracking

OpenClaw shows subscription quota and Platform API billing separately:

- ChatGPT/Codex sign-in shows your plan, quota windows, and credit balance.
- `OPENAI_ADMIN_KEY` shows 30 days of organization cost and usage in Control UI **Usage**, including daily spend, tokens, top models, and cost categories. It wins over the subscription view.
- `OPENAI_PROJECT_ID` limits that history to one project.

OpenClaw never sends `OPENAI_API_KEY` or your `openai` auth profile to the organization APIs. Organization cost can include API activity from other clients, so it can differ from OpenClaw's session estimates. For the permissions you need, see OpenAI's [API Usage Dashboard](https://help.openai.com/en/articles/10478918).

For Chat Completions requests to OpenAI, session cost estimates use the service tier OpenAI reports, including Fast mode set on your project.

## OpenClaw feature coverage

| OpenAI capability         | OpenClaw surface                                                                              | Status                                                          |
| ------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Chat / Responses          | `openai/<model>` model provider                                                               | Yes                                                             |
| Codex subscription models | `openai/<model>` with OpenAI OAuth                                                            | Yes                                                             |
| Legacy Codex model refs   | old Codex model refs, `codex-cli/<model>`                                                     | Repaired by doctor to `openai/<model>`                          |
| Codex app-server harness  | Codex-compatible HTTPS route with runtime unset/`auto`, or explicit `agentRuntime.id: codex`  | Yes                                                             |
| Server-side web search    | Native OpenAI Responses tool                                                                  | Yes, when web search is enabled and no other provider is pinned |
| Images                    | `image_generate`                                                                              | Yes                                                             |
| Text-to-speech            | `tts.provider: "openai"` / `tts`                                                              | Yes                                                             |
| Batch speech-to-text      | `tools.media.audio` / media understanding                                                     | Yes                                                             |
| Streaming speech-to-text  | Voice Call `streaming.provider: "openai"`                                                     | Yes                                                             |
| Realtime voice            | Voice Call `realtime.provider: "openai"` / Control UI Talk `talk.realtime.provider: "openai"` | Yes; see [auth by route](/providers/openai/voice-and-speech)    |
| Embeddings                | memory embedding provider                                                                     | Yes                                                             |

If realtime voice reports missing billing with an API key, add Platform credits at
[platform.openai.com/account/billing](https://platform.openai.com/account/billing)
for the organization that owns the key.

## Memory embeddings

OpenClaw can use OpenAI, or an OpenAI-compatible endpoint, for `memory_search` embeddings:

```json5
{
  memory: {
    search: {
      provider: "openai",
      model: "text-embedding-3-small",
    },
  },
}
```

If your endpoint needs different labels for queries and documents, set `queryInputType`
and `documentInputType` under `memory.search`. See the
[Memory configuration reference](/reference/memory-config#provider-specific-config).
