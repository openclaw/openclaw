import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses.js";
import type { BaseOpenAIStreamOptions } from "../provider-options.js";
import { PROVIDER_MODEL_INPUT, type ProviderContext } from "../provider-types.js";
import { resolveCodexEndpointPolicy } from "../transports/openai-completions-compat.js";
import {
  resolveResponsesAudioHandoff,
  resolveResponsesInstructionRole,
} from "../transports/openai-responses-replay-messages-internal.js";
import { inlineOpenAIResponsesAudio } from "../transports/openai-transport-shared.js";
import { awaitProviderLifecycleCallback } from "../transports/transport-stream-shared.js";
import type { Context, Model } from "../types.js";
import { prepareSystemPrompt } from "../utils/system-prompt-cache-boundary.js";
import type { RequestBody } from "./openai-chatgpt-responses-websocket-state.js";
import { clampOpenAIPromptCacheKey } from "./openai-prompt-cache.js";
import { supportsOpenAITemperature } from "./openai-reasoning-effort.js";
import {
  resolveOpenAIRequestReasoning,
  type OpenAIRequestReasoningEffort,
} from "./openai-request-reasoning.js";
import { resolveOpenAIResponsesTextFormat } from "./openai-response-format.js";
import {
  convertResponsesMessages,
  convertResponsesToolPayload,
} from "./openai-responses-shared.js";

export interface OpenAICodexResponsesOptions extends BaseOpenAIStreamOptions {
  reasoningEffort?: OpenAIRequestReasoningEffort;
  reasoningSummary?: "auto" | "concise" | "detailed" | "off" | "on" | null;
  serviceTier?: ResponseCreateParamsStreaming["service_tier"];
  textVerbosity?: "low" | "medium" | "high";
}

export const CODEX_TOOL_CALL_PROVIDERS = new Set(["openai", "opencode"]);

function buildRequestBody(
  model: Model<"openai-chatgpt-responses">,
  context: ProviderContext,
  allowedToolCallProviders: ReadonlySet<string>,
  options?: OpenAICodexResponsesOptions,
): RequestBody {
  const usesInstructionsField =
    model.compat?.cachesInstructions !== false ||
    (resolveCodexEndpointPolicy(model.baseUrl).native &&
      resolveResponsesInstructionRole(model) === "system");
  const messages = convertResponsesMessages(model, context, allowedToolCallProviders, {
    providerInput: options?.[PROVIDER_MODEL_INPUT],
    includeSystemPrompt: !usesInstructionsField,
    replayResponsesItemIds: false,
    sessionId: options?.sessionId,
    mutableInput: Boolean(options?.onPayload),
  });

  const body: RequestBody = {
    model: model.id,
    store: false,
    stream: true,
    ...(usesInstructionsField
      ? {
          instructions:
            prepareSystemPrompt(context.systemPrompt ?? "", context.preparedSystemPrompt)
              .stripped || "You are a helpful assistant.",
        }
      : {}),
    input: messages,
    text: { verbosity: options?.textVerbosity || "low" },
    include: ["reasoning.encrypted_content"],
    prompt_cache_key:
      options?.cacheRetention === "none"
        ? undefined
        : clampOpenAIPromptCacheKey(options?.promptCacheKey ?? options?.sessionId),
  };

  if (options?.responseFormat !== undefined) {
    body.text = {
      ...body.text,
      format: resolveOpenAIResponsesTextFormat(options.responseFormat),
    };
  }

  if (options?.temperature !== undefined && supportsOpenAITemperature(model)) {
    body.temperature = options.temperature;
  }

  if (options?.serviceTier !== undefined) {
    body.service_tier = options.serviceTier;
  }

  if (context.tools) {
    const tools = convertResponsesToolPayload(context.tools, {
      strict: false,
      mutableParameters: Boolean(options?.onPayload),
    });
    if (tools.length > 0) {
      body.tools = tools;
      body.tool_choice = "auto";
      body.parallel_tool_calls = true;
    }
  }

  const effort =
    options?.reasoningEffort === undefined
      ? undefined
      : resolveOpenAIRequestReasoning(model, options.reasoningEffort).effort;
  if (effort !== undefined) {
    body.reasoning = {
      effort,
      ...(effort === "none"
        ? {}
        : { summary: options?.reasoningSummary === undefined ? "auto" : options.reasoningSummary }),
    };
  }

  return body;
}

export async function buildHookedRequestBody(params: {
  model: Model<"openai-chatgpt-responses">;
  context: Context;
  options?: OpenAICodexResponsesOptions;
}): Promise<RequestBody> {
  const handoff = resolveResponsesAudioHandoff(params.model.api, params.context, params.options);
  let body = buildRequestBody(
    params.model,
    handoff ? await handoff : params.context,
    CODEX_TOOL_CALL_PROVIDERS,
    params.options,
  );
  const replacement = await awaitProviderLifecycleCallback(
    params.options?.onPayload ? () => params.options?.onPayload?.(body, params.model) : undefined,
    params.options?.signal,
  );
  const nextBody =
    handoff && resolveCodexEndpointPolicy(params.model.baseUrl).audioInput === "audio_url"
      ? inlineOpenAIResponsesAudio(body, replacement)
      : replacement;
  if (nextBody !== undefined) {
    // SAFETY: The host payload hook replaces this adapter's request body, preserving its wire shape.
    body = nextBody as RequestBody;
  }
  return body;
}
