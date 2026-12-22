import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  resolveOpenAIRequestReasoning,
  streamSimple,
  type Context,
  type Model,
} from "openclaw/plugin-sdk/llm";
import type { ProviderWrapStreamFnContext } from "openclaw/plugin-sdk/plugin-entry";
import {
  createPlainTextToolCallCompatWrapper,
  streamWithPayloadPatch,
  wrapProviderPayloadHook,
} from "openclaw/plugin-sdk/provider-stream-shared";
import { stripUnsupportedSchemaKeywords } from "openclaw/plugin-sdk/provider-tools";
import { asRecord, filterStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveLmstudioServerBase } from "./models.js";

export type LmstudioStreamOptions = NonNullable<Parameters<StreamFn>[2]> & {
  // Keep provider-level adaptive intent until the binary request mapping.
  lmstudioThinkingLevel?: ProviderWrapStreamFnContext["thinkingLevel"];
};

function toCompletionsEffort(effort: string): string {
  return effort === "off" ? "none" : effort === "on" ? "high" : effort;
}

function projectLmstudioHistory(context: Context, model: Model): Context {
  return {
    ...context,
    messages: context.messages.map((message) => {
      if (
        message.role !== "assistant" ||
        message.provider !== model.provider ||
        message.model !== model.id ||
        message.api === model.api ||
        (message.api !== "openai-completions" && message.api !== "anthropic-messages")
      ) {
        return message;
      }
      // Both APIs serve the same model. Preserve separate reasoning on an API
      // switch instead of letting generic cross-model replay turn it into text.
      return {
        ...message,
        api: model.api,
        content: message.content
          .filter((block) => block.type !== "thinking" || !block.redacted)
          .map((block) =>
            block.type === "thinking"
              ? Object.assign({}, block, { thinkingSignature: undefined })
              : block,
          ),
      };
    }),
  };
}

export function createLmstudioChatStream(): StreamFn {
  const underlying = streamSimple;
  const completions = createPlainTextToolCallCompatWrapper(underlying);
  return (model, context, options?: LmstudioStreamOptions) => {
    const { lmstudioThinkingLevel, ...streamOptions } = options ?? {};
    const requestedThinking = streamOptions.reasoning ?? lmstudioThinkingLevel;
    const api = model.api;
    if (api !== "openai-completions" && api !== "anthropic-messages") {
      return underlying(model, context, streamOptions);
    }
    // Messages silently ignores response schemas. Select the enforcing transport
    // before sending anything, rather than retrying a potentially effectful turn.
    if (streamOptions.responseFormat) {
      const compat: NonNullable<Model<"openai-completions">["compat"]> = {
        ...model.compat,
        supportsJsonSchemaResponseFormat:
          asRecord(model.compat).supportsJsonSchemaResponseFormat !== false,
      };
      // Saved binary labels express intent, but Completions rejects them on the
      // wire. Translate only this request's copy, preserving authored mappings.
      compat.supportedReasoningEfforts = compat.supportedReasoningEfforts?.map(toCompletionsEffort);
      compat.reasoningEffortMap =
        compat.reasoningEffortMap &&
        Object.fromEntries(
          Object.entries(compat.reasoningEffortMap).map(([level, effort]) => [
            level,
            toCompletionsEffort(effort),
          ]),
        );
      const completionsModel = {
        ...model,
        api: "openai-completions" as const,
        compat,
        thinkingLevelMap:
          model.thinkingLevelMap &&
          Object.fromEntries(
            Object.entries(model.thinkingLevelMap).map(([level, effort]) => [
              level,
              effort === null ? null : toCompletionsEffort(effort),
            ]),
          ),
      };
      return completions(completionsModel, projectLmstudioHistory(context, completionsModel), {
        ...streamOptions,
        // Completions can look up an absent level as off. Apply the server default
        // before caller customization so both mutation and replacement take precedence.
        onPayload: wrapProviderPayloadHook(
          streamOptions.onPayload,
          (_payload, result) => result,
          (raw) => {
            if (requestedThinking !== undefined && requestedThinking !== "adaptive") {
              return;
            }
            const payload = asRecord(raw);
            const effort =
              requestedThinking === undefined
                ? undefined
                : resolveOpenAIRequestReasoning(completionsModel, requestedThinking).effort;
            if (effort === undefined) {
              delete payload.reasoning_effort;
            } else {
              payload.reasoning_effort = effort;
            }
          },
          true,
        ),
      });
    }
    const thinkingEnabled =
      requestedThinking === undefined
        ? undefined
        : resolveOpenAIRequestReasoning(model, requestedThinking).thinkingEnabled;
    const unsupported = new Set(
      filterStringEntries(asRecord(model.compat).unsupportedToolSchemaKeywords),
    );
    const messagesModel = {
      ...model,
      api: "anthropic-messages" as const,
      baseUrl: resolveLmstudioServerBase(model.baseUrl),
      compat: {
        allowEmptySignature: true,
        supportsCacheControlOnTools: false,
        // LM Studio counts cache reads inside input_tokens.
        inputTokensIncludeCacheRead: true,
      },
    };
    return streamWithPayloadPatch(
      underlying,
      messagesModel,
      projectLmstudioHistory(context, messagesModel),
      {
        ...streamOptions,
        // Shared replay and sampling must see the mapped binary mode too.
        reasoning: thinkingEnabled === undefined ? undefined : thinkingEnabled ? "low" : "off",
        cacheRetention: "none",
      },
      (payload) => {
        // Binary thinking has no separate token budget; keep the caller's output cap.
        payload.max_tokens = Math.min(
          streamOptions.maxTokens ?? model.maxTokens,
          model.maxTokens,
          typeof payload.max_tokens === "number" ? payload.max_tokens : Number.POSITIVE_INFINITY,
        );
        if (Array.isArray(payload.tools)) {
          for (const tool of payload.tools) {
            const definition = asRecord(tool);
            definition.input_schema = stripUnsupportedSchemaKeywords(
              definition.input_schema,
              unsupported,
            );
          }
        }
        if (thinkingEnabled !== undefined) {
          // LM Studio uses a binary switch; Anthropic's minimum budget must not
          // disable an explicitly enabled request with a small output cap.
          payload.thinking = thinkingEnabled
            ? { type: "enabled", budget_tokens: 1024 }
            : { type: "disabled" };
        } else {
          delete payload.thinking;
        }
      },
    );
  };
}
