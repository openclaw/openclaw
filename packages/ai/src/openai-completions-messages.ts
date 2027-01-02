import type { ContentChunk } from "@mistralai/mistralai/models/components";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionContentPart,
  ChatCompletionContentPartImage,
  ChatCompletionContentPartText,
  ChatCompletionMessageParam,
  ChatCompletionToolMessageParam,
} from "openai/resources/chat/completions.js";
import { isImageWithMediaPayload } from "./media-payload.js";
import { preparedRequestSuffix } from "./provider-options.js";
import { transformProviderMessages as transformMessages } from "./provider-transcript-transform.js";
import {
  NATIVE_HISTORICAL_TOOL_CALL,
  type ProviderContext,
  type ProviderMessage,
  type ProviderModel,
} from "./provider-types.js";
import {
  describeToolResultMediaPlaceholder,
  extractToolResultText,
  formatReplayToolCall,
  formatReplayToolResult,
  formatReplayToolResults,
} from "./providers/tool-result-text.js";
import { replayName } from "./tool-arguments-replay.js";
import {
  allowsNativeToolReplay,
  resolveCompletionsReasoningField,
  type ResolvedOpenAICompletionsCompat,
} from "./transports/openai-completions-compat.js";
import { observesStreamedReasoning } from "./transports/openai-completions-reasoning-replay.js";
import { replayCompletionsToolCall } from "./transports/openai-completions-replay.js";
import {
  isRuntimeContextMessage,
  runtimeContextContentToText,
  type PreparedSystemPrompt,
  type ThinkingContent,
  type ToolCall,
} from "./types.js";
import { sanitizeSurrogates } from "./utils/sanitize-unicode.js";
import {
  prepareSystemPrompt,
  stripSystemPromptRelocatableBoundary,
} from "./utils/system-prompt-cache-boundary.js";

type ChatCompletionContentPartVideo = {
  type: "video_url";
  video_url: { url: string };
};

export function convertMessages(
  model: ProviderModel,
  context: ProviderContext,
  compat: ResolvedOpenAICompletionsCompat,
  options: {
    cacheOptOutIndexes?: Set<number>;
    replayMistralThinking?: boolean;
    includeToolReasoningDetails?: boolean;
    googleEndpoint?: boolean;
    preserveSystemPromptCacheBoundary?: boolean;
    supportsTools?: boolean;
    strictMessageKeys?: boolean;
    declaredToolNames?: ReadonlySet<string>;
  } = {},
): ChatCompletionMessageParam[] {
  const params: ChatCompletionMessageParam[] = [];
  const nativeToolProtocol = allowsNativeToolReplay(
    options.supportsTools,
    options.strictMessageKeys,
  );
  const nativeToolCalls = new Map<string, boolean>();
  const tools = options.declaredToolNames ?? context.tools;

  const normalizeToolCallId = (id: string): string => {
    if (id.includes("|")) {
      const callId = id.slice(0, id.indexOf("|"));
      return callId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40);
    }

    if (model.provider === "openai") {
      return id.length > 40 ? truncateUtf16Safe(id, 40) : id;
    }
    return id;
  };

  const transformedMessages = transformMessages(
    context.messages,
    model,
    options.strictMessageKeys ? undefined : normalizeToolCallId,
    options.strictMessageKeys ? "recorded" : "adjacent",
  ) as ProviderMessage[];

  let prompt: PreparedSystemPrompt | undefined;
  let systemMessage: { role: "developer" | "system"; content: string } | undefined;
  if (context.systemPrompt) {
    const useDeveloperRole = model.reasoning && compat.supportsDeveloperRole;
    const role = useDeveloperRole ? "developer" : "system";
    prompt = options.preserveSystemPromptCacheBoundary
      ? undefined
      : prepareSystemPrompt(context.systemPrompt, context.preparedSystemPrompt);
    systemMessage = {
      role,
      content: prompt
        ? ""
        : sanitizeSurrogates(
            compat.cacheControlSharedSystem
              ? context.systemPrompt
              : stripSystemPromptRelocatableBoundary(context.systemPrompt),
          ),
    };
    params.push(systemMessage);
  }

  let lastRole: string | null = null;

  for (let i = 0; i < transformedMessages.length; i++) {
    const msg = transformedMessages[i];
    if (!msg) {
      continue;
    }
    if (
      compat.requiresAssistantAfterToolResult &&
      lastRole === "toolResult" &&
      msg.role === "user"
    ) {
      params.push({ role: "assistant", content: "I have processed the tool results." });
    }

    if (isRuntimeContextMessage(msg)) {
      params.push({
        role: compat.supportsDeveloperRole ? "developer" : "user",
        content: sanitizeSurrogates(runtimeContextContentToText(msg.content)),
      });
      if (msg.cacheCheckpoint === false) {
        options.cacheOptOutIndexes?.add(params.length - 1);
      }
    } else if (msg.role === "user") {
      let userParam: ChatCompletionMessageParam;
      if (typeof msg.content === "string") {
        userParam = {
          role: "user",
          content: sanitizeSurrogates(msg.content),
        };
      } else {
        const content: Array<ChatCompletionContentPart | ChatCompletionContentPartVideo> =
          msg.content.map((item) => {
            if (item.type === "text") {
              return {
                type: "text",
                text: sanitizeSurrogates(item.text),
              } satisfies ChatCompletionContentPartText;
            }
            if (item.type === "audio") {
              return {
                type: "input_audio",
                input_audio: {
                  data: item.data,
                  format: item.mimeType === "audio/wav" ? "wav" : "mp3",
                },
              } satisfies ChatCompletionContentPart;
            }
            if (item.type === "video") {
              return {
                type: "video_url",
                video_url: { url: `data:${item.mimeType};base64,${item.data}` },
              } satisfies ChatCompletionContentPartVideo;
            }
            return {
              type: "image_url",
              image_url: { url: `data:${item.mimeType};base64,${item.data}` },
            } satisfies ChatCompletionContentPartImage;
          });
        if (content.length === 0) {
          continue;
        }
        userParam = { role: "user", content } as ChatCompletionMessageParam;
      }
      if (msg.cacheCheckpoint === false) {
        options.cacheOptOutIndexes?.add(params.length);
      }
      params.push(userParam);
    } else if (msg.role === "assistant") {
      const assistantMsg: ChatCompletionAssistantMessageParam = {
        role: "assistant",
        content: compat.requiresAssistantAfterToolResult ? "" : null,
      };

      const assistantTexts: string[] = [];
      const mistralContent: ContentChunk[] | undefined =
        options.replayMistralThinking &&
        model.reasoning &&
        !compat.requiresThinkingAsText &&
        msg.provider === model.provider &&
        msg.api === model.api &&
        msg.model === model.id
          ? []
          : undefined;
      const appendText = (text: string) => {
        assistantTexts.push(text);
        mistralContent?.push({ type: "text", text });
      };
      const nonEmptyThinkingBlocks: ThinkingContent[] = [];
      let replaySignature: string | undefined;
      const toolCalls: ToolCall[] = [];
      msg.content.forEach((block) => {
        if (block.type === "text" && block.text.trim().length > 0) {
          appendText(sanitizeSurrogates(block.text));
        } else if (block.type === "thinking") {
          replaySignature ??= block.thinkingSignature;
          if (block.thinking.trim().length > 0) {
            nonEmptyThinkingBlocks.push(block);
            if (!block.redacted && !block.thinkingSignature) {
              mistralContent?.push({
                type: "thinking",
                thinking: [{ type: "text", text: sanitizeSurrogates(block.thinking) }],
              });
            }
          }
        } else if (block.type === "toolCall") {
          const native =
            !options.declaredToolNames ||
            options.declaredToolNames.has(block.name) ||
            Reflect.get(block, NATIVE_HISTORICAL_TOOL_CALL) === true;
          nativeToolCalls.set(block.id, native);
          if (nativeToolProtocol && native) {
            const name = replayName(block.name, tools);
            toolCalls.push(name === block.name ? block : { ...block, name });
          } else {
            appendText(formatReplayToolCall(block));
          }
        }
      });
      if (mistralContent?.some((part) => part.type === "thinking")) {
        Object.assign(assistantMsg, { content: mistralContent });
      } else if (nonEmptyThinkingBlocks.length > 0 && compat.requiresThinkingAsText) {
        const thinkingText = nonEmptyThinkingBlocks
          .map((block) => sanitizeSurrogates(block.thinking))
          .join("\n\n");
        assistantMsg.content = [
          { type: "text", text: thinkingText },
          ...assistantTexts.map((text): ChatCompletionContentPartText => ({
            type: "text",
            text,
          })),
        ];
      } else {
        const assistantText = assistantTexts.join("\n");
        if (assistantText.length > 0) {
          assistantMsg.content = assistantText;
        }
        const opaque = readReasoningOpaqueSignature(replaySignature);
        if (opaque) {
          Object.assign(assistantMsg, { reasoning_opaque: opaque.reasoning_opaque });
        }
        if (nonEmptyThinkingBlocks.length > 0) {
          const replayField = (field: string | undefined) =>
            resolveCompletionsReasoningField(model.provider, field);
          const signature = replayField(
            opaque ? opaque.field : nonEmptyThinkingBlocks.at(0)?.thinkingSignature,
          );
          const observed = observesStreamedReasoning(model);
          const thinking = msg.content.filter((block) => block.type === "thinking");
          const fieldOf = (block: ThinkingContent) =>
            replayField(
              readReasoningOpaqueSignature(block.thinkingSignature)?.field ??
                block.thinkingSignature,
            );
          const fields = observed ? [...new Set(thinking.map(fieldOf))] : [signature];
          for (const field of fields) {
            const value = observed
              ? thinking
                  .filter((block) => fieldOf(block) === field)
                  .map((block) => block.thinking)
                  .join("")
              : nonEmptyThinkingBlocks.map((block) => block.thinking).join("\n");
            if (field && (!observed || value.trim())) {
              (assistantMsg as typeof assistantMsg & Record<string, unknown>)[field] = value;
            }
          }
        }
      }

      if (toolCalls.length > 0) {
        const sameRoute =
          msg.api === model.api && msg.provider === model.provider && msg.model === model.id;
        const google = model.provider === "google" || options.googleEndpoint === true;
        assistantMsg.tool_calls = toolCalls.map((toolCall) =>
          replayCompletionsToolCall(toolCall, model, google, sameRoute),
        );
        if (options.includeToolReasoningDetails !== false) {
          const reasoningDetails = toolCalls.flatMap((toolCall) => {
            const signature = toolCall.thoughtSignature;
            if (!signature || toolCall.thoughtSignatureFormat) {
              return [];
            }
            try {
              const parsed: unknown = JSON.parse(signature);
              return parsed ? [parsed] : [];
            } catch {
              return [];
            }
          });
          if (reasoningDetails.length > 0) {
            Object.assign(assistantMsg, { reasoning_details: reasoningDetails });
          }
        }
      }
      if (
        compat.requiresReasoningContentOnAssistantMessages &&
        model.reasoning &&
        (assistantMsg as { reasoning_content?: string }).reasoning_content === undefined
      ) {
        (assistantMsg as { reasoning_content?: string }).reasoning_content = "";
      }
      const content = assistantMsg.content;
      const hasContent = content !== null && content !== undefined && content.length > 0;
      if (!hasContent && !assistantMsg.tool_calls) {
        continue;
      }
      params.push(assistantMsg);
    } else if (msg.role === "toolResult") {
      const imageContentParts: Array<
        ChatCompletionContentPartText | { type: "image_url"; image_url: { url: string } }
      > = [];
      const textResults: string[] = [];
      let hasNativeResults = false;
      let j = i;

      while (j < transformedMessages.length) {
        const toolMsg = transformedMessages.at(j);
        if (toolMsg?.role !== "toolResult") {
          break;
        }

        const textResult = extractToolResultText(toolMsg.content);
        const mediaPlaceholder = describeToolResultMediaPlaceholder(toolMsg.content);
        const images = toolMsg.content.filter(isImageWithMediaPayload);
        const content = textResult.trim() ? textResult : (mediaPlaceholder ?? "(no output)");
        const normalizedId = normalizeToolCallId(toolMsg.toolCallId);
        const isNativeResult =
          nativeToolCalls.get(toolMsg.toolCallId) ??
          nativeToolCalls.get(normalizedId) ??
          (preparedRequestSuffix.hasToolCall(context, toolMsg.toolCallId) ||
            preparedRequestSuffix.hasToolCall(context, normalizedId));
        if (nativeToolProtocol && isNativeResult) {
          hasNativeResults = true;
          const toolResultMsg: ChatCompletionToolMessageParam = {
            role: "tool",
            content,
            tool_call_id: preparedRequestSuffix.has(context)
              ? preparedRequestSuffix.toolCallId(context, toolMsg.toolCallId, normalizedId)
              : toolMsg.toolCallId,
          };
          if (compat.requiresToolResultName && toolMsg.toolName) {
            const name = replayName(toolMsg.toolName, tools);
            (toolResultMsg as typeof toolResultMsg & { name?: string }).name = name;
          }
          params.push(toolResultMsg);
        } else {
          const missing =
            options.strictMessageKeys &&
            toolMsg.isError &&
            asOptionalObjectRecord(toolMsg.details)?.openclawSyntheticMissingToolResult === true;
          textResults.push(
            formatReplayToolResult(toolMsg.toolCallId, toolMsg.toolName, content, missing),
          );
        }

        if (images.length > 0 && model.input.includes("image")) {
          const boundedToolName = sanitizeSurrogates(truncateUtf16Safe(toolMsg.toolName ?? "", 64));
          imageContentParts.push({
            type: "text",
            text: `Image(s) from tool result #${j - i + 1}${boundedToolName ? ` (${boundedToolName})` : ""}:`,
          });
          for (const block of images) {
            imageContentParts.push({
              type: "image_url",
              image_url: { url: `data:${block.mimeType};base64,${block.data}` },
            });
          }
        }
        j += 1;
      }

      i = j - 1;
      if (textResults.length > 0 || imageContentParts.length > 0) {
        if (hasNativeResults && compat.requiresAssistantAfterToolResult) {
          params.push({ role: "assistant", content: "I have processed the tool results." });
        }
        const text = textResults.length ? formatReplayToolResults(textResults) : undefined;
        if (imageContentParts.length > 0) {
          params.push({
            role: "user",
            content: text ? [{ type: "text", text }, ...imageContentParts] : imageContentParts,
          });
        } else if (text) {
          params.push({ role: "user", content: text });
        }
        lastRole = "user";
      } else {
        lastRole = "toolResult";
      }
      continue;
    }

    lastRole = msg.role;
  }

  if (prompt && systemMessage) {
    const relocation = prompt.relocation;
    const parts =
      relocation === undefined ? prepareSystemPrompt(prompt.text).relocation : relocation;
    if (parts) {
      const { relocatable: text, remainingPrompt } = parts;
      for (let index = 1; index < params.length; index++) {
        const param = params[index];
        if (param?.role !== "user") {
          continue;
        }
        param.content =
          typeof param.content === "string"
            ? `${param.content}\n\n${text}`
            : [...param.content, { type: "text", text }];
        systemMessage.content = remainingPrompt;
        options.cacheOptOutIndexes?.add(index);
        return params;
      }
    }
    systemMessage.content = prompt.instructions;
  }

  return params;
}

function readReasoningOpaqueSignature(
  signature: string | undefined,
): { reasoning_opaque: string; field?: string } | undefined {
  if (!signature?.startsWith('{"reasoning_opaque":')) {
    return undefined;
  }
  try {
    const parsed = asOptionalObjectRecord(JSON.parse(signature));
    return typeof parsed?.reasoning_opaque === "string" && parsed.reasoning_opaque
      ? {
          reasoning_opaque: parsed.reasoning_opaque,
          ...(typeof parsed.field === "string" ? { field: parsed.field } : {}),
        }
      : undefined;
  } catch {
    return undefined;
  }
}
