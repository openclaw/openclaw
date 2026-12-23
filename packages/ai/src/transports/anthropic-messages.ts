import type {
  ContentBlockParam,
  MessageCreateParamsStreaming,
  MessageParam,
  ImageBlockParam,
  TextBlockParam,
  ToolResultBlockParam,
} from "@anthropic-ai/sdk/resources/messages.js";
import {
  supportsClaudeInHistorySystemMessages,
  type Context,
  type Model,
  type ToolResultMessage,
} from "@openclaw/llm-core";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { getAiTransportHost } from "../host.js";
import {
  createAnthropicInlineImageBudget,
  normalizeAnthropicInlineContent,
  resolveAnthropicImageMediaType,
  type AnthropicInlineImageBudget,
} from "../internal/anthropic-inline-images.js";
import { isImageWithMediaPayload } from "../media-payload.js";
import { preparedRequestSuffix } from "../provider-options.js";
import type { AnthropicOptions, AnthropicThinkingDisplay } from "../provider-options.js";
import { transformProviderMessages } from "../provider-transcript-transform.js";
import {
  applyClaudeRequestContract,
  requiresClaudeAdaptiveThinking,
  requiresClaudeBetweenToolsThinking,
  resolveAnthropicThinkingEffort,
  resolveClaudeSonnet55ModelIdentity,
  resolveClaudeHaiku55ModelIdentity,
  supportsClaudeAdaptiveThinking,
  supportsClaudeNativeXhighEffort,
} from "../providers/anthropic-model-contract.js";
import { readAnthropicProgressUpdateSignature } from "../providers/anthropic-progress-update.js";
import { ANTHROPIC_SERVER_SIDE_FALLBACKS } from "../providers/anthropic-server-fallback.js";
import {
  applyAnthropicThinkingBindingControls,
  ANTHROPIC_OMITTED_REASONING_TEXT,
  findActiveAnthropicToolTurnAssistantIndex,
} from "../providers/anthropic-thinking-replay.js";
import {
  normalizeAnthropicToolCallId,
  toClaudeCodeToolName,
  normalizeAnthropicToolChoice,
  reconcileAnthropicToolChoice,
  projectAnthropicTools,
  type AnthropicToolProjection,
} from "../providers/anthropic-tool-projection.js";
import {
  describeToolResultMediaPlaceholder,
  extractToolResultBlockText,
  extractToolResultText,
  formatReplayToolCall,
  formatReplayToolResult,
  formatReplayToolResults,
} from "../providers/tool-result-text.js";
import { STREAM_ERROR_FALLBACK_TEXT } from "../replay-turn-classification.js";
import { projectLegacyRuntimeContextMessage } from "../transcript-transform.js";
import { resolveAnthropicMessagesUrl } from "./anthropic-endpoint.js";
import {
  applyAnthropicContextManagementToRequest,
  applyAnthropicRequestCacheControl,
  buildAnthropicSystemBlocks,
  isDirectAnthropicModel,
  resolveAnthropicRequestBetaHeader,
  resolveAnthropicRequestCache,
} from "./anthropic-payload-policy.js";
import { applyAnthropicPayloadHook } from "./anthropic-request-body.js";
import {
  pendingSearchUses,
  restorePausedSearchReplay,
  restoreSearchReplay,
} from "./anthropic-search-replay.js";
import { resolveAnthropicMessagesMaxTokens } from "./anthropic-transport-options.js";
import { resolveProviderEndpoint } from "./host-policy.js";
import {
  coerceTransportToolCallArguments,
  sanitizeTransportPayloadText,
} from "./transport-stream-shared.js";

type AnthropicReplayBlock =
  | ContentBlockParam
  | {
      type: "redacted_thinking";
      data?: string;
    };

type AnthropicWireMessage = {
  role: "user" | "assistant" | "system";
  content: string | AnthropicReplayBlock[];
  reasoning_content?: string;
};

function omitUnpairedSearchUses(
  messages: AnthropicWireMessage[],
  from: number,
  cacheOptOut: Set<number>,
  only?: ReadonlySet<string>,
): void {
  const pending = pendingSearchUses(messages, from);
  if (only) {
    for (const id of pending.keys()) {
      if (!only.has(id)) {
        pending.delete(id);
      }
    }
  }
  if (!pending.size) {
    return;
  }
  let write = from;
  for (let i = from; i < messages.length; i++) {
    let message = messages[i];
    if (!message) {
      continue;
    }
    const optedOut = cacheOptOut.delete(i);
    if (message.role === "assistant" && Array.isArray(message.content)) {
      const content = message.content.filter(
        (block) =>
          block.type !== "server_tool_use" ||
          block.name !== "web_search" ||
          pending.get(block.id) !== i,
      );
      if (!content.length) {
        continue;
      }
      if (content.length !== message.content.length) {
        message = { ...message, content };
      }
    }
    messages[write] = message;
    if (optedOut) {
      cacheOptOut.add(write);
    }
    write++;
  }
  messages.length = write;
}

type AnthropicMessageProjection = {
  key: string;
  completedWithoutReplay?: readonly string[];
  followingSources: Context["messages"];
  message: AnthropicWireMessage | undefined;
};

const anthropicMessageProjections = new WeakMap<
  Context["messages"][number],
  AnthropicMessageProjection[]
>();

const NON_VISION_USER_IMAGE_PLACEHOLDER = "(image omitted: model does not support images)";

async function convertContentBlocks(
  content: Readonly<ToolResultMessage["content"]>,
  model: { input: readonly string[] },
  imageBudget: AnthropicInlineImageBudget,
  profile: "provider" | "transport",
  isError: boolean,
) {
  const mediaPlaceholder = describeToolResultMediaPlaceholder(content);
  const hasImages =
    (profile === "provider" || model.input.includes("image")) &&
    content.some(isImageWithMediaPayload);
  if (!hasImages) {
    const text = extractToolResultText(content);
    return {
      content: text.trim()
        ? text
        : (mediaPlaceholder ??
          (profile === "transport" ? "(no output)" : isError ? "[tool error with no output]" : "")),
    };
  }
  const blocks: Array<TextBlockParam | ImageBlockParam> = [];
  const deferredImages: ImageBlockParam[] = [];
  for (const block of content) {
    if (!asOptionalObjectRecord(block)) {
      continue;
    }
    const blockText = extractToolResultBlockText(block);
    if (blockText && (!isError || blockText.trim())) {
      blocks.push({ type: "text", text: blockText });
    }
    if (!isImageWithMediaPayload(block)) {
      continue;
    }
    const [normalizedImage] = await normalizeAnthropicInlineContent(
      [
        typeof block.mimeType === "string"
          ? block
          : { ...block, mimeType: profile === "provider" ? "image/jpeg" : "image/png" },
      ],
      imageBudget,
    );
    if (normalizedImage?.type !== "image") {
      continue;
    }
    const image: ImageBlockParam = {
      type: "image",
      source: {
        type: "base64",
        media_type: resolveAnthropicImageMediaType(normalizedImage.mimeType),
        data: normalizedImage.data,
      },
    };
    if (isError) {
      deferredImages.push(image);
      blocks.push({ type: "text", text: "(image attached after the tool results)" });
    } else {
      blocks.push(image);
    }
  }
  if (!blocks.some((block) => block.type === "text")) {
    blocks.unshift({ type: "text", text: mediaPlaceholder ?? "(see attached image)" });
  }
  return { content: blocks, deferredImages };
}

export async function buildAnthropicRequest(
  model: Model<"anthropic-messages">,
  context: Context,
  options: (AnthropicOptions & { authProfileId?: string }) | undefined,
  profile: "provider" | "transport",
  isOAuthToken: boolean,
  serverSideFallback: boolean,
  claudeCodeVersion?: string,
) {
  const managed = profile === "transport";
  const maxTokens = managed
    ? resolveAnthropicMessagesMaxTokens({
        modelContextWindow: model.contextWindow,
        modelMaxTokens: model.maxTokens,
        requestedMaxTokens: options?.maxTokens,
      })
    : (options?.maxTokens ?? model.maxTokens);
  if (managed && maxTokens === undefined) {
    throw new Error(
      `Anthropic Messages transport requires a positive maxTokens value for ${model.provider}/${model.id}`,
    );
  }
  const { cacheControl, supportsCacheControlOnTools } = resolveAnthropicRequestCache(
    model,
    options,
    profile,
  );
  const system = buildAnthropicSystemBlocks(
    context.systemPrompt,
    isOAuthToken,
    cacheControl,
    claudeCodeVersion,
    context.preparedSystemPrompt,
  );
  let toolProjection: AnthropicToolProjection | undefined;
  let eagerToolInputStreaming = false;
  const supportsTools = model.compat?.supportsTools !== false;
  if (supportsTools && context.tools) {
    const tools = context.tools;
    eagerToolInputStreaming =
      !managed && (model.compat?.supportsEagerToolInputStreaming ?? model.provider !== "fireworks");
    toolProjection = projectAnthropicTools(tools, (name) =>
      isOAuthToken ? toClaudeCodeToolName(name) : name,
    );
  }
  const cacheBreakpointOptOutMessageIndexes = new Set<number>();
  const transformed = managed
    ? getAiTransportHost().transformTransportMessages(
        context.messages,
        model,
        normalizeAnthropicToolCallId,
        { preserveUnframedToolResults: preparedRequestSuffix.has(context) },
      )
    : transformProviderMessages(context.messages, model, normalizeAnthropicToolCallId);
  const allowReasoningContentReplay =
    managed && resolveProviderEndpoint(model).endpointClass === "xiaomi-native";
  const allowEmptySignature = model.compat?.allowEmptySignature;
  const replayThinkingEnabled =
    requiresClaudeAdaptiveThinking(model) || options?.thinkingEnabled === true;
  const messages: AnthropicWireMessage[] = [];
  const appendMessage = (message: AnthropicWireMessage) => {
    if (message.role === "system" && (!messages.length || messages.at(-1)?.role === "assistant")) {
      messages.push({ role: "user", content: "." });
    }
    if (message.role === "user" && messages.at(-1)?.role === "system") {
      messages.push({
        role: "assistant",
        content: [{ type: "text", text: STREAM_ERROR_FALLBACK_TEXT }],
      });
    }
    messages.push(message);
  };
  const inHistorySystemUpdates =
    !isOAuthToken && isDirectAnthropicModel(model) && supportsClaudeInHistorySystemMessages(model);
  const imageBudget = createAnthropicInlineImageBudget();
  const pausedSearches = new Map<number, NonNullable<ReturnType<typeof restoreSearchReplay>>>();
  if (supportsTools && !replayThinkingEnabled) {
    for (let i = transformed.length - 1; i >= 0; i--) {
      const paused = restorePausedSearchReplay(transformed[i], model, options);
      if (!paused) {
        break;
      }
      pausedSearches.set(i, paused);
    }
  }
  const activeToolTurnAssistantIndex =
    !supportsTools || replayThinkingEnabled || pausedSearches.size > 0
      ? -1
      : findActiveAnthropicToolTurnAssistantIndex(transformed);
  const activeThinking = (index: number) =>
    index === activeToolTurnAssistantIndex || pausedSearches.has(index);
  const convertMessage = async (
    msg: Context["messages"][number],
    i: number,
    end: number,
    search: ReturnType<typeof restoreSearchReplay>,
  ): Promise<AnthropicWireMessage | undefined> => {
    if (msg.role === "user") {
      const projected = projectLegacyRuntimeContextMessage(msg);
      const operatorMessage = inHistorySystemUpdates ? projected.operatorMessage : undefined;
      const sourceContent = projected.content;
      let content: AnthropicWireMessage["content"];
      if (typeof sourceContent === "string") {
        if (sourceContent.trim().length === 0) {
          return undefined;
        }
        content = sanitizeTransportPayloadText(sourceContent);
      } else {
        const normalizedContent =
          !managed || model.input.includes("image")
            ? await normalizeAnthropicInlineContent(sourceContent, imageBudget)
            : sourceContent.map((item) =>
                item.type === "image"
                  ? { type: "text" as const, text: NON_VISION_USER_IMAGE_PLACEHOLDER }
                  : item,
              );
        const blocks: Array<TextBlockParam | ImageBlockParam> = normalizedContent.map((item) =>
          item.type === "text"
            ? {
                type: "text",
                text: sanitizeTransportPayloadText(item.text),
              }
            : {
                type: "image",
                source: {
                  type: "base64",
                  media_type: resolveAnthropicImageMediaType(item.mimeType),
                  data: item.data,
                },
              },
        );
        content = blocks.filter((block) =>
          block.type === "text"
            ? block.text.trim().length > 0
            : !managed || model.input.includes("image"),
        );
        if (content.length === 0) {
          return undefined;
        }
      }
      return {
        role: operatorMessage ? "system" : "user",
        content: operatorMessage
          ? typeof content === "string"
            ? [{ type: "text", text: content }]
            : content.filter((block) => block.type === "text")
          : content,
      };
    }
    if (msg.role === "assistant") {
      const blocks: AnthropicReplayBlock[] = [];
      const reasoningContent: string[] = [];
      let omittedThinking = false;
      for (const [index, block] of msg.content.entries()) {
        const before = search?.before.get(index);
        if (before) {
          blocks.push(...before);
        }
        const cited = search?.text.get(index);
        if (cited) {
          blocks.push(cited);
          continue;
        }
        if (block.type === "text") {
          const progressUpdateSignature = readAnthropicProgressUpdateSignature(block.textSignature);
          if (progressUpdateSignature && (replayThinkingEnabled || activeThinking(i))) {
            blocks.push({
              type: "thinking",
              thinking: block.text,
              signature: progressUpdateSignature,
            });
          } else if (block.text.trim().length > 0) {
            blocks.push({
              type: "text",
              text: sanitizeTransportPayloadText(block.text),
            });
          }
          continue;
        }
        if (block.type === "thinking") {
          const thinkingSignature = block.thinkingSignature?.trim();
          const isReasoningContent = thinkingSignature === "reasoning_content";
          if (!replayThinkingEnabled && !activeThinking(i) && (!managed || !isReasoningContent)) {
            omittedThinking = true;
            continue;
          }
          if (block.redacted) {
            if (!managed && !block.thinkingSignature) {
              throw new Error("redacted thinking block is missing its opaque signature");
            }
            blocks.push({
              type: "redacted_thinking",
              data: block.thinkingSignature,
            });
            continue;
          }
          const hasNativeThinkingSignature = Boolean(thinkingSignature) && !isReasoningContent;
          if (block.thinking.trim().length === 0 && !hasNativeThinkingSignature) {
            continue;
          }
          if (!thinkingSignature && !allowEmptySignature) {
            blocks.push({
              type: "text",
              text: sanitizeTransportPayloadText(block.thinking),
            });
          } else if (!isReasoningContent || allowReasoningContentReplay) {
            const thinking = isReasoningContent
              ? sanitizeTransportPayloadText(block.thinking)
              : block.thinking;
            blocks.push({ type: "thinking", thinking, signature: thinkingSignature ?? "" });
            if (isReasoningContent) {
              reasoningContent.push(thinking);
            }
          }
          continue;
        }
        if (block.type === "toolCall") {
          if (!supportsTools) {
            blocks.push({ type: "text", text: formatReplayToolCall(block) });
            continue;
          }
          blocks.push({
            type: "tool_use",
            id: block.id,
            name: isOAuthToken ? toClaudeCodeToolName(block.name) : block.name,
            input: managed
              ? coerceTransportToolCallArguments(block.arguments)
              : (block.arguments ?? {}),
          });
        }
      }
      const tail = search?.before.get(msg.content.length);
      if (tail) {
        blocks.push(...tail);
      }
      if (blocks.length === 0 && omittedThinking) {
        blocks.push({ type: "text", text: ANTHROPIC_OMITTED_REASONING_TEXT });
      }
      if (blocks.length > 0) {
        const assistantMsg: AnthropicWireMessage = { role: "assistant", content: blocks };
        if (reasoningContent.length > 0) {
          assistantMsg.reasoning_content = reasoningContent.join("\n");
        } else if (allowReasoningContentReplay) {
          blocks.unshift({
            type: "thinking",
            thinking: "",
            signature: "reasoning_content",
          });
        }
        return assistantMsg;
      }
      return undefined;
    }
    if (msg.role === "toolResult") {
      const toolResults: ToolResultBlockParam[] = [];
      const textResults: string[] = [];
      const trailingImages: Array<TextBlockParam | ImageBlockParam> = [];
      for (let j = i; j < end; j++) {
        const nextMsg = transformed.at(j);
        if (nextMsg?.role !== "toolResult") {
          break;
        }
        const toolUseId = preparedRequestSuffix.has(context)
          ? preparedRequestSuffix.toolCallId(
              context,
              nextMsg.toolCallId,
              normalizeAnthropicToolCallId(nextMsg.toolCallId),
            )
          : nextMsg.toolCallId;
        const { content, deferredImages } = await convertContentBlocks(
          nextMsg.content,
          model,
          imageBudget,
          profile,
          nextMsg.isError,
        );
        if (supportsTools && deferredImages?.length) {
          trailingImages.push(
            {
              type: "text",
              text: `Images from failed tool call ${nextMsg.toolName} (${toolUseId}):`,
            },
            ...deferredImages,
          );
        }
        if (!supportsTools) {
          const text =
            typeof content === "string"
              ? content
              : content
                  .filter((block) => block.type === "text")
                  .map((block) => block.text)
                  .join("\n");
          textResults.push(
            formatReplayToolResult(
              toolUseId,
              nextMsg.toolName,
              nextMsg.isError ? `[tool error] ${text}` : text,
            ),
          );
          const images = nextMsg.isError
            ? deferredImages
            : Array.isArray(content)
              ? content.filter((block) => block.type === "image")
              : undefined;
          if (images?.length) {
            // Text replay flattens parallel results. Keep each image group tied to its record.
            trailingImages.push(
              { type: "text", text: `Images from tool result #${textResults.length}:` },
              ...images,
            );
          }
          continue;
        }
        toolResults.push({
          type: "tool_result",
          tool_use_id: toolUseId,
          content,
          is_error: nextMsg.isError,
        });
      }
      if (textResults.length) {
        return {
          role: "user",
          content: [
            { type: "text", text: formatReplayToolResults(textResults) },
            ...trailingImages,
          ],
        };
      }
      return {
        role: "user",
        content: trailingImages.length ? [...toolResults, ...trailingImages] : toolResults,
      };
    }
    return undefined;
  };
  const immutable = getAiTransportHost().immutableData;
  const projectionKey = JSON.stringify([
    profile,
    model.provider,
    model.api,
    model.id,
    model.baseUrl,
    model.input.includes("image"),
    isOAuthToken,
    allowReasoningContentReplay,
    allowEmptySignature,
    replayThinkingEnabled,
    inHistorySystemUpdates,
    // The same immutable history can be replayed after model capabilities change.
    supportsTools,
  ]);
  const activeProjectionKey = `${projectionKey}:active`;
  const canReuse = (message: Context["messages"][number]) =>
    Boolean(immutable?.isPlainData) &&
    immutable?.isDeeplyFrozenPlainData(message) &&
    (typeof message.content === "string" ||
      !message.content.some((block) => block.type === "image"));
  let searchTurnStart: number | undefined;
  let completedWithoutReplay: Set<string> | undefined;
  for (let i = 0; i < transformed.length;) {
    const msg = transformed[i];
    if (!msg) {
      i++;
      continue;
    }
    let end = i + 1;
    if (msg.role === "toolResult") {
      while (transformed[end]?.role === "toolResult") {
        end++;
      }
    }
    let reusable = !preparedRequestSuffix.has(context) && canReuse(msg);
    for (let j = i + 1; reusable && j < end; j++) {
      const following = transformed[j];
      reusable = following !== undefined && canReuse(following);
    }
    const baseKey = activeThinking(i) ? activeProjectionKey : projectionKey;
    const key =
      msg.role === "assistant" && msg.providerReplay
        ? JSON.stringify([
            baseKey,
            resolveAnthropicMessagesUrl(model.baseUrl),
            model.wireModelId,
            options?.allowHostedSearchReplay !== false,
            options?.sessionId,
            options?.authProfileId,
          ])
        : baseKey;
    let projections = reusable ? anthropicMessageProjections.get(msg) : undefined;
    const projection = projections?.find(
      (entry) =>
        entry.key === key &&
        entry.followingSources.length === end - i - 1 &&
        entry.followingSources.every((source, index) => source === transformed[i + index + 1]),
    );
    let output = projection?.message;
    let completed = projection?.completedWithoutReplay;
    if (!projection) {
      const search =
        msg.role === "assistant"
          ? (pausedSearches.get(i) ?? restoreSearchReplay(msg, model, options))
          : undefined;
      completed = search?.completedWithoutReplay;
      output = await convertMessage(msg, i, end, search);
      if (reusable && immutable) {
        immutable.freezeJsonSnapshot(output);
        if (!projections) {
          projections = [];
          anthropicMessageProjections.set(msg, projections);
        }
        if (projections.length >= 8) {
          projections.shift();
        }
        projections.push({
          key,
          followingSources: transformed.slice(i + 1, end),
          message: output,
          completedWithoutReplay: completed,
        });
      }
    }
    if (completed) {
      searchTurnStart ??= messages.length;
      completedWithoutReplay ??= new Set();
      for (const id of completed) {
        completedWithoutReplay.add(id);
      }
    }
    if (output) {
      if (msg.role === "user" && output.role === "user") {
        if (searchTurnStart !== undefined) {
          omitUnpairedSearchUses(messages, searchTurnStart, cacheBreakpointOptOutMessageIndexes);
        }
        searchTurnStart = undefined;
        completedWithoutReplay = undefined;
      } else if (msg.role === "assistant" && msg.providerReplay) {
        searchTurnStart ??= messages.length;
      }
      appendMessage(output);
      if (msg.role === "user") {
        if (
          msg.cacheCheckpoint === false ||
          (options?.cachePrewarm === true && end >= transformed.length)
        ) {
          cacheBreakpointOptOutMessageIndexes.add(messages.length - 1);
        }
      }
    }
    i = end;
  }
  if (searchTurnStart !== undefined && completedWithoutReplay) {
    omitUnpairedSearchUses(
      messages,
      searchTurnStart,
      cacheBreakpointOptOutMessageIndexes,
      completedWithoutReplay,
    );
    const tail = transformed.at(-1);
    if (
      messages.length === searchTurnStart &&
      tail?.role === "assistant" &&
      tail.endTurn === false
    ) {
      throw new Error("Anthropic paused hosted search without any content to continue");
    }
  }
  if (managed && messages.length === 0) {
    messages.push({ role: "user", content: "." });
  }
  const params: MessageCreateParamsStreaming = {
    model:
      managed && isDirectAnthropicModel(model) ? model.id.replace(/^anthropic\//i, "") : model.id,
    // SAFETY: the API accepts in-history system messages absent from the SDK union.
    messages: messages as MessageParam[],
    max_tokens: maxTokens ?? model.maxTokens,
    stream: true,
  };
  if (system) {
    params.system = system;
  }
  if (serverSideFallback) {
    Object.assign(params, { fallbacks: ANTHROPIC_SERVER_SIDE_FALLBACKS });
  }
  const generationParams: Pick<
    MessageCreateParamsStreaming,
    "temperature" | "stop_sequences" | "tools" | "output_config" | "metadata" | "tool_choice"
  > & {
    thinking?: MessageCreateParamsStreaming["thinking"] | { type: "between_tools" };
  } = {};
  const mandatoryAdaptiveThinking = requiresClaudeAdaptiveThinking(model);
  if (
    options?.temperature !== undefined &&
    !options?.thinkingEnabled &&
    !supportsClaudeNativeXhighEffort(model)
  ) {
    generationParams.temperature = options.temperature;
  }

  if (options?.stop !== undefined && options.stop.length > 0) {
    generationParams.stop_sequences = options.stop;
  }

  if (toolProjection && toolProjection.tools.length > 0) {
    generationParams.tools = toolProjection.tools.map((tool) => ({
      name: tool.wireName,
      description: tool.description,
      input_schema: tool.inputSchema,
      ...(eagerToolInputStreaming ? { eager_input_streaming: true } : {}),
    }));
  }

  if (mandatoryAdaptiveThinking || model.reasoning || supportsClaudeAdaptiveThinking(model)) {
    if (mandatoryAdaptiveThinking || options?.thinkingEnabled) {
      const display: AnthropicThinkingDisplay = options?.thinkingDisplay ?? "summarized";
      if (supportsClaudeAdaptiveThinking(model)) {
        generationParams.thinking = { type: "adaptive", display };
        const effort =
          options?.effort ??
          (mandatoryAdaptiveThinking
            ? resolveAnthropicThinkingEffort(model, undefined)
            : undefined);
        if (effort) {
          generationParams.output_config = { effort };
        }
      } else {
        generationParams.thinking = {
          type: "enabled",
          budget_tokens: options?.thinkingBudgetTokens ?? 1024,
          ...(profile === "provider" ? { display } : {}),
        };
      }
    } else if (options?.thinkingEnabled === false) {
      generationParams.thinking = requiresClaudeBetweenToolsThinking(model)
        ? { type: "between_tools" }
        : { type: "disabled" };
    }
  }

  if (options?.metadata) {
    const userId = options.metadata.user_id;
    if (typeof userId === "string") {
      generationParams.metadata = { user_id: userId };
    }
  }

  if (supportsTools && options?.toolChoice) {
    const normalizedToolChoice = normalizeAnthropicToolChoice(
      resolveClaudeHaiku55ModelIdentity(model) === undefined &&
        (mandatoryAdaptiveThinking ||
          options?.thinkingEnabled === true ||
          resolveClaudeSonnet55ModelIdentity(model) !== undefined),
      options.toolChoice,
    );
    const projectedToolChoice = toolProjection
      ? reconcileAnthropicToolChoice(normalizedToolChoice, toolProjection)
      : normalizedToolChoice;
    if (projectedToolChoice) {
      generationParams.tool_choice = projectedToolChoice;
    }
  }

  Object.assign(params, generationParams);
  applyAnthropicRequestCacheControl(
    params,
    cacheControl,
    supportsCacheControlOnTools,
    cacheBreakpointOptOutMessageIndexes,
  );
  return { params, toolProjection };
}

export async function prepareAnthropicRequest(
  initialParams: MessageCreateParamsStreaming,
  model: Model<"anthropic-messages">,
  options: AnthropicOptions | undefined,
  directApiKeyBetaHeader: string | undefined,
) {
  let params = initialParams;
  applyAnthropicContextManagementToRequest(params, model, options, directApiKeyBetaHeader);
  const hooked = await applyAnthropicPayloadHook(params, model, options);
  params = hooked.params;
  if (model.compat?.supportsTemperature === false) {
    delete params.temperature;
  }
  applyClaudeRequestContract(params, model);
  const betaHeader = resolveAnthropicRequestBetaHeader(params, directApiKeyBetaHeader);
  const headers =
    applyAnthropicThinkingBindingControls(params, betaHeader) ??
    (betaHeader ? { "anthropic-beta": betaHeader } : undefined);
  return { params, headers, messageSources: hooked.messageSources };
}
