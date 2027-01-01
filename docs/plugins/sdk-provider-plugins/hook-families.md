---
summary: "Shared replay, stream, and tool-compat family builders for provider plugins"
read_when:
  - You want one builder to wire a whole provider family
  - You need the current replay and stream family tables
  - You are going off the common pattern and need the underlying SDK interfaces
title: "Provider hook families"
sidebarTitle: "Hook families"
---

Family builders wire the common replay, stream, and tool-compat hooks for a
provider in one call. Part of the [Building provider
plugins](/plugins/sdk-provider-plugins) guide.

## Family builders

A family builder covers the usual replay, stream, and tool-compat hooks for a
type of model or transport. Spread the result into your provider:

```typescript
import { buildProviderReplayFamilyHooks } from "openclaw/plugin-sdk/provider-model-shared";
import { buildProviderStreamFamilyHooks } from "openclaw/plugin-sdk/provider-stream";
import { buildProviderToolCompatFamilyHooks } from "openclaw/plugin-sdk/provider-tools";

const GOOGLE_FAMILY_HOOKS = {
  ...buildProviderReplayFamilyHooks({ family: "google-gemini" }),
  ...buildProviderStreamFamilyHooks("google-thinking"),
  ...buildProviderToolCompatFamilyHooks("gemini"),
};

api.registerProvider({
  id: "acme-gemini-compatible",
  // ...
  ...GOOGLE_FAMILY_HOOKS,
});
```

Replay families:

| Family                      | What it wires in                                                                                                                   | Bundled examples                                    |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `openai-compatible`         | OpenAI-style replay: tool-call-id cleanup, assistant-first ordering fixes, and Gemini-turn validation where the transport needs it | `moonshot`, `ollama`, `xai`, `zai`                  |
| `anthropic-by-model`        | Claude replay policy chosen by `modelId`. Thinking-block cleanup applies only to Claude models                                     | `amazon-bedrock`                                    |
| `native-anthropic-by-model` | Same as `anthropic-by-model`, plus tool-call-id cleanup that preserves native Anthropic tool-use ids                               | `anthropic-vertex`, `clawrouter`                    |
| `google-gemini`             | Native Gemini replay with tagged reasoning output. The direct `google` provider overrides `resolveReasoningOutputMode` to `native` | `google`, `google-gemini-cli`                       |
| `passthrough-gemini`        | Thought-signature cleanup for Gemini models behind OpenAI-compatible proxies. No native Gemini replay validation                   | `openrouter`, `kilocode`, `opencode`, `opencode-go` |
| `hybrid-anthropic-openai`   | For providers that mix Anthropic-message and OpenAI-compatible models. Thinking blocks can be dropped on the Claude side only      | `minimax`                                           |

Stream families:

| Family                      | What it wires in                                                                                                                                        | Bundled examples                        |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `opencode-responses`        | Console Responses tool schemas and collision-safe tool aliases, restored in replay and results                                                          | `opencode`, some `clawrouter` routes    |
| `deepseek-v4-pro-thinking`  | DeepSeek V4 pro thinking, effort, and reasoning replay. Check the model and transport before opting in                                                  | `opencode-go`, some `clawrouter` routes |
| `google-thinking`           | Gemini thinking payload normalization                                                                                                                   | `google`, `google-gemini-cli`           |
| `kilocode-thinking`         | Kilo reasoning. Skips `kilo-auto/balanced` and models without proxy reasoning support                                                                   | `kilocode`                              |
| `moonshot-thinking`         | Moonshot on/off thinking from config and the `/think` level                                                                                             | `moonshot`                              |
| `minimax-fast-mode`         | Deprecated: MiniMax-M2.7 fast-mode rewrite; MiniMax retired M2.7                                                                                        | `minimax`, `minimax-portal`             |
| `openai-responses-defaults` | OpenAI/Codex Responses: attribution headers, `/fast`/`serviceTier`, text verbosity, native Codex web search, reasoning payloads, and context management | `openai`                                |
| `openrouter-thinking`       | OpenRouter reasoning for proxy routes. Skips `auto` and unsupported models                                                                              | `openrouter`                            |
| `tool-stream-default-on`    | `tool_stream` on unless explicitly disabled                                                                                                             | `zai`                                   |

<a id="sdk-seams-powering-the-family-builders" />

<Accordion title="SDK interfaces behind the family builders">
  Use these public helpers when a provider needs to go off the common pattern:

- `openclaw/plugin-sdk/provider-model-shared` - `ProviderReplayFamily`, `buildProviderReplayFamilyHooks(...)`, and the raw replay builders (`buildOpenAICompatibleReplayPolicy`, `buildAnthropicReplayPolicyForModel`, `buildGoogleGeminiReplayPolicy`, `buildHybridAnthropicOrOpenAIReplayPolicy`). Also exports Gemini replay helpers (`sanitizeGoogleGeminiReplayHistoryAsync`, `resolveTaggedReasoningOutputMode`) and endpoint/model helpers (`resolveProviderEndpoint`, `normalizeProviderId`, `normalizeGooglePreviewModelId`). The synchronous Gemini helper is deprecated; see [provider replay migration](/plugins/sdk-migration/how-to-migrate#await-provider-replay-metadata).
- `openclaw/plugin-sdk/provider-stream` - `ProviderStreamFamily`, `buildProviderStreamFamilyHooks(...)`, `composeProviderStreamWrappers(...)`, and these wrappers:
  - OpenAI/Codex: `createOpenAIAttributionHeadersWrapper`, `createOpenAIFastModeWrapper`, `createOpenAIServiceTierWrapper`, `createOpenAIResponsesContextManagementWrapper`, `createCodexNativeWebSearchWrapper`
  - Thinking: `createDeepSeekV4OpenAICompatibleThinkingWrapper`, `createAnthropicThinkingPrefillPayloadWrapper`
  - Tool calls and proxies: `createPlainTextToolCallCompatWrapper`, `createToolStreamWrapper`, `createOpenRouterWrapper`, `createMinimaxFastModeWrapper`
- `openclaw/plugin-sdk/provider-stream-shared` - lightweight payload and event wrappers, including `applyCompletionsAnthropicCacheControl` (Chat Completions cache markers, not native Anthropic Messages), `createOpenAICompatibleCompletionsThinkingOffWrapper`, `createPayloadPatchStreamWrapper`, `createPlainTextToolCallCompatWrapper`, `normalizeOpenAICompatibleReasoningPayload(...)`, and `setQwenChatTemplateThinking(...)`.
- The public `agent-core` SDK preserves incremental `message_end` callbacks and awaits them before starting a streamed async tool. For one assistant record per provider response, use `Agent.subscribeResponses(listener)` or the `runAgentLoop` config callback `onResponseCompleted`. These completion callbacks include the full tool-call content and text after settlement; they do not replace the pre-execution callback. With [repeat recovery](/tools/loop-detection), unfinished responses have `endTurn: false`; do not show them as the final answer. When saving complete responses, retain tool results too. The SDK orders calls before results for the next model request. Independent readers can call `restoreSplitResponses(messages)` from `openclaw/plugin-sdk/provider-stream-shared` before wire conversion, including for older fragment-based transcripts. Use its result for replay only; leave saved history unchanged and never execute historical calls again.
- `boundToolCallArgumentsForReplay(block)` from `provider-stream-shared` returns the original call, or a replay-only copy with an omission marker when its arguments exceed 1,048,576 Unicode characters. Call IDs and saved history do not change.
- `projectCopilotRequestFacts(messages, contentMode, hasImages?)` from `provider-stream-shared` returns `{ initiator, hasImages }` for Copilot transports. Use `"direct"` for direct image blocks or `"nested"` for nested provider content, including `tool_result` continuations. Pass `hasImages` if you already know it.
- `openclaw/plugin-sdk/provider-transport-runtime` - native Google wire helpers: `projectGoogleMessages(...)`, `convertGoogleTools(...)`, `requiresGoogleToolCallId(...)`, and `consumeGoogleGenerateContentStream(...)`. For managed SSE, use `replay: "managed"` and stream `profile: "managed"`. With the direct SDK, use `replay: "signed-parts"` and the default profile. Your transport owns authentication, retries, and cancellation. Stream failures throw.
- `openclaw/plugin-sdk/provider-tools` - `ProviderToolCompatFamily`, `buildProviderToolCompatFamilyHooks("deepseek" | "gemini" | "openai")`, and provider schema helpers.

For Gemini models, match the reasoning-output mode to the transport. Direct
Gemini API providers should use `native`. Text-only backends that parse a final
JSON or text response, such as Gemini CLI, can keep the tagged mode from
`google-gemini`.

`transformProviderStreamMessages(stream, transformMessage)` from
`provider-stream-shared` applies your change to partial messages, terminal
messages, and `result()`. The callback must tolerate absent message fields and
repeated visits.

`buildAssistantMessage` from `provider-transport-runtime` builds an assistant
message with your content and usage. `stripTrailingAssistantPrefillMessages(payload)`
removes trailing assistant prefill messages and keeps terminal tool calls.
</Accordion>

### Serialized Converse transport

`createConverseStreamFn` from `openclaw/plugin-sdk/provider-stream-family` runs
Bedrock Converse requests through a proxy. Its `ConverseProxyTransportFactory`
resolves one proxy endpoint and credential per request.

The `send` callback you return receives the final method, path, query, headers,
and body. It returns the complete response bytes, status, and headers. Your
callback owns the HTTP request, response size limits, and cancellation. It must
not resolve AWS credentials: proxy mode uses only the supplied bearer credential
and makes one attempt.
