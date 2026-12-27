import {
  type Content,
  FunctionCallingConfigMode,
  type GenerateContentConfig,
  type GenerateContentParameters,
  type GenerateContentResponse,
  type ThinkingConfig,
  ThinkingLevel,
} from "@google/genai";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isGoogleGemini25ThinkingBudgetModel,
  isGoogleThinkingLevelModel,
} from "../internal/google-model-family.js";
import { clampThinkingLevel } from "../model-utils.js";
import { transformProviderMessages as transformMessages } from "../provider-transcript-transform.js";
import type { ProviderContext, ProviderModel, ProviderStreamOptions } from "../provider-types.js";
import {
  googleModelSupportsMinimalThinking,
  googleSupportsXHighThinking,
} from "../transports/google-thinking-level.js";
import {
  awaitProviderLifecycleCallback,
  failTransportStream,
  notifyProviderStreamOpened,
  transportAbortError,
} from "../transports/transport-stream-shared.js";
import type {
  AssistantMessage,
  Context,
  Model,
  SimpleStreamOptions,
  ThinkingLevel as AgentThinkingLevel,
  StreamOptions,
} from "../types.js";
import type { AssistantMessageEventStream } from "../utils/event-stream.js";
import { prepareSystemPrompt } from "../utils/system-prompt-cache-boundary.js";
import {
  fitGoogleAudioHistory,
  GOOGLE_REQUEST_BYTES_EXCLUSIVE,
  projectGoogleMessages,
  requiresGoogleToolCallId,
  convertGoogleTools,
} from "./google-messages.js";
import { consumeGoogleGenerateContentStream } from "./google-stream.js";
import { adjustMaxTokensForThinking } from "./simple-options.js";

export type GoogleApiType = "google-generative-ai" | "google-vertex" | "google-interactions";

type GoogleThinkingOptions = {
  enabled: boolean;
  budgetTokens?: number;
  level?: `${ThinkingLevel}`;
};

export type GoogleProviderOptions = ProviderStreamOptions & {
  topP?: number;
  seed?: number;
  toolChoice?: "auto" | "none" | "any";
  thinking?: GoogleThinkingOptions;
};

export type GoogleGenerateContentClient = {
  models: {
    generateContentStream(
      params: GenerateContentParameters,
    ): Promise<AsyncIterable<GenerateContentResponse>> | AsyncIterable<GenerateContentResponse>;
  };
};

type ClampedGoogleThinkingLevel = Exclude<AgentThinkingLevel, "xhigh" | "max">;
type GoogleThinkingEffort = ClampedGoogleThinkingLevel | "xhigh";

function mergeGoogleWireBody(
  body: Record<string, unknown>,
  overrides: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...body, ...overrides };
  for (const [key, value] of Object.entries(overrides)) {
    const prior = body[key];
    if (isRecord(prior) && isRecord(value)) {
      merged[key] = mergeGoogleWireBody(prior, value);
    }
  }
  return merged;
}

function toGoogleSdkWireEnvelope(requestParams: GenerateContentParameters): {
  contents?: unknown;
  [key: string]: unknown;
} {
  const {
    abortSignal: _abortSignal,
    httpOptions,
    systemInstruction,
    tools,
    toolConfig,
    cachedContent,
    safetySettings,
    labels,
    ...generationConfig
  } = requestParams.config ?? {};
  const extraBody = httpOptions?.extraBody;
  const wire: { contents?: unknown; [key: string]: unknown } = {
    contents: requestParams.contents,
  };
  if (systemInstruction !== undefined) {
    if (isRecord(systemInstruction) && Array.isArray(systemInstruction.parts)) {
      wire.systemInstruction = systemInstruction;
    } else {
      const parts = Array.isArray(systemInstruction) ? systemInstruction : [systemInstruction];
      wire.systemInstruction = {
        role: "user",
        parts: parts.map((part) => (typeof part === "string" ? { text: part } : part)),
      };
    }
  }
  if (tools !== undefined) {
    wire.tools = tools;
  }
  if (toolConfig !== undefined) {
    wire.toolConfig = toolConfig;
  }
  if (cachedContent !== undefined) {
    wire.cachedContent = cachedContent;
  }
  if (safetySettings !== undefined) {
    wire.safetySettings = safetySettings;
  }
  if (labels !== undefined) {
    wire.labels = labels;
  }
  if (requestParams.config !== undefined) {
    wire.generationConfig = generationConfig;
  }
  return isRecord(extraBody) ? mergeGoogleWireBody(wire, extraBody) : wire;
}

function enforceGoogleSdkAudioBudget(
  requestParams: GenerateContentParameters,
  historicalAudio?: WeakSet<object>,
  originalContents?: GenerateContentParameters["contents"],
): void {
  const wireRequest = toGoogleSdkWireEnvelope(requestParams);
  const encodedBytes = Buffer.byteLength(JSON.stringify(wireRequest));
  if (encodedBytes >= GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
    fitGoogleAudioHistory(wireRequest, encodedBytes, historicalAudio, originalContents);
  }
}

export async function runGoogleGenerateContentLifecycle<T extends GoogleApiType>(params: {
  stream: AssistantMessageEventStream;
  model: Model<T>;
  output: AssistantMessage;
  tools?: Context["tools"];
  options?: Pick<StreamOptions, "signal" | "onPayload">;
  historicalAudio?: WeakSet<object>;
  createClient: () => GoogleGenerateContentClient;
  buildParams: () => GenerateContentParameters | Promise<GenerateContentParameters>;
  nextToolCallId: (name: string | undefined) => string;
}): Promise<void> {
  const { stream, model, output, options } = params;

  try {
    const client = params.createClient();
    let requestParams = await params.buildParams();
    const originalContents = requestParams.contents;
    const nextParams = await awaitProviderLifecycleCallback(
      options?.onPayload ? () => options.onPayload?.(requestParams, model) : undefined,
      options?.signal,
    );
    if (nextParams !== undefined) {
      requestParams = nextParams as GenerateContentParameters;
    }
    if (params.historicalAudio) {
      enforceGoogleSdkAudioBudget(requestParams, params.historicalAudio, originalContents);
    }
    const googleStream = await client.models.generateContentStream(requestParams);
    const googleIterator = googleStream[Symbol.asyncIterator]();
    await notifyProviderStreamOpened({
      options,
      cancelStream: async () => {
        await googleIterator.return?.();
      },
    });
    if (options?.signal?.aborted) {
      await googleIterator.return?.();
      throw transportAbortError(options.signal);
    }
    await consumeGoogleGenerateContentStream({
      chunks: { [Symbol.asyncIterator]: () => googleIterator },
      model,
      output,
      tools: params.tools,
      stream,
      signal: options?.signal,
      nextToolCallId: params.nextToolCallId,
    });
  } catch (error) {
    const failure = options?.signal?.aborted ? transportAbortError(options.signal) : error;
    failTransportStream({ stream, output, error: failure, signal: options?.signal });
  }
}

export function buildGoogleGenerateContentParams<T extends GoogleApiType>(
  model: ProviderModel<T>,
  context: Context | ProviderContext,
  options: GoogleProviderOptions = {},
  historicalAudio?: WeakSet<object>,
): Omit<GenerateContentParameters, "contents"> & { contents: Content[] } {
  const trackedHistoricalAudio =
    historicalAudio ?? (model.input.includes("audio") ? new WeakSet<object>() : undefined);
  const contents: Content[] = projectGoogleMessages({
    model,
    messages: transformMessages(context.messages, model, (id) =>
      requiresGoogleToolCallId(model.id) ? id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) : id,
    ),
    tools: context.tools,
    replay: "signed-parts",
    historicalAudio: trackedHistoricalAudio,
    requiresToolCallSignature: model.provider !== "google-gemini-cli",
  });

  const prompt = context.systemPrompt
    ? prepareSystemPrompt(context.systemPrompt, context.preparedSystemPrompt)
    : undefined;
  const relocation = prompt?.relocation;
  if (relocation) {
    contents.unshift({ role: "user", parts: [{ text: relocation.relocatable }] });
  }
  const config: GenerateContentConfig = {
    ...(options.temperature !== undefined && { temperature: options.temperature }),
    ...(options.topP !== undefined && { topP: options.topP }),
    ...(options.seed !== undefined && { seed: options.seed }),
    ...buildGoogleGenerationConfig(model, options.thinking, options.maxTokens),
    ...(options.stop !== undefined && options.stop.length > 0 && { stopSequences: options.stop }),
    ...(prompt && {
      systemInstruction: relocation?.remainingPrompt ?? prompt.instructions,
    }),
    ...(context.tools && context.tools.length > 0 && { tools: convertGoogleTools(context.tools) }),
  };

  if (context.tools && context.tools.length > 0 && options.toolChoice) {
    const choice = options.toolChoice;
    config.toolConfig = {
      functionCallingConfig: {
        mode:
          choice === "none"
            ? FunctionCallingConfigMode.NONE
            : choice === "any"
              ? FunctionCallingConfigMode.ANY
              : FunctionCallingConfigMode.AUTO,
      },
    };
  } else {
    config.toolConfig = undefined;
  }

  if (options.signal) {
    if (options.signal.aborted) {
      throw new Error("Request aborted");
    }
    config.abortSignal = options.signal;
  }

  const requestParams = {
    model: model.id,
    contents,
    config,
  };
  if (trackedHistoricalAudio && !historicalAudio) {
    enforceGoogleSdkAudioBudget(requestParams, trackedHistoricalAudio);
  }
  return requestParams;
}

export function buildGoogleGenerationConfig(
  model: Pick<Model, "id" | "reasoning" | "maxTokens" | "thinkingLevelMap">,
  thinking: GoogleThinkingOptions | undefined,
  maxTokens: number | undefined,
): Pick<GenerateContentConfig, "maxOutputTokens" | "thinkingConfig"> {
  let thinkingConfig: ThinkingConfig | undefined;
  if (model.reasoning && thinking) {
    if (thinking.enabled) {
      thinkingConfig = { includeThoughts: true };
      if (thinking.level !== undefined) {
        const effort = {
          MINIMAL: "minimal",
          LOW: "low",
          MEDIUM: "medium",
          HIGH: "high",
          XHIGH: "xhigh",
          THINKING_LEVEL_UNSPECIFIED: undefined,
        } as const;
        const level = effort[thinking.level];
        thinkingConfig.thinkingLevel = level
          ? getGoogleThinkingLevel(level, model)
          : ThinkingLevel.THINKING_LEVEL_UNSPECIFIED;
      } else if (thinking.budgetTokens !== undefined) {
        if (isGoogleThinkingLevelModel(model) && thinking.budgetTokens >= 0) {
          const budget = thinking.budgetTokens;
          thinkingConfig.thinkingLevel = getGoogleThinkingLevel(
            budget === 0 ? "minimal" : budget <= 2048 ? "low" : budget <= 8192 ? "medium" : "high",
            model,
          );
        } else {
          thinkingConfig.thinkingBudget = thinking.budgetTokens;
        }
      }
    } else {
      thinkingConfig = getDisabledGoogleThinkingConfig(model);
    }
    if (model.id.toLowerCase().includes("gemini-2.5-pro") && thinkingConfig.thinkingBudget === 0) {
      delete thinkingConfig.thinkingBudget;
    }
  }

  let maxOutputTokens = maxTokens;
  if (maxTokens !== undefined && model.reasoning) {
    if (model.id.toLowerCase().includes("gemini-2.5-pro") && thinking?.enabled === false) {
      thinkingConfig = { thinkingBudget: 128 };
    } else if (
      model.id.toLowerCase().includes("gemini-2.5-pro") &&
      thinking?.budgetTokens === 0 &&
      thinkingConfig
    ) {
      thinkingConfig.thinkingBudget = 128;
    }
    const budget = thinkingConfig?.thinkingBudget;
    if (thinkingConfig && budget !== undefined && budget >= 0) {
      const adjusted = adjustMaxTokensForThinking(maxTokens, model.maxTokens, "low", {
        low: budget,
      });
      maxOutputTokens = adjusted.maxTokens;
      thinkingConfig.thinkingBudget = adjusted.thinkingBudget;
    }
  }
  return {
    ...(maxOutputTokens !== undefined && { maxOutputTokens }),
    ...(thinkingConfig && Object.keys(thinkingConfig).length > 0 && { thinkingConfig }),
  };
}

function isAdaptiveGoogleReasoningLevel(value: unknown): value is "adaptive" {
  return value === "adaptive";
}

function buildGoogleThinking(
  model: Model,
  options: SimpleStreamOptions | undefined,
  interactions: boolean,
): GoogleThinkingOptions {
  const disabled = (): GoogleThinkingOptions => {
    const level =
      interactions && model.reasoning
        ? getDisabledGoogleThinkingConfig(model).thinkingLevel
        : undefined;
    return { enabled: false, ...(level ? { level } : {}) };
  };
  if (!options?.reasoning || options.reasoning === "off") {
    return disabled();
  }
  if (isAdaptiveGoogleReasoningLevel(options.reasoning)) {
    if (!model.reasoning) {
      return { enabled: false };
    }
    if (isGoogleGemini25ThinkingBudgetModel(model.id)) {
      return { enabled: true, budgetTokens: -1 };
    }
  }

  const clampedReasoning = clampThinkingLevel(
    model,
    isAdaptiveGoogleReasoningLevel(options.reasoning) ? "medium" : options.reasoning,
  );
  if (clampedReasoning === "off") {
    return disabled();
  }
  if (interactions && model.thinkingLevelMap?.[clampedReasoning] === "xhigh") {
    return { enabled: true, level: ThinkingLevel.XHIGH };
  }
  const levelEffort: GoogleThinkingEffort = clampedReasoning === "max" ? "high" : clampedReasoning;

  if (interactions || isGoogleThinkingLevelModel(model) || isGemma4Model(model)) {
    return {
      enabled: true,
      level: getGoogleThinkingLevel(levelEffort, model),
    };
  }
  const effort: ClampedGoogleThinkingLevel = levelEffort === "xhigh" ? "high" : levelEffort;

  const customBudgets = options.thinkingBudgets;
  let budgetTokens: number | undefined;
  if (customBudgets?.[effort] !== undefined) {
    budgetTokens = customBudgets[effort];
  } else {
    const isPro = model.id.includes("2.5-pro");
    if (isPro || model.id.includes("2.5-flash")) {
      const budgets: Record<ClampedGoogleThinkingLevel, number> = {
        minimal: !isPro && model.id.includes("2.5-flash-lite") ? 512 : 128,
        low: 2048,
        medium: 8192,
        high: isPro ? 32768 : 24576,
      };
      budgetTokens = budgets[effort];
    }
  }
  return { enabled: true, budgetTokens };
}

export function buildGoogleSimpleThinking(
  model: Model,
  options: SimpleStreamOptions | undefined,
): GoogleThinkingOptions {
  return buildGoogleThinking(model, options, false);
}

export function buildGoogleInteractionsSimpleThinking<T extends GoogleApiType>(
  model: Model<T>,
  options: SimpleStreamOptions | undefined,
): GoogleThinkingOptions {
  return buildGoogleThinking(model, options, true);
}

function getDisabledGoogleThinkingConfig(
  model: Pick<Model, "id" | "thinkingLevelMap">,
): ThinkingConfig {
  if (isGoogleThinkingLevelModel(model)) {
    return {
      thinkingLevel: googleModelSupportsMinimalThinking(model)
        ? ThinkingLevel.MINIMAL
        : ThinkingLevel.LOW,
    };
  }
  if (isGemma4Model(model) || model.id.toLowerCase().includes("gemini-2.5-pro")) {
    return {};
  }

  return { thinkingBudget: 0 };
}

/** @internal Directly tested provider implementation detail. */
function isGemma4Model(model: Pick<Model, "id">): boolean {
  return /gemma-?4/.test(model.id.toLowerCase());
}

function getGoogleThinkingLevel(
  effort: GoogleThinkingEffort,
  model: Pick<Model, "id" | "thinkingLevelMap">,
): ThinkingLevel {
  if (
    effort === "xhigh" &&
    isGoogleThinkingLevelModel(model) &&
    googleSupportsXHighThinking(model)
  ) {
    return ThinkingLevel.XHIGH;
  }
  if (isGemma4Model(model)) {
    return effort === "minimal" || effort === "low" ? ThinkingLevel.MINIMAL : ThinkingLevel.HIGH;
  }
  switch (effort) {
    case "minimal":
      return googleModelSupportsMinimalThinking(model) ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW;
    case "low":
      return ThinkingLevel.LOW;
    case "medium":
      return ThinkingLevel.MEDIUM;
    case "high":
    case "xhigh":
      return ThinkingLevel.HIGH;
  }
  return ThinkingLevel.HIGH;
}
