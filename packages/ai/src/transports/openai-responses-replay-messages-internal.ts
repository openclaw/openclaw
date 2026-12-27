import {
  isRuntimeContextMessage,
  runtimeContextContentToText,
  type Api,
  type AssistantHistoryMessage,
  type Context,
  type Model,
  type PreparedSystemPrompt,
} from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  ResponseFunctionCallOutputItemList,
  ResponseInput,
  ResponseInputAudio,
  ResponseInputContent,
  ResponseInputItem,
  ResponseInputMessageContentList,
} from "openai/resources/responses/responses.js";
import { getAiTransportHost, type AiTransportHost } from "../host.js";
import { isImageWithMediaPayload } from "../media-payload.js";
import { preparedRequestSuffix } from "../provider-options.js";
import {
  AUDIO_OMISSION,
  projectProviderMessages,
  supportsResponsesAudioInput,
} from "../provider-transcript-transform.js";
import {
  VIDEO_TOOL_AUDIO,
  PROVIDER_CONTEXT_HANDOFF,
  resolveProviderContext,
  PROVIDER_MODEL_INPUT,
  type ModelInputContent,
  type ProviderContext,
  type ProviderModel,
  type ProviderStreamOptions,
} from "../provider-types.js";
import {
  describeToolResultMediaPlaceholder,
  extractToolResultBlockText,
  extractToolResultText,
} from "../providers/tool-result-text.js";
import { transformMessages as transformTranscriptMessages } from "../transcript-transform.js";
import { shortHash } from "../utils/hash.js";
import { prepareSystemPrompt } from "../utils/system-prompt-cache-boundary.js";
import { parseOpenAIResponsesTextSignature } from "../utils/text-signature.js";
import {
  isSafeResponsesReplayItemId,
  OPENAI_RESPONSES_REASONING_REPLAY_BLOCK_META_KEY,
  OPENAI_RESPONSES_REASONING_REPLAY_META_KEY,
  OPENAI_RESPONSES_REPLAY_ITEM_ID_MAX_LENGTH,
  RESPONSES_SYSTEM_PROMPT,
  type OpenAIResponsesReasoningReplayMetadata,
  type ReplayableResponseOutputMessage,
  type ReplayableResponseReasoningItem,
} from "./openai-responses-contracts.js";
import { supportsNativeOpenAIResponsesEndpoint } from "./openai-responses-endpoint.js";
import { createResponsesInputReplay } from "./openai-responses-input-replay.js";
import {
  readOpenAIResponsesItemRecoveryAnchor,
  resolveOpenAIResponsesItemRecovery,
  type OpenAIResponsesReplayMode,
} from "./openai-responses-item-recovery.js";
import {
  normalizeOpenAIResponsesReasoningReplayItem,
  replayOpenAIResponsesToolArguments,
} from "./openai-responses-replay.js";
import {
  buildProviderReplayContext,
  isProviderReplayContext,
  providerReplayContextMatches,
  type ProviderReplayContext,
} from "./provider-replay-context.js";
import { setResponsesInputOrigin } from "./responses-image-input-sanitizer.js";
import { buildResponsesInputImage } from "./responses-image-payload-sanitizer.js";
import { sanitizeTransportPayloadText } from "./transport-stream-shared.js";

function resolveResponsesInstructionRole(model: Model): "developer" | "system" {
  const supportsDeveloperRole =
    !isRecord(model.compat) || model.compat.supportsDeveloperRole !== false;
  return model.reasoning && supportsDeveloperRole ? "developer" : "system";
}

export function stripEncryptedReasoningContentFields(value: unknown): unknown {
  if (!value || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const stripped = stripEncryptedReasoningContentFields(item);
      changed ||= !Object.is(stripped, item);
      return stripped;
    });
    return changed ? next : value;
  }

  const source = value as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(source)) {
    if (key === "encrypted_content") {
      changed = true;
      continue;
    }
    const stripped = stripEncryptedReasoningContentFields(child);
    changed ||= !Object.is(stripped, child);
    next[key] = stripped;
  }
  return changed ? next : value;
}

function isOpenAIResponsesReasoningReplayMetadata(
  value: unknown,
): value is OpenAIResponsesReasoningReplayMetadata {
  return isProviderReplayContext(value) && value.v === 1 && value.source === "openai-responses";
}

function readOpenAIResponsesReasoningReplayBlockMetadata(
  block: Record<string, unknown>,
): OpenAIResponsesReasoningReplayMetadata | null | undefined {
  if (!Object.hasOwn(block, OPENAI_RESPONSES_REASONING_REPLAY_BLOCK_META_KEY)) {
    return undefined;
  }
  const value = block[OPENAI_RESPONSES_REASONING_REPLAY_BLOCK_META_KEY];
  return isOpenAIResponsesReasoningReplayMetadata(value) ? value : null;
}

function prepareOpenAIResponsesReasoningItemForReplay(
  item: ReplayableResponseReasoningItem,
  context: ProviderReplayContext,
  blockMetadata?: OpenAIResponsesReasoningReplayMetadata | null,
  options?: { preserveUnattributedEncryptedContent?: boolean },
): ReplayableResponseReasoningItem {
  const hasRawMetadata = Object.hasOwn(item, OPENAI_RESPONSES_REASONING_REPLAY_META_KEY);
  const { [OPENAI_RESPONSES_REASONING_REPLAY_META_KEY]: rawMetadata, ...rest } = item;
  if (!("encrypted_content" in rest)) {
    return normalizeOpenAIResponsesReasoningReplayItem(rest, context.api);
  }
  const metadata =
    blockMetadata !== undefined
      ? (blockMetadata ?? undefined)
      : isOpenAIResponsesReasoningReplayMetadata(rawMetadata)
        ? rawMetadata
        : undefined;
  const preserveUnattributed =
    blockMetadata === undefined &&
    !hasRawMetadata &&
    options?.preserveUnattributedEncryptedContent === true;
  if (preserveUnattributed || (metadata && providerReplayContextMatches(metadata, context))) {
    return normalizeOpenAIResponsesReasoningReplayItem(rest, context.api);
  }
  return normalizeOpenAIResponsesReasoningReplayItem(
    stripEncryptedReasoningContentFields(rest) as ReplayableResponseReasoningItem,
    context.api,
  );
}

export { encodeTextSignatureV1 } from "../utils/text-signature.js";

function responsesAssistantTurnKey(message: AssistantHistoryMessage) {
  const id = message.turnId || message.responseId;
  return id ? `${message.provider}:${message.api}:${message.model}:${id}` : undefined;
}

function orderResponsesAsyncToolResults(source: Context["messages"]): Context["messages"] {
  const lastAssistant = new Map<string, number>();
  for (const [index, message] of source.entries()) {
    if (message.role === "assistant") {
      const key = responsesAssistantTurnKey(message);
      if (key) {
        lastAssistant.set(key, index);
      }
    }
  }
  const owners = new Map<string, string>();
  const pending = new Map<number, Context["messages"]>();
  const ordered: Context["messages"] = [];
  for (const [index, message] of source.entries()) {
    if (message.role === "assistant") {
      const key = responsesAssistantTurnKey(message);
      if (key) {
        for (const block of message.content) {
          if (block.type === "toolCall" && block.async) {
            owners.set(block.id, key);
          }
        }
      }
    }
    const owner = message.role === "toolResult" ? owners.get(message.toolCallId) : undefined;
    const lastIndex = owner ? lastAssistant.get(owner) : undefined;
    if (lastIndex !== undefined && lastIndex > index) {
      const results = pending.get(lastIndex) ?? [];
      results.push(message);
      pending.set(lastIndex, results);
    } else {
      ordered.push(message);
    }
    const results = pending.get(index);
    if (results) {
      ordered.push(...results);
      pending.delete(index);
    }
  }
  return ordered;
}

const responsesInputSource = Symbol("openclaw.responsesInputSource");

export function bindResponsesInputMessage(
  source: Extract<Context["messages"][number], { role: "user" }>,
): (input: unknown) => boolean {
  const identity = {};
  Object.defineProperty(source, responsesInputSource, { value: identity, enumerable: true });
  return (input) =>
    typeof input === "object" &&
    input !== null &&
    Reflect.get(input, responsesInputSource) === identity;
}

function isMediaBlock(block: { type: string }) {
  return block.type === "image" || block.type === "audio";
}

function appendResponsesUserContent(
  content: (ResponseInputContent | ResponseInputAudio)[],
  blocks: ModelInputContent[],
  images: boolean,
  audio: boolean,
) {
  const hasAudio = audio && blocks.some((part) => part.type === "audio");
  for (const block of blocks) {
    if (block.type === "text") {
      if (block.text || !hasAudio) {
        content.push({ type: "input_text", text: sanitizeTransportPayloadText(block.text) });
      }
    } else if (block.type === "audio") {
      if (!audio) {
        content.push({ type: "input_text", text: AUDIO_OMISSION });
        continue;
      }
      const format =
        block.mimeType === "audio/wav"
          ? "wav"
          : block.mimeType === "audio/mpeg"
            ? "mp3"
            : undefined;
      if (!format || !block.data.trim()) {
        content.push({ type: "input_text", text: "(audio omitted: expected WAV or MP3 audio)" });
      } else {
        content.push({ type: "input_audio", input_audio: { data: block.data, format } });
      }
    } else if (block.type === "image" && images) {
      content.push(buildResponsesInputImage(block));
    }
  }
}

export function buildResponsesInputMessage(
  role: "user" | "system" | "developer",
  content: ResponseInputMessageContentList,
  source?: Extract<Context["messages"][number], { role: "user" }>,
): ResponseInputItem.Message {
  const identity = source && Reflect.get(source, responsesInputSource);
  return {
    type: "message",
    role,
    content,
    ...(identity ? { [responsesInputSource]: identity } : {}),
  };
}

export { createAssistantOutput as createOpenAIResponsesAssistantOutput } from "./assistant-output.js";

export type ConvertResponsesMessagesOptions = {
  providerInput?: ProviderModel["input"];
  includeSystemPrompt?: boolean;
  replayResponsesItemIds?: boolean;
  sessionId?: string;
  replayMode?: OpenAIResponsesReplayMode;
  mutableInput?: boolean;
  completedReplies?: Map<ResponseInputItem, string>;
  onItemRecovery?: () => void;
};

type ResponsesMessageSource = Context["messages"][number] | PreparedSystemPrompt;
const messageProjections = new WeakMap<ResponsesMessageSource, Map<string, ResponseInput>>();

function publishResponsesProjection(
  source: ResponsesMessageSource,
  key: string,
  output: ResponseInput,
  immutable: NonNullable<AiTransportHost["immutableData"]>,
): void {
  const projections = messageProjections.get(source) ?? new Map<string, ResponseInput>();
  const oldest = projections.size >= 8 ? projections.keys().next().value : undefined;
  if (oldest !== undefined) {
    projections.delete(oldest);
  }
  projections.set(key, immutable.freezeJsonSnapshot(output));
  messageProjections.set(source, projections);
}

export function cloneResponsesInputForPayloadHook<T>(value: T): T {
  if (!value || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    // SAFETY: Copying converter-owned JSON preserves the array shape and every member's type.
    return value.map(cloneResponsesInputForPayloadHook) as T;
  }
  const copy = { ...value };
  for (const key of Object.keys(copy)) {
    Reflect.set(copy, key, cloneResponsesInputForPayloadHook(Reflect.get(value, key)));
  }
  return copy;
}

export function resolveResponsesAudioHandoff(
  api: Api,
  context: Context | ProviderContext,
  options?: ProviderStreamOptions,
) {
  if (
    options?.[PROVIDER_CONTEXT_HANDOFF] &&
    (supportsResponsesAudioInput(api, options[PROVIDER_MODEL_INPUT]) ||
      context.tools?.some((tool) => tool.name === "video_view"))
  ) {
    return resolveProviderContext(context, options);
  }
  return undefined;
}

function convertResponsesMessagesWithStyle(
  model: Model,
  context: Context,
  allowedToolCallProviders: ReadonlySet<string>,
  options: ConvertResponsesMessagesOptions | undefined,
  conversionStyle: "provider" | "transport",
): ResponseInput {
  const messages: ResponseInput = [];
  const providerStyle = conversionStyle === "provider";
  const shouldReplayResponsesItemIds = options?.replayResponsesItemIds ?? true;
  const replayContext = buildProviderReplayContext(model, {
    sessionId: options?.sessionId,
  });
  const isCopilot = model.provider === "github-copilot";
  const sanitizeIdPart = (part: string) => {
    const sanitized = part.replace(/[^a-zA-Z0-9_-]/g, "_");
    return providerStyle ? sanitized : sanitized.replace(/_+$/, "");
  };
  const normalizeIdPart = (part: string) => {
    const sanitized = sanitizeIdPart(part);
    const normalized = sanitized.length > 64 ? sanitized.slice(0, 64) : sanitized;
    return normalized.replace(/_+$/, "");
  };
  const buildForeignResponsesItemId = (itemId: string) => `fc_${shortHash(itemId)}`;
  const buildSameProviderCopilotResponsesItemId = (itemId: string) => {
    const sanitized = sanitizeIdPart(itemId);
    const candidate = sanitized.startsWith("fc_") ? sanitized : `fc_${sanitized}`;
    return candidate.length > 64 ? buildForeignResponsesItemId(itemId) : candidate;
  };
  const normalizeToolCallId = (
    id: string,
    _targetModel: Model,
    source: { provider: string; api: Api },
  ) => {
    if (!allowedToolCallProviders.has(model.provider) || !id.includes("|")) {
      return normalizeIdPart(id);
    }
    const separatorIndex = id.indexOf("|");
    const callId = id.slice(0, separatorIndex);
    const itemId = id.slice(separatorIndex + 1);
    const normalizedCallId = normalizeIdPart(callId);
    const isForeignToolCall = source.provider !== model.provider || source.api !== model.api;
    let normalizedItemId = isForeignToolCall
      ? buildForeignResponsesItemId(itemId)
      : isCopilot
        ? providerStyle
          ? normalizeIdPart(itemId)
          : buildSameProviderCopilotResponsesItemId(itemId)
        : normalizeIdPart(itemId);
    if (!normalizedItemId.startsWith("fc_")) {
      normalizedItemId = normalizeIdPart(`fc_${normalizedItemId}`);
    }
    return `${normalizedCallId}|${normalizedItemId}`;
  };
  const replayPlan = resolveOpenAIResponsesItemRecovery(context.messages, model, {
    sessionId: options?.sessionId,
    mode: options?.replayMode,
  });
  if (replayPlan.anchor) {
    options?.onItemRecovery?.();
  }
  const host = getAiTransportHost();
  const immutable = host.immutableData;
  const transformMessages = (source: Context["messages"]) =>
    providerStyle
      ? transformTranscriptMessages(source, model, normalizeToolCallId, undefined, "raw", immutable)
      : host.transformTransportMessages(source, model, normalizeToolCallId, {
          toolArgumentReplay: "raw",
          normalizeSameModelToolCallIds: isCopilot,
          preserveUnframedToolResults: preparedRequestSuffix.has(context),
        });
  const transformedMessages = orderResponsesAsyncToolResults(
    transformMessages(replayPlan.messages),
  );
  const nativeOpenAI = supportsNativeOpenAIResponsesEndpoint(model);
  const supportsAudio = supportsResponsesAudioInput(model.api, options?.providerInput);
  const instructionRole = resolveResponsesInstructionRole(model);
  if ((options?.includeSystemPrompt ?? true) && context.systemPrompt) {
    const prompt = prepareSystemPrompt(context.systemPrompt, context.preparedSystemPrompt);
    const owner = options?.mutableInput ? undefined : immutable;
    let input = owner && messageProjections.get(prompt)?.get(instructionRole);
    if (!input) {
      const item = {
        type: "message" as const,
        role: instructionRole,
        content: [{ type: "input_text" as const, text: prompt.instructions }],
        [RESPONSES_SYSTEM_PROMPT]: true,
      };
      input = [item];
      if (owner) {
        publishResponsesProjection(prompt, instructionRole, input, owner);
      }
    }
    messages.push(...input);
  }
  const replayMessages = transformedMessages;
  let msgIndex = 0;
  let recoveryAnchor = replayPlan.anchor;
  let pastRecoveryBoundary = false;
  const recoveredCalls = recoveryAnchor ? new Set<string>() : undefined;
  const replayCallId = (id: string) =>
    recoveryAnchor ? `call_${shortHash(`${recoveryAnchor}:${id}`)}` : id;
  const appendAssistant = createResponsesInputReplay(replayContext);
  const completed = options?.completedReplies;
  const convertMessage = (
    msg: Context["messages"][number],
    messageIndex: number,
  ): ResponseInput => {
    const replayItemIds = shouldReplayResponsesItemIds && !recoveryAnchor;
    const converted: ResponseInput = [];
    if (nativeOpenAI && isRuntimeContextMessage(msg)) {
      converted.push(
        buildResponsesInputMessage(resolveResponsesInstructionRole(model), [
          {
            type: "input_text",
            text: sanitizeTransportPayloadText(runtimeContextContentToText(msg.content)),
          },
        ]),
      );
    } else if (msg.role === "user") {
      const role =
        msg.operatorMessage &&
        nativeOpenAI &&
        (typeof msg.content === "string" || msg.content.every((block) => block.type === "text"))
          ? resolveResponsesInstructionRole(model)
          : "user";
      const content: ResponseInputMessageContentList = [];
      if (typeof msg.content === "string") {
        content.push({ type: "input_text", text: sanitizeTransportPayloadText(msg.content) });
      } else {
        appendResponsesUserContent(
          content,
          msg.content,
          providerStyle || model.input.includes("image"),
          supportsAudio,
        );
      }
      if (content.length > 0) {
        converted.push(buildResponsesInputMessage(role, content, msg));
      }
    } else if (msg.role === "assistant") {
      const output = converted;
      let textFallbackId: string | undefined;
      let textFallbackOrdinal = 0;
      let previousReasoningHasId = false;
      let seenReplayableReasoning = false;
      const isDifferentModel =
        msg.model !== model.id && msg.provider === model.provider && msg.api === model.api;
      for (const block of msg.content) {
        if (block.type === "thinking") {
          if (recoveryAnchor) {
            continue;
          }
          if (
            block.thinkingSignature &&
            (providerStyle || block.thinkingSignature.startsWith("{"))
          ) {
            let reasoningItem: unknown;
            try {
              reasoningItem = JSON.parse(block.thinkingSignature);
            } catch {
              continue;
            }
            if (!isRecord(reasoningItem) || reasoningItem.type !== "reasoning") {
              continue;
            }
            const replayableReasoningItem = prepareOpenAIResponsesReasoningItemForReplay(
              reasoningItem as ReplayableResponseReasoningItem,
              replayContext,
              readOpenAIResponsesReasoningReplayBlockMetadata(isRecord(block) ? block : {}),
              providerStyle ? { preserveUnattributedEncryptedContent: true } : undefined,
            );
            if (replayableReasoningItem.encrypted_content && (nativeOpenAI || !replayItemIds)) {
              delete replayableReasoningItem.id;
            } else if (
              !replayItemIds ||
              (!providerStyle &&
                isCopilot &&
                !isSafeResponsesReplayItemId(replayableReasoningItem.id))
            ) {
              continue;
            }
            output.push(replayableReasoningItem as ResponseInputItem);
            const reasoningId: unknown = replayableReasoningItem.id;
            previousReasoningHasId = typeof reasoningId === "string";
            seenReplayableReasoning ||=
              typeof reasoningId === "string" && reasoningId.startsWith("rs_");
          }
        } else if (block.type === "text") {
          const textSignature = parseOpenAIResponsesTextSignature(block.textSignature);
          let msgId: string | undefined;
          if (replayItemIds) {
            if (textSignature?.id) {
              msgId = previousReasoningHasId ? textSignature.id : undefined;
            } else {
              if (!textFallbackId) {
                const sourceTurnKey = responsesAssistantTurnKey(msg);
                const sourceFragmentId = msg.content.find((item) => item.type === "toolCall")?.id;
                textFallbackId = sourceTurnKey
                  ? `msg_${shortHash(JSON.stringify([sourceTurnKey, sourceFragmentId]))}`
                  : `msg_${messageIndex}`;
              }
              msgId =
                textFallbackOrdinal === 0
                  ? textFallbackId
                  : `${textFallbackId}_${textFallbackOrdinal}`;
              textFallbackOrdinal += 1;
            }
          }
          if (msgId && msgId.length > OPENAI_RESPONSES_REPLAY_ITEM_ID_MAX_LENGTH) {
            msgId = `msg_${shortHash(msgId)}`;
          }
          const sources = textSignature?.sources;
          const providerText =
            sources && block.text.endsWith(sources)
              ? block.text.slice(0, -sources.length)
              : block.text;
          const messageItem: ReplayableResponseOutputMessage = {
            type: "message",
            role: "assistant",
            content: [
              {
                type: "output_text",
                text: sanitizeTransportPayloadText(providerText),
                annotations: [],
              },
            ],
            status: "completed",
            ...(msgId ? { id: msgId } : {}),
            phase: textSignature?.phase,
          };
          output.push(messageItem as ResponseInputItem);
          previousReasoningHasId = false;
        } else if (block.type === "toolCall") {
          const separatorIndex = block.id.indexOf("|");
          const callId = separatorIndex === -1 ? block.id : block.id.slice(0, separatorIndex);
          const itemIdRaw = separatorIndex === -1 ? undefined : block.id.slice(separatorIndex + 1);
          const itemId =
            replayItemIds &&
            (!itemIdRaw?.startsWith("fc_") || (seenReplayableReasoning && !isDifferentModel))
              ? itemIdRaw
              : undefined;
          const args = replayOpenAIResponsesToolArguments(
            block,
            providerStyle,
            msg.model === model.id && msg.provider === model.provider && msg.api === model.api,
          );
          output.push({
            type: "function_call",
            ...(itemId && !args.rewritten ? { id: itemId } : {}),
            call_id: replayCallId(callId),
            name: block.name,
            ...(block.async ? { async: true } : {}),
            arguments: args.value,
          });
          previousReasoningHasId = false;
        }
      }
      while (true) {
        const last = output.at(-1);
        if (
          last?.type !== "reasoning" ||
          !last.id?.startsWith("rs_") ||
          (typeof last.encrypted_content === "string" && last.encrypted_content.length > 0)
        ) {
          break;
        }
        output.pop();
      }
      return output;
    } else if (msg.role === "toolResult") {
      const textResult = extractToolResultText(msg.content);
      const hasText = textResult.trim().length > 0;
      const mediaPlaceholder = describeToolResultMediaPlaceholder(msg.content);
      const hasImages = msg.content.some(isImageWithMediaPayload);
      const separatorIndex = msg.toolCallId.indexOf("|");
      const rawCallId =
        separatorIndex === -1 ? msg.toolCallId : msg.toolCallId.slice(0, separatorIndex);
      const callId = preparedRequestSuffix.has(context)
        ? preparedRequestSuffix.toolCallId(
            context,
            rawCallId,
            normalizeToolCallId(rawCallId, model, model),
          )
        : rawCallId;
      let output: string | ResponseFunctionCallOutputItemList = hasText
        ? textResult
        : (mediaPlaceholder ?? "(no output)");
      if (hasImages && model.input.includes("image")) {
        const parts: ResponseFunctionCallOutputItemList = [];
        let hasExplicitText = false;
        for (const item of msg.content) {
          if (isImageWithMediaPayload(item)) {
            parts.push(buildResponsesInputImage(item));
          } else if (hasText && item.type === "text") {
            const text = extractToolResultBlockText(item);
            if (text) {
              const joinedText = `${hasExplicitText ? "\n" : ""}${text}`;
              hasExplicitText = true;
              const previous = parts.at(-1);
              if (previous?.type === "input_text") {
                previous.text += joinedText;
              } else {
                parts.push({ type: "input_text", text: joinedText });
              }
            }
          }
        }
        if (hasText && !hasExplicitText) {
          parts.unshift({ type: "input_text", text: textResult });
        } else if (!hasText && mediaPlaceholder === "(see attached media)") {
          parts.unshift({ type: "input_text", text: mediaPlaceholder });
        }
        output = parts;
      }
      converted.push({
        type: "function_call_output",
        call_id: replayCallId(callId),
        output,
      });
    }
    return converted;
  };
  const projectionKey = JSON.stringify([
    conversionStyle,
    replayContext,
    shouldReplayResponsesItemIds,
    nativeOpenAI,
    instructionRole,
    model.input.includes("image"),
  ]);
  const videoSound: ModelInputContent[] = [];
  for (const [replayIndex, msg] of replayMessages.entries()) {
    if (
      msg.role === "assistant" &&
      replayPlan.anchor &&
      readOpenAIResponsesItemRecoveryAnchor(msg.providerReplay) === replayPlan.anchor
    ) {
      pastRecoveryBoundary = true;
    }
    recoveryAnchor =
      !pastRecoveryBoundary || (msg.role === "toolResult" && recoveredCalls?.has(msg.toolCallId))
        ? replayPlan.anchor
        : undefined;
    if (recoveryAnchor && msg.role === "assistant") {
      for (const block of msg.content) {
        if (block.type === "toolCall") {
          recoveredCalls?.add(block.id);
        }
      }
    }
    const projections = messageProjections.get(msg);
    const reusable =
      immutable &&
      !preparedRequestSuffix.has(context) &&
      (projections ||
        (immutable.isDeeplyFrozenPlainData(msg) &&
          (typeof msg.content === "string" || !msg.content.some(isMediaBlock))));
    const key = recoveryAnchor
      ? `${projectionKey}:${msgIndex}:${recoveryAnchor}`
      : `${projectionKey}:${msgIndex}`;
    let output = reusable ? projections?.get(key) : undefined;
    if (!output) {
      output = convertMessage(msg, msgIndex);
      if (reusable) {
        publishResponsesProjection(msg, key, output, immutable);
      }
    }
    if (
      supportsAudio &&
      msg.role === "toolResult" &&
      msg.toolName === "video_view" &&
      !msg.isError
    ) {
      const sound = (context as ProviderContext)[VIDEO_TOOL_AUDIO]?.get(msg.toolCallId);
      if (
        sound &&
        msg.content.some((block) => block === sound.marker && block.text === sound.text)
      ) {
        videoSound.push(
          { type: "text", text: `Sound from tool result ${msg.toolCallId}:` },
          { type: "audio", mimeType: "audio/wav", data: sound.data },
        );
      }
    }
    if (reusable && options?.mutableInput) {
      output = output.map((item) => {
        const copy = cloneResponsesInputForPayloadHook(item);
        setResponsesInputOrigin(copy, item);
        return copy;
      });
    }
    if (msg.role === "assistant") {
      if (completed && msg.stopReason === "stop" && msg.endTurn !== false) {
        const source = JSON.stringify([
          msg.provider,
          msg.api,
          msg.model,
          msg.turnId,
          msg.responseId,
        ]);
        for (const item of output) {
          if ("role" in item && item.role === "assistant") {
            completed.set(item, source);
          }
        }
      }
      appendAssistant(messages, output, msg);
    } else {
      messages.push(...output);
    }
    // Function outputs cannot carry audio; send it like other recordings, after the batch.
    if (videoSound.length && replayMessages[replayIndex + 1]?.role !== "toolResult") {
      const content: (ResponseInputContent | ResponseInputAudio)[] = [];
      appendResponsesUserContent(content, videoSound.splice(0), false, true);
      messages.push(buildResponsesInputMessage("user", content as ResponseInputMessageContentList));
    }
    if (output.length > 0 || !providerStyle) {
      msgIndex += 1;
    }
  }
  return messages;
}

export function convertResponsesMessages(
  model: Model,
  context: Context,
  allowedToolCallProviders: ReadonlySet<string>,
  options?: ConvertResponsesMessagesOptions,
): ResponseInput {
  return convertResponsesMessagesWithStyle(
    model,
    context,
    allowedToolCallProviders,
    options,
    "transport",
  );
}

export function convertProviderResponsesMessages<TApi extends Api>(
  model: Model<TApi>,
  context: ProviderContext,
  allowedToolCallProviders: ReadonlySet<string>,
  options?: ConvertResponsesMessagesOptions,
): ResponseInput {
  return convertResponsesMessagesWithStyle(
    model,
    {
      ...context,
      messages: projectProviderMessages(context.messages, {
        ...model,
        input: options?.providerInput ?? model.input,
      }),
    },
    allowedToolCallProviders,
    options,
    "provider",
  );
}
