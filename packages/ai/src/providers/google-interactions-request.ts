import { asRecord } from "@openclaw/normalization-core/record-coerce";
import packageManifest from "../../package.json" with { type: "json" };
import { getAiTransportHost } from "../host.js";
import { transformProviderMessages } from "../provider-transcript-transform.js";
import {
  PROVIDER_MODEL_INPUT,
  type ProviderContext,
  type ProviderModel,
  type ProviderStreamOptions,
} from "../provider-types.js";
import {
  isRuntimeContextMessage,
  runtimeContextContentToText,
  type Model,
  type ModelRequestHeaders,
} from "../types.js";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.js";
import { stripSystemPromptCacheBoundary } from "../utils/system-prompt-cache-boundary.js";
import {
  buildGoogleInteractionsSimpleThinking,
  type GoogleApiType,
  type GoogleProviderOptions,
} from "./google-shared.js";
import { googleToolParameters, mapGoogleToolArguments } from "./google-tool-parameters.js";
import {
  createGoogleVideoPlaceholder,
  GOOGLE_VIDEO_SLOT_OMISSION,
  type GoogleVideoSlots,
} from "./google-video-slots.js";

let packageVersionMemo: string | undefined;

export function resolveGoogleApiClientHeaders(params: {
  baseUrl: string;
  model: Model;
  perUserQuota?: boolean;
}): ModelRequestHeaders {
  const hostHeaders = getAiTransportHost().resolveProviderRequestHeaders({
    provider: "google",
    api: "google-generative-ai",
    baseUrl: params.baseUrl,
    model: params.model,
  });
  const version = (packageVersionMemo ||=
    (typeof process !== "undefined" && process.env?.OPENCLAW_VERSION) || packageManifest.version);
  return {
    ...hostHeaders,
    "x-goog-api-client": hostHeaders?.["x-goog-api-client"] ?? `openclaw/${version}`,
    ...(params.perUserQuota ? { "User-Agent": `openclaw/${version}` } : {}),
  };
}

type GoogleInteractionsStep =
  | {
      type: "user_input";
      content: Array<
        | { type: "text"; text: string }
        | { type: "image"; mime_type: string; data: string }
        | { type: "video"; mime_type: string; data: string; processing?: Record<string, unknown> }
      >;
    }
  | {
      type: "system_input";
      content: Array<{ type: "text"; text: string }>;
    }
  | {
      type: "thought";
      signature?: string;
      summary?: Array<{ type: "text"; text: string }>;
    }
  | {
      type: "model_output";
      content: Array<{ type: "text"; text: string }>;
    }
  | {
      type: "function_call";
      id: string;
      name: string;
      arguments: Record<string, unknown>;
    }
  | {
      type: "function_result";
      call_id: string;
      name: string;
      result: unknown;
      is_error: boolean;
    };

export type GoogleInteractionsRequestBody = {
  model: string;
  input: GoogleInteractionsStep[];
  system_instruction?: string;
  tools?: Array<{
    type: "function";
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  }>;
  generation_config?: {
    temperature?: number;
    top_p?: number;
    top_k?: number;
    seed?: number;
    max_output_tokens?: number;
    stop_sequences?: string[];
    thinking_level?: string;
    thinking_summaries?: "auto" | "none";
    tool_choice?: GoogleInteractionsToolChoice;
  };
  store: boolean;
  stream: boolean;
  service_tier?: "standard" | "flex" | "priority";
};

function convertMessages<T extends GoogleApiType>(
  model: ProviderModel<T>,
  context: ProviderContext,
  videoSlots?: GoogleVideoSlots,
  systemInput = false,
): GoogleInteractionsStep[] {
  const steps: GoogleInteractionsStep[] = [];
  let source = context.messages;
  if (systemInput) {
    // Resolve ownership before replay filtering can erase an intervening failed assistant.
    let nextSourceIndex = 0;
    for (const message of context.messages) {
      const next = context.messages[++nextSourceIndex];
      const afterNext = context.messages[nextSourceIndex + 1];
      if (
        message.role === "user" &&
        !isRuntimeContextMessage(message) &&
        next &&
        isRuntimeContextMessage(next) &&
        (afterNext?.role !== "user" || isRuntimeContextMessage(afterNext))
      ) {
        if (!runtimeContextContentToText(next.content).trim()) {
          continue;
        }
        if (source === context.messages) {
          source = source.slice();
        }
        source[nextSourceIndex - 1] = next;
        source[nextSourceIndex] = message;
      }
    }
  }
  const transformed = transformProviderMessages(source, model);
  // Canonical transcript types omit video, as on the GenerateContent projection.
  // SAFETY: transformProviderMessages keeps only video blocks the provider input admits.
  const messages = transformed as ProviderContext["messages"];

  let nextIndex = 0;
  for (const message of messages) {
    nextIndex++;
    if (message.role === "user") {
      const next = messages[nextIndex];
      if (
        systemInput &&
        isRuntimeContextMessage(message) &&
        next?.role === "user" &&
        !isRuntimeContextMessage(next)
      ) {
        const text = sanitizeSurrogates(runtimeContextContentToText(message.content));
        if (text.trim()) {
          // Steering carriers already precede their owning user in durable history.
          steps.push({ type: "system_input", content: [{ type: "text", text }] });
          continue;
        }
      }
      const sourceContent = message.content;
      const parts =
        typeof sourceContent === "string"
          ? [{ type: "text" as const, text: sourceContent }]
          : sourceContent;
      const content: Extract<GoogleInteractionsStep, { type: "user_input" }>["content"] = parts.map(
        (item) => {
          if (item.type === "text") {
            return { type: "text", text: sanitizeSurrogates(item.text) || " " };
          }
          if (item.type === "video") {
            return createGoogleVideoPlaceholder(item, videoSlots, {
              type: "text" as const,
              text: GOOGLE_VIDEO_SLOT_OMISSION,
            });
          }
          return { type: "image", mime_type: item.mimeType, data: item.data };
        },
      );
      steps.push({
        type: "user_input",
        content: content.length > 0 ? content : [{ type: "text", text: " " }],
      });
      continue;
    }

    if (message.role === "toolResult") {
      steps.push({
        type: "function_result",
        call_id: message.toolCallId,
        name: message.toolName || "tool",
        result: message.content.map((item) =>
          item.type === "image"
            ? { type: "image", mime_type: item.mimeType, data: item.data }
            : { type: "text", text: sanitizeSurrogates(item.text) || " " },
        ),
        is_error: message.isError,
      });
      continue;
    }

    if (message.stopReason === "error") {
      continue;
    }
    const failedPlaceholder =
      message.content.length === 1 &&
      message.content[0]?.type === "text" &&
      message.content[0].text.includes("[assistant turn failed before producing content]");
    if (failedPlaceholder) {
      continue;
    }

    let pendingText: string[] = [];
    const flushText = () => {
      if (pendingText.length === 0) {
        return;
      }
      steps.push({
        type: "model_output",
        content: [{ type: "text", text: pendingText.join("\n\n") }],
      });
      pendingText = [];
    };

    for (const block of message.content) {
      if (block.type === "thinking") {
        flushText();
        if (block.thinkingSignature) {
          steps.push({
            type: "thought",
            signature: block.thinkingSignature,
            ...(block.thinking.trim()
              ? { summary: [{ type: "text", text: sanitizeSurrogates(block.thinking) }] }
              : {}),
          });
        }
        continue;
      }
      if (block.type === "text") {
        if (block.text.trim()) {
          pendingText.push(sanitizeSurrogates(block.text));
        }
        continue;
      }

      flushText();
      if (
        block.thoughtSignature &&
        block.thoughtSignature !== "skip_thought_signature_validator" &&
        !message.content.some((candidate) => candidate.type === "thinking")
      ) {
        steps.push({ type: "thought", signature: block.thoughtSignature });
      }
      steps.push({
        type: "function_call",
        id: block.id,
        name: block.name,
        arguments: mapGoogleToolArguments(context.tools, block.name, block.arguments, "encode"),
      });
    }
    flushText();
  }

  return steps;
}

/** Interactions tool choice; a named function becomes `allowed_tools` with mode `any`. */
export type GoogleInteractionsToolChoice =
  | "auto"
  | "none"
  | "any"
  | { allowed_tools: { mode: "any"; tools: string[] } };

/** Maps the shared tool-choice vocabulary (as GenerateContent does) to Interactions. */
export function normalizeGoogleInteractionsToolChoice(
  choice: unknown,
): GoogleInteractionsToolChoice | undefined {
  if (choice === "auto" || choice === "none" || choice === "any") {
    return choice;
  }
  if (choice === "required") {
    return "any";
  }
  const name = asRecord(asRecord(choice).function).name;
  return asRecord(choice).type === "function" && typeof name === "string" && name
    ? { allowed_tools: { mode: "any", tools: [name] } }
    : undefined;
}

export type GoogleInteractionsOptions = Omit<GoogleProviderOptions, "toolChoice"> &
  ProviderStreamOptions & {
    perUserQuota?: boolean;
    /** Provider-resolved capability; not a request-body field. */
    supportsSystemInput?: boolean;
    toolChoice?: GoogleInteractionsToolChoice;
  };

export function buildGoogleInteractionsParams<T extends GoogleApiType>(
  model: Model<T>,
  context: ProviderContext,
  options: GoogleInteractionsOptions = {},
  videoSlots?: GoogleVideoSlots,
): GoogleInteractionsRequestBody {
  const generationConfig: NonNullable<GoogleInteractionsRequestBody["generation_config"]> = {};
  if (options.temperature !== undefined) {
    generationConfig.temperature = options.temperature;
  }
  if (options.topP !== undefined) {
    generationConfig.top_p = options.topP;
  }
  if (options.seed !== undefined) {
    generationConfig.seed = options.seed;
  }
  if (options.maxTokens !== undefined) {
    generationConfig.max_output_tokens = options.maxTokens;
  }
  if (options.stop && options.stop.length > 0) {
    generationConfig.stop_sequences = options.stop;
  }
  if (options.thinking) {
    generationConfig.thinking_summaries = options.thinking.enabled ? "auto" : "none";
    const thinkingLevel =
      options.thinking.level ??
      (options.thinking.enabled
        ? undefined
        : buildGoogleInteractionsSimpleThinking(model, { reasoning: "off" }).level);
    if (thinkingLevel) {
      generationConfig.thinking_level = thinkingLevel.toLowerCase();
    }
  }
  if (options.toolChoice) {
    generationConfig.tool_choice = options.toolChoice;
  }

  const tools: GoogleInteractionsRequestBody["tools"] = context.tools?.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description || "",
    parameters: googleToolParameters(tool.parameters),
  }));
  return {
    model: model.id,
    // Video admission follows the provider-normalized input (official AI Studio
    // Flash models), not the canonical text/image model input.
    input: convertMessages(
      { ...model, input: options[PROVIDER_MODEL_INPUT] ?? model.input },
      context,
      videoSlots,
      options.supportsSystemInput === true,
    ),
    ...(context.systemPrompt
      ? {
          system_instruction: sanitizeSurrogates(
            stripSystemPromptCacheBoundary(context.systemPrompt),
          ),
        }
      : {}),
    ...(tools && tools.length > 0 ? { tools } : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generation_config: generationConfig } : {}),
    store: false,
    stream: true,
  };
}
