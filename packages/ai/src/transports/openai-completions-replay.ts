import type { Model, ToolCall } from "@openclaw/llm-core";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { isGoogleThinkingLevelModel } from "../internal/google-model-family.js";
import { isNativeOpenAIEndpoint } from "./openai-completions-compat.js";
import {
  observesStreamedReasoning,
  requiresReasoningContentReplay,
} from "./openai-completions-reasoning-replay.js";
import {
  GEMINI_THOUGHT_SIGNATURE_VALIDATOR_SKIP,
  type OpenAIModeModel,
} from "./openai-transport-shared.js";

const GOOGLE_COMPAT_THOUGHT_SIGNATURE_ELLIPSIS_RE = /[\u2026]|\.\.\./;
const GOOGLE_COMPAT_THOUGHT_SIGNATURE_BASE64_RE = /^[A-Za-z0-9+/=]+$/;

function hasGoogleCompatThoughtSignatureTruncationFootprint(value: string): boolean {
  return (
    GOOGLE_COMPAT_THOUGHT_SIGNATURE_ELLIPSIS_RE.test(value) ||
    (GOOGLE_COMPAT_THOUGHT_SIGNATURE_BASE64_RE.test(value) && value.length % 4 !== 0)
  );
}

export function replayCompletionsToolCall(
  tool: ToolCall,
  model: Pick<Model, "id" | "thinkingLevelMap">,
  google: boolean,
  sameRoute: boolean,
) {
  const call = {
    id: tool.id,
    type: "function" as const,
    function: { name: tool.name, arguments: JSON.stringify(tool.arguments) },
  };
  const signature = sameRoute && tool.thoughtSignature;
  if (
    !signature ||
    (!tool.thoughtSignatureFormat &&
      hasGoogleCompatThoughtSignatureTruncationFootprint(signature.trim()))
  ) {
    return google && isGoogleThinkingLevelModel(model)
      ? {
          ...call,
          extra_content: { google: { thought_signature: GEMINI_THOUGHT_SIGNATURE_VALIDATOR_SKIP } },
        }
      : call;
  }
  if (!tool.thoughtSignatureFormat && signature.trimStart().startsWith("{")) {
    return call;
  }
  const field = { thought_signature: signature };
  switch (tool.thoughtSignatureFormat ?? (google ? "google" : "provider_specific_fields")) {
    case "google":
      return { ...call, extra_content: { google: field } };
    case "function":
      return { ...call, function: { ...call.function, ...field } };
    case "tool_call":
      return { ...call, ...field };
    case "provider_specific_fields":
      return { ...call, provider_specific_fields: field };
    default:
      return call;
  }
}

export const COMPLETIONS_REASONING_REPLAY_FIELDS = [
  "reasoning_details",
  "reasoning_content",
  "reasoning",
  "reasoning_text",
] as const;

type ReasoningReplayMessage = { role: "assistant" } & Partial<
  Record<(typeof COMPLETIONS_REASONING_REPLAY_FIELDS)[number], unknown>
>;

function sanitizeOpenRouterReasoningReplayFields(record: ReasoningReplayMessage): void {
  const reasoningDetails = record.reasoning_details;
  if (typeof reasoningDetails === "string") {
    if (reasoningDetails.length > 0 && typeof record.reasoning !== "string") {
      record.reasoning = reasoningDetails;
    }
    delete record.reasoning_details;
  } else if (reasoningDetails !== undefined && !Array.isArray(reasoningDetails)) {
    delete record.reasoning_details;
  }

  for (const field of ["reasoning", "reasoning_content"] as const) {
    if (field in record && (typeof record[field] !== "string" || record[field] === "")) {
      delete record[field];
    }
  }

  const reasoningText = record.reasoning_text;
  if (
    typeof reasoningText === "string" &&
    reasoningText.length > 0 &&
    typeof record.reasoning !== "string" &&
    typeof record.reasoning_content !== "string"
  ) {
    record.reasoning = reasoningText;
  }
  delete record.reasoning_text;
}

function shouldPreserveOpenRouterReasoningReplay(model: OpenAIModeModel): boolean {
  if (model.provider !== "openrouter") {
    return true;
  }
  const normalizedModelId = model.id.trim().toLowerCase();
  return !(normalizedModelId.startsWith("anthropic/") || normalizedModelId.startsWith("x-ai/"));
}

export function applyCompletionsReplay(
  outgoingMessages: ChatCompletionMessageParam[],
  model: OpenAIModeModel,
  compat: {
    requiresReasoningContentOnAssistantMessages: boolean;
    thinkingFormat: string;
  },
): void {
  const preserveOpenRouterReasoning =
    compat.thinkingFormat === "openrouter" && shouldPreserveOpenRouterReasoningReplay(model);
  const preserveReasoningContent =
    compat.requiresReasoningContentOnAssistantMessages ||
    compat.thinkingFormat === "deepseek" ||
    compat.thinkingFormat === "zai" ||
    ((model.reasoning || observesStreamedReasoning(model)) &&
      !isNativeOpenAIEndpoint(model) &&
      shouldPreserveOpenRouterReasoningReplay(model)) ||
    requiresReasoningContentReplay(model.id);
  for (const message of outgoingMessages) {
    if (message.role !== "assistant") {
      continue;
    }
    if (preserveOpenRouterReasoning) {
      sanitizeOpenRouterReasoningReplayFields(message);
    } else {
      const record: ReasoningReplayMessage = message;
      const requiresReasoningContent =
        model.compat?.requiresReasoningContentOnAssistantMessages === true;
      if (preserveReasoningContent && requiresReasoningContent) {
        for (const field of [
          "reasoning_content",
          "reasoning",
          "reasoning_text",
          "reasoning_details",
        ] as const) {
          if (typeof record[field] === "string" && record[field].length > 0) {
            record.reasoning_content = record[field];
            break;
          }
        }
      }
      for (const field of COMPLETIONS_REASONING_REPLAY_FIELDS) {
        if (
          preserveReasoningContent &&
          field !== "reasoning_details" &&
          (!requiresReasoningContent || field === "reasoning_content") &&
          typeof record[field] === "string"
        ) {
          continue;
        }
        delete record[field];
      }
    }
  }
}
