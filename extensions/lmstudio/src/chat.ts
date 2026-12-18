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
  resolveOpenAICompletionsResponseFormat,
  streamWithPayloadPatch,
  wrapProviderPayloadHook,
} from "openclaw/plugin-sdk/provider-stream-shared";
import { stripUnsupportedSchemaKeywords } from "openclaw/plugin-sdk/provider-tools";
import { asRecord, filterStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveLmstudioInferenceBase, resolveLmstudioServerBase } from "./provider-base-url.js";

export type LmstudioStreamOptions = NonNullable<Parameters<StreamFn>[2]> & {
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

export function resolveLmstudioReplyLimit(model: Model, requested = model.maxTokens) {
  return Math.min(requested, model.maxTokens);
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
    const modelCompat = asRecord(model.compat);
    const supportsJsonSchemaResponseFormat = modelCompat.supportsJsonSchemaResponseFormat !== false;
    const responseFormat = resolveOpenAICompletionsResponseFormat(
      streamOptions.responseFormat,
      supportsJsonSchemaResponseFormat,
    );
    if (responseFormat) {
      const compat: NonNullable<Model<"openai-completions">["compat"]> = {
        ...model.compat,
        supportsJsonSchemaResponseFormat,
      };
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
        baseUrl: resolveLmstudioInferenceBase(model.baseUrl),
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
        responseFormat,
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
    const unsupported = new Set(filterStringEntries(modelCompat.unsupportedToolSchemaKeywords));
    const messagesModel = {
      ...model,
      api: "anthropic-messages" as const,
      baseUrl: resolveLmstudioServerBase(model.baseUrl),
      compat: {
        ...(modelCompat.supportsTools === false ? { supportsTools: false } : {}),
        allowEmptySignature: true,
        supportsCacheControlOnTools: false,
        inputTokensIncludeCacheRead: true,
      },
    };
    return streamWithPayloadPatch(
      underlying,
      messagesModel,
      projectLmstudioHistory(context, messagesModel),
      {
        ...streamOptions,
        reasoning: thinkingEnabled === undefined ? undefined : thinkingEnabled ? "low" : "off",
        cacheRetention: "none",
      },
      (payload) => {
        payload.max_tokens = Math.min(
          resolveLmstudioReplyLimit(model, streamOptions.maxTokens),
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
