import { omitNullRequestHeaders } from "@openclaw/llm-core";
import { recordAssistantToolSnapshot } from "@openclaw/llm-core/event-stream";
import { asNonNegativeInteger } from "@openclaw/normalization-core/number-coercion";
import {
  asOptionalRecord,
  asRecord,
  readStringField,
} from "@openclaw/normalization-core/record-coerce";
import { getEnvApiKey } from "../env-api-keys.js";
import { getAiTransportHost, resolveAiTransportHeaderSentinels } from "../host.js";
import { applyProviderReportedUsageCost, calculateCost } from "../model-utils.js";
import { resolveProviderContext, PROVIDER_MODEL_INPUT } from "../provider-types.js";
import { createAssistantOutput } from "../transports/assistant-output.js";
import { buildGuardedModelFetch, resolveModelRequestTimeoutMs } from "../transports/host-policy.js";
import { parseJsonPreservingUnsafeIntegers } from "../transports/json-unsafe-integers.js";
import { prepareFinalModelRequestJson } from "../transports/model-request-body.js";
import {
  awaitProviderLifecycleCallback,
  coalesceSseReadEvents,
  decodeSseFrames,
  failTransportStream,
  iterateModelStream,
  iterateSseEvents,
  notifyProviderHttpResponse,
  notifyProviderStreamOpened,
  parseTerminalToolCallArguments,
  throwIfModelStreamAborted,
  transportAbortError,
} from "../transports/transport-stream-shared.js";
import { readProviderErrorSnippet, streamFragmentError } from "../transports/transport-utils.js";
import type {
  Model,
  ModelRequestHeaders,
  SimpleStreamOptions,
  StreamFunction,
  TextContent,
  ThinkingContent,
  ToolCall,
  Usage,
} from "../types.js";
import { AssistantMessageEventStream } from "../utils/event-stream.js";
import {
  buildGoogleInteractionsParams,
  normalizeGoogleInteractionsToolChoice,
  resolveGoogleApiClientHeaders,
  type GoogleInteractionsOptions,
  type GoogleInteractionsRequestBody,
} from "./google-interactions-request.js";
import { buildGoogleInteractionsSimpleThinking, type GoogleApiType } from "./google-shared.js";
import { mapGoogleToolArguments } from "./google-tool-parameters.js";
import {
  GOOGLE_VIDEO_SLOT_OMISSION,
  materializeGoogleVideoSlots,
  type GoogleVideoSlots,
} from "./google-video-slots.js";
import { buildBaseOptions } from "./simple-options.js";

let toolCallCounter = 0;

function resolveGoogleInteractionsApiKey<T extends GoogleApiType>(
  model: Model<T>,
  options?: Pick<GoogleInteractionsOptions, "apiKey">,
): string {
  return (
    options?.apiKey ||
    getEnvApiKey(model.provider) ||
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    ""
  );
}

function logGoogleInteractionsDebug(message: string, data?: Record<string, unknown>): void {
  getAiTransportHost().logDebug("google-interactions", () => ({ message, data }));
}

type GoogleInteractionsSseEvent = {
  event: Record<string, unknown>;
  eventType: unknown;
  data: string;
};

type GoogleInteractionsSseTextDelta = GoogleInteractionsSseEvent & {
  event: { delta: { text: string } };
};

function parseGoogleInteractionsSseFrame(
  frame: string,
  terminated: boolean,
): GoogleInteractionsSseEvent | "done" | null {
  if (!terminated && !/[\r\n]$/.test(frame)) {
    return null;
  }
  const data = frame
    .split(/\r\n|\r|\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5))
    .join("\n")
    .trim();
  if (!data || data === "[DONE]") {
    return data === "[DONE]" ? "done" : null;
  }
  let event: Record<string, unknown>;
  try {
    event = asRecord(parseJsonPreservingUnsafeIntegers(data));
  } catch (error) {
    throw streamFragmentError(error);
  }
  const eventType = event.event_type || event.type;
  logGoogleInteractionsDebug("stream event", {
    eventType: typeof eventType === "string" ? eventType : "unknown",
  });
  return { event, eventType, data };
}

function isGoogleInteractionsSseTextDelta(
  record: GoogleInteractionsSseEvent | "done" | null,
): record is GoogleInteractionsSseTextDelta {
  if (!record || record === "done" || record.eventType !== "step.delta") {
    return false;
  }
  const delta = asOptionalRecord(record.event.delta);
  return delta?.type === "text" && typeof delta.text === "string";
}

function mergeGoogleInteractionsSseTextDeltas(
  previous: GoogleInteractionsSseTextDelta,
  current: GoogleInteractionsSseTextDelta,
): boolean {
  const a = previous.event;
  const b = current.event;
  if (
    a.index !== b.index ||
    a.step_index !== b.step_index ||
    a.step_id !== b.step_id ||
    a.content_index !== b.content_index ||
    a.item_id !== b.item_id
  ) {
    return false;
  }
  a.delta.text += b.delta.text;
  return true;
}

function joinTextParts(value: unknown): string {
  return Array.isArray(value)
    ? value.map((content) => readStringField(asOptionalRecord(content), "text") ?? "").join("")
    : "";
}

function readInteractionModelObservation(wireEvent: string) {
  let interaction: Record<string, unknown> | undefined;
  try {
    interaction = asOptionalRecord(asOptionalRecord(JSON.parse(wireEvent))?.interaction);
  } catch {
    return undefined;
  }
  if (!interaction) {
    return undefined;
  }
  const { id, model } = interaction;
  if (
    (id !== undefined && typeof id !== "string") ||
    (model !== undefined && typeof model !== "string")
  ) {
    return undefined;
  }
  return { id: id?.trim() ? id : undefined, model: model?.trim() || undefined };
}

function isGoogleInteractionsRequestBody(value: unknown): value is GoogleInteractionsRequestBody {
  const record = asOptionalRecord(value);
  if (!record) {
    return false;
  }
  return (
    typeof record.model === "string" &&
    Array.isArray(record.input) &&
    typeof record.store === "boolean" &&
    typeof record.stream === "boolean"
  );
}

function applyGoogleServiceTierPricing(
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number },
  tier: string | undefined,
): void {
  const multiplier = tier === "priority" ? 1.8 : tier === "flex" ? 0.5 : 1;
  if (multiplier === 1) {
    return;
  }
  cost.input *= multiplier;
  cost.output *= multiplier;
  cost.cacheRead *= multiplier;
  cost.cacheWrite *= multiplier;
  cost.total = cost.input + cost.output + cost.cacheRead + cost.cacheWrite;
}

function normalizeGoogleInteractionsBaseUrl(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, "");
  return /^https:\/\/generativelanguage\.googleapis\.com$/i.test(normalized)
    ? "https://generativelanguage.googleapis.com/v1beta"
    : normalized;
}

export function buildGooglePerUserQuotaRequest(params: {
  baseUrl: string;
  accessToken: string;
  headers: ModelRequestHeaders;
  userAgent: string | null;
}): { url: string; headers: ModelRequestHeaders } {
  const { headers } = params;
  for (const name of Object.keys(headers)) {
    if (
      [
        "x-goog-api-key",
        "x-goog-user-project",
        "dpop",
        "authorization",
        "content-type",
        "user-agent",
      ].includes(name.toLowerCase())
    ) {
      delete headers[name];
    }
  }
  headers.Authorization = `Bearer ${params.accessToken}`;
  headers["Content-Type"] = "application/json";
  headers["User-Agent"] = params.userAgent;
  return {
    url: `${normalizeGoogleInteractionsBaseUrl(params.baseUrl)}/interactions:createPerUserQuota`,
    headers,
  };
}

export function readGooglePlanErrorCode(
  errorText: string,
  status: number,
  modelId: string,
):
  | "google_plan_not_on_plan"
  | "google_plan_region_unsupported"
  | "google_plan_allowance_exhausted"
  | "google_plan_unavailable"
  | "google_plan_permission_propagating"
  | undefined {
  if (status === 503 || status === 504) {
    return "google_plan_unavailable";
  }
  if (
    status === 403 &&
    /\bpropagation of the new permission may take a few minutes\b/i.test(errorText) &&
    !/ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficient authentication scopes|SERVICE_DISABLED|OAuth client is not authorized/i.test(
      errorText,
    )
  ) {
    return "google_plan_permission_propagating";
  }
  if (status !== 400 && status !== 429) {
    return undefined;
  }
  let error: Record<string, unknown> | undefined;
  try {
    const json = errorText.trimStart();
    const parsed = parseJsonPreservingUnsafeIntegers(
      json.startsWith("{") || json.startsWith("[")
        ? json
        : (/^data:\s*(.+)$/m.exec(json)?.[1] ?? json),
    );
    const envelope = asOptionalRecord(Array.isArray(parsed) ? parsed[0] : parsed);
    error = asOptionalRecord(envelope?.error) ?? envelope;
  } catch {
    error = undefined;
  }
  if (status === 400) {
    const message = readStringField(error, "message");
    if (
      error?.code === "invalid_request" &&
      message === `Model ${modelId} is not supported for per-user quota requests.`
    ) {
      return "google_plan_not_on_plan";
    }
    if (
      (error?.code === "invalid_request" ||
        error?.code === "failed_precondition" ||
        error?.code === 400) &&
      (message === "User location is not supported" ||
        message === "User location is not supported for the API use.")
    ) {
      return "google_plan_region_unsupported";
    }
    return undefined;
  }
  let minuteQuota = false;
  let monthlyQuota = false;
  let zeroQuota = false;
  for (const value of Array.isArray(error?.details) ? error.details : []) {
    const detail = asOptionalRecord(value);
    let identifiers: unknown[] = [];
    if (detail?.["@type"] === "type.googleapis.com/google.rpc.QuotaFailure") {
      identifiers = (Array.isArray(detail.violations) ? detail.violations : []).flatMap(
        (violation) => {
          const quota = asOptionalRecord(violation);
          zeroQuota ||= quota?.quotaValue === 0 || quota?.quotaValue === "0";
          return [quota?.quotaId, quota?.quotaMetric];
        },
      );
    } else if (detail?.["@type"] === "type.googleapis.com/google.rpc.ErrorInfo") {
      const metadata = asOptionalRecord(detail.metadata);
      identifiers = [detail.reason, metadata?.quota_limit, metadata?.quota_metric];
    }
    for (const identifier of identifiers) {
      if (typeof identifier !== "string") {
        continue;
      }
      if (/month|per[_-]?30[_-]?days/i.test(identifier)) {
        monthlyQuota = true;
      }
      minuteQuota ||= /per[_-]?minute/i.test(identifier);
    }
  }
  if (zeroQuota) {
    return "google_plan_not_on_plan";
  }
  return monthlyQuota ||
    (!minuteQuota &&
      /\bmonthly\b.*\b(?:allowance|limit)\b|\b(?:allowance|limit)\b.*\bmonthly\b|\bAI Ultra\b.*\ballowance\b/i.test(
        readStringField(error, "message") ?? errorText,
      ))
    ? "google_plan_allowance_exhausted"
    : undefined;
}

export const streamGoogleInteractions: StreamFunction<
  "google-interactions",
  GoogleInteractionsOptions
> = (model, context, options) => {
  const stream = new AssistantMessageEventStream();
  const output = createAssistantOutput(model, "google-interactions");

  void (async () => {
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    try {
      const host = getAiTransportHost();
      const unresolvedApiKey = resolveGoogleInteractionsApiKey(model, options);
      const apiKey = host.resolveSecretSentinel(unresolvedApiKey);
      if (!apiKey.trim()) {
        throw new Error(`No API key for provider: ${model.provider}`);
      }
      const providerInput = options?.[PROVIDER_MODEL_INPUT] ?? model.input;
      const providerContext =
        providerInput.includes("video") || providerInput.includes("audio")
          ? await resolveProviderContext(context, options)
          : context;
      const videoSlots: GoogleVideoSlots = new Map();
      let body = buildGoogleInteractionsParams(model, providerContext, options, videoSlots);
      const finalJson = prepareFinalModelRequestJson(options);
      const nextBody = await awaitProviderLifecycleCallback(
        options?.onPayload ? () => options.onPayload?.(body, model) : undefined,
        options?.signal,
      );
      if (nextBody !== undefined) {
        if (!isGoogleInteractionsRequestBody(nextBody)) {
          throw new Error("Google Interactions onPayload returned an invalid request body");
        }
        body = nextBody;
      }
      const optionRecord = asRecord(options);
      const metadata = asRecord(optionRecord.videoMetadata ?? optionRecord.video_metadata);
      const processing: Record<string, unknown> = {};
      for (const [camel, snake] of [
        ["startOffset", "start_offset"],
        ["endOffset", "end_offset"],
        ["fps", "fps"],
      ] as const) {
        const value = metadata[camel] ?? metadata[snake];
        if (value !== undefined) {
          processing[snake] = value;
        }
      }
      materializeGoogleVideoSlots(
        body,
        videoSlots,
        (slot, video) => {
          Object.assign(slot, {
            type: "video",
            mime_type: video.mimeType,
            data: video.data,
            ...(Object.keys(processing).length > 0
              ? { processing: { type: "static", ...processing } }
              : {}),
          });
        },
        (part) => {
          if (part.type === "video") {
            Object.keys(part).forEach((key) => Reflect.deleteProperty(part, key));
            Object.assign(part, { type: "text", text: GOOGLE_VIDEO_SLOT_OMISSION });
          }
        },
      );

      const baseUrl = normalizeGoogleInteractionsBaseUrl(
        model.baseUrl || "https://generativelanguage.googleapis.com/v1beta",
      );

      const googleClientHeaders = resolveGoogleApiClientHeaders({
        baseUrl,
        model,
        perUserQuota: options?.perUserQuota,
      });

      const headers = resolveAiTransportHeaderSentinels({
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
        "Api-Revision": "2026-05-20",
        ...googleClientHeaders,
        ...model.headers,
        ...options?.headers,
      }) ?? { "Content-Type": "application/json", "x-goog-api-key": apiKey };
      const request = options?.perUserQuota
        ? buildGooglePerUserQuotaRequest({
            baseUrl,
            accessToken: apiKey,
            headers,
            userAgent: googleClientHeaders["User-Agent"] ?? null,
          })
        : { url: `${baseUrl}/interactions?alt=sse`, headers };
      const { url } = request;

      logGoogleInteractionsDebug("request", {
        method: "POST",
        url,
        model: model.id,
        inputSteps: body.input.length,
        tools: body.tools?.length ?? 0,
      });

      const timeoutMs = options?.perUserQuota
        ? (resolveModelRequestTimeoutMs(model, options?.timeoutMs) ?? 3_600_000)
        : options?.timeoutMs;
      const guardedFetch = buildGuardedModelFetch({ ...model, baseUrl }, timeoutMs, {
        sanitizeSse: true,
      });
      const response = await guardedFetch(url, {
        method: "POST",
        headers: omitNullRequestHeaders(request.headers),
        body: finalJson ? await finalJson(JSON.stringify(body)) : JSON.stringify(body),
        signal: options?.signal,
      });
      await notifyProviderHttpResponse({ options, response, model });

      logGoogleInteractionsDebug("response", {
        status: response.status,
        statusText: response.statusText,
      });

      if (!response.ok) {
        const errorText =
          (await readProviderErrorSnippet(response, "Google Interactions API")) ?? "";
        logGoogleInteractionsDebug("request failed", {
          status: response.status,
        });
        const planErrorCode = options?.perUserQuota
          ? readGooglePlanErrorCode(errorText, response.status, model.id)
          : undefined;
        throw Object.assign(
          new Error(`Google Interactions API error HTTP ${response.status}: ${errorText}`),
          {
            status: response.status,
            headers: response.headers,
            ...(planErrorCode
              ? {
                  code: planErrorCode,
                  ...(planErrorCode === "google_plan_allowance_exhausted"
                    ? { type: "usage_limit_reached" }
                    : {}),
                }
              : {}),
          },
        );
      }

      if (!response.body) {
        throw new Error("Google Interactions API returned empty response body");
      }

      reader = response.body.getReader();
      await notifyProviderStreamOpened({
        options,
        cancelStream: () => reader?.cancel(),
      });
      throwIfModelStreamAborted(options?.signal);
      stream.push({ type: "start", partial: output });
      let currentBlock: TextContent | ThinkingContent | ToolCall | null = null;
      const toolTiming: { confirmed?: boolean } = {};
      let currentBlockIndex = -1;
      let latestThoughtSignature: string | undefined;
      const usage: Record<string, number | undefined> = {};
      // Step and completion usage are cumulative. Replace only the fields the
      // provider reports, and discard an older total when its components change.
      const updateUsage = (next: Record<string, unknown> | undefined) => {
        if (!next) {
          return;
        }
        for (const key of [
          "total_input_tokens",
          "total_output_tokens",
          "total_thought_tokens",
          "total_tool_use_tokens",
          "total_cached_tokens",
          "total_tokens",
        ]) {
          const value = asNonNegativeInteger(next[key]);
          if (value === undefined || usage[key] === value) {
            continue;
          }
          if (key !== "total_cached_tokens" && key !== "total_tokens") {
            usage.total_tokens = undefined;
          }
          usage[key] = value;
        }
      };

      const endCurrentBlock = (settleTiming = true) => {
        if (!currentBlock) {
          return;
        }
        if (currentBlock.type === "toolCall") {
          try {
            if (currentBlock.partialJson?.trim()) {
              currentBlock.arguments = parseTerminalToolCallArguments(currentBlock.partialJson);
            }
            currentBlock.arguments = mapGoogleToolArguments(
              providerContext.tools,
              currentBlock.name,
              currentBlock.arguments,
              "decode",
            );
          } catch (error) {
            if (settleTiming) {
              toolTiming.confirmed = false;
            }
            throw error;
          }
          delete currentBlock.partialJson;
          const completion = {
            type: "toolcall_end" as const,
            contentIndex: currentBlockIndex,
            toolCall: currentBlock,
            partial: output,
          };
          recordAssistantToolSnapshot(stream, completion, toolTiming);
          stream.push(completion);
        } else {
          if (currentBlock.type === "thinking") {
            if (!currentBlock.thinkingSignature && latestThoughtSignature) {
              currentBlock.thinkingSignature = latestThoughtSignature;
            }
            latestThoughtSignature = undefined;
          }
          stream.push({
            type: currentBlock.type === "text" ? "text_end" : "thinking_end",
            contentIndex: currentBlockIndex,
            content: currentBlock.type === "text" ? currentBlock.text : currentBlock.thinking,
            partial: output,
          });
        }
        currentBlock = null;
      };

      const startTextBlock = (type: "text" | "thinking", text = "") => {
        endCurrentBlock();
        currentBlockIndex = output.content.length;
        const block: TextContent | ThinkingContent =
          type === "text"
            ? { type, text }
            : {
                type,
                thinking: text,
                ...(latestThoughtSignature ? { thinkingSignature: latestThoughtSignature } : {}),
              };
        output.content.push(block);
        stream.push({
          type: type === "text" ? "text_start" : "thinking_start",
          contentIndex: currentBlockIndex,
          partial: output,
        });
        if (text) {
          stream.push({
            type: type === "text" ? "text_delta" : "thinking_delta",
            contentIndex: currentBlockIndex,
            delta: text,
            buffered: true,
            partial: output,
          });
        }
        return block;
      };

      const appendTextDelta = (type: "text" | "thinking", text: string) => {
        if (!text) {
          return;
        }
        const block = currentBlock?.type === type ? currentBlock : startTextBlock(type);
        currentBlock = block;
        if (block.type === "text") {
          block.text += text;
        } else {
          block.thinking += text;
        }
        stream.push({
          type: type === "text" ? "text_delta" : "thinking_delta",
          contentIndex: currentBlockIndex,
          delta: text,
          partial: output,
        });
      };

      const startToolCallBlock = (
        source: Record<string, unknown> | undefined,
        args: Record<string, unknown> = {},
      ) => {
        endCurrentBlock();
        currentBlockIndex = output.content.length;
        const name = readStringField(source, "name") ?? "tool";
        const toolCall: ToolCall = {
          type: "toolCall",
          id: readStringField(source, "id") ?? `${name}_${Date.now()}_${++toolCallCounter}`,
          name,
          arguments: args,
          partialJson: Object.keys(args).length > 0 ? JSON.stringify(args) : "",
        };
        output.content.push(toolCall);
        const start = {
          type: "toolcall_start" as const,
          contentIndex: currentBlockIndex,
          ...(toolCall.partialJson ? { buffered: true as const } : {}),
          partial: output,
        };
        if (start.buffered) {
          recordAssistantToolSnapshot(stream, start, toolTiming);
        }
        stream.push(start);
        return toolCall;
      };

      let sawCreation = false;
      let terminalAt: number | undefined;
      let ambiguousInteraction = false;
      let creationModel: ReturnType<typeof readInteractionModelObservation>;
      let completionModel: ReturnType<typeof readInteractionModelObservation>;
      const events = coalesceSseReadEvents(
        decodeSseFrames(parseGoogleInteractionsSseFrame),
        isGoogleInteractionsSseTextDelta,
        mergeGoogleInteractionsSseTextDeltas,
      );
      for await (const record of iterateModelStream(
        iterateSseEvents(reader.read.bind(reader), events),
        options?.signal,
      )) {
        throwIfModelStreamAborted(options?.signal);
        if (!record) {
          continue;
        }
        if (record === "done") {
          break;
        }
        const { event, eventType, data: dataStr } = record;

        if (eventType === "error") {
          toolTiming.confirmed = false;
          const providerError = asOptionalRecord(event.error);
          const message =
            readStringField(providerError, "message") ?? "Google Interactions stream failed";
          const error = Object.assign(new Error(message), {
            code: readStringField(providerError, "code"),
            type: "google_interactions_stream_error",
          });
          throw error;
        } else if (eventType === "interaction.created") {
          ambiguousInteraction ||= sawCreation || terminalAt !== undefined;
          sawCreation = true;
          creationModel = readInteractionModelObservation(dataStr);
        } else if (eventType === "step.delta") {
          const delta = asOptionalRecord(event.delta);
          const deltaType = delta?.type;

          if (deltaType === "text") {
            appendTextDelta("text", readStringField(delta, "text") ?? "");
          } else if (
            deltaType === "thought" ||
            deltaType === "thought_summary" ||
            deltaType === "raw_thought"
          ) {
            let thinkingText = "";
            if (typeof delta?.text === "string") {
              thinkingText = delta.text;
            } else if (typeof delta?.content === "string") {
              thinkingText = delta.content;
            } else if (Array.isArray(delta?.content)) {
              thinkingText = joinTextParts(delta.content);
            } else {
              thinkingText = readStringField(asOptionalRecord(delta?.content), "text") ?? "";
            }
            appendTextDelta("thinking", thinkingText);
          } else if (
            deltaType === "thought_signature" ||
            (delta && typeof delta.signature === "string" && !delta.text)
          ) {
            const signature = readStringField(delta, "signature") ?? "";
            if (signature) {
              latestThoughtSignature = signature;
              if (currentBlock?.type === "thinking") {
                currentBlock.thinkingSignature = signature;
              } else {
                const lastThinking = output.content.findLast(
                  (block): block is ThinkingContent => block.type === "thinking",
                );
                if (lastThinking && !lastThinking.thinkingSignature) {
                  lastThinking.thinkingSignature = signature;
                } else if (!lastThinking) {
                  output.content.push({
                    type: "thinking",
                    thinking: "",
                    thinkingSignature: signature,
                  });
                }
              }
            }
          } else if (deltaType === "arguments" || deltaType === "arguments_delta") {
            const argText =
              readStringField(delta, "arguments") ?? readStringField(delta, "text") ?? "";
            if (currentBlock?.type !== "toolCall") {
              currentBlock = startToolCallBlock(delta);
            }
            const streamedToolName = readStringField(delta, "name");
            if (streamedToolName && (!currentBlock.name || currentBlock.name === "tool")) {
              currentBlock.name = streamedToolName;
            }
            const streamedToolCallId = readStringField(delta, "id");
            if (streamedToolCallId) {
              currentBlock.id = streamedToolCallId;
            }
            currentBlock.partialJson = (currentBlock.partialJson ?? "") + argText;
            const preview = {
              type: "toolcall_delta" as const,
              contentIndex: currentBlockIndex,
              delta: argText,
              partial: output,
            };
            recordAssistantToolSnapshot(stream, preview, toolTiming);
            stream.push(preview);
          }
        } else if (eventType === "step.start") {
          const step = asOptionalRecord(event.step);
          if (step?.type === "thought") {
            const stepSignature = readStringField(step, "signature");
            if (stepSignature) {
              latestThoughtSignature = stepSignature;
            }
            const initialThinking = joinTextParts(step.summary);
            if (currentBlock?.type !== "thinking") {
              currentBlock = startTextBlock("thinking", initialThinking);
            }
          } else if (step?.type === "model_output") {
            currentBlock = startTextBlock("text", joinTextParts(step.content));
          } else if (step?.type === "function_call") {
            currentBlock = startToolCallBlock(step, asRecord(step.arguments));
          }
        } else if (eventType === "step.stop") {
          updateUsage(asOptionalRecord(event.usage));
          endCurrentBlock();
        } else if (eventType === "interaction.completed" || eventType === "interaction.complete") {
          ambiguousInteraction ||= terminalAt !== undefined;
          terminalAt ??= Date.now();
          completionModel = readInteractionModelObservation(dataStr);
          const interaction = asOptionalRecord(event.interaction) ?? event;
          const interactionUsage = asOptionalRecord(interaction.usage);
          updateUsage(interactionUsage);
          const promptTokens = usage.total_input_tokens ?? 0;
          const cacheRead = usage.total_cached_tokens ?? 0;
          const candidatesTokens = usage.total_output_tokens ?? 0;
          const thoughtTokens = usage.total_thought_tokens ?? 0;
          const toolUseTokens = usage.total_tool_use_tokens ?? 0;
          const outputTokens = candidatesTokens + thoughtTokens;
          const totalTokens = usage.total_tokens ?? promptTokens + outputTokens + toolUseTokens;

          const measured =
            typeof usage.total_input_tokens === "number" &&
            typeof usage.total_output_tokens === "number";
          const contextPromptTokens = promptTokens + toolUseTokens;
          // Thinking stays in output for billing and is reported as reasoning, like Responses.
          const interactionUsageOutput: Usage & { reasoningTokens?: number } = {
            ...(typeof usage.total_thought_tokens === "number"
              ? { reasoningTokens: thoughtTokens }
              : {}),
            usageReport: { state: measured ? "available" : "unavailable" },
            input: Math.max(0, promptTokens - cacheRead) + toolUseTokens,
            output: outputTokens,
            cacheRead,
            cacheWrite: 0,
            cacheTelemetry: {
              state: usage.total_cached_tokens === undefined ? "unavailable" : "available",
            },
            contextUsage:
              asNonNegativeInteger(interactionUsage?.total_input_tokens) !== undefined &&
              asNonNegativeInteger(interactionUsage?.total_output_tokens) !== undefined &&
              promptTokens > 0
                ? {
                    state: "available",
                    promptTokens: contextPromptTokens,
                    totalTokens: contextPromptTokens + outputTokens,
                  }
                : { state: "unavailable" },
            totalTokens,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          };
          output.usage = interactionUsageOutput;
          if (options?.perUserQuota) {
            applyProviderReportedUsageCost(output.usage, 0);
          } else if (model.cost) {
            calculateCost(model, output.usage);
            applyGoogleServiceTierPricing(
              output.usage.cost,
              response.headers.get("x-gemini-service-tier") ??
                readStringField(interaction, "service_tier") ??
                body.service_tier,
            );
          }

          const status = typeof interaction.status === "string" ? interaction.status : "completed";
          if (status === "completed" || status === "requires_action") {
            const hasToolCalls = output.content.some((b) => b.type === "toolCall");
            output.stopReason = hasToolCalls ? "toolUse" : "stop";
          } else {
            toolTiming.confirmed = false;
            if (status !== "incomplete") {
              throw new Error(`Google Interactions API completed with status: ${status}`);
            }
            output.stopReason = "length";
          }
        }
      }

      throwIfModelStreamAborted(options?.signal);

      endCurrentBlock(terminalAt !== undefined && output.stopReason === "toolUse");

      if (terminalAt === undefined) {
        throw Object.assign(new Error("Google Interactions stream ended before a terminal event"), {
          code: "STREAM_INCOMPLETE",
          type: "google_incomplete_stream",
        });
      }

      if (
        !ambiguousInteraction &&
        completionModel &&
        (!sawCreation || (creationModel && creationModel.id === completionModel.id))
      ) {
        const created = creationModel?.model;
        const completed = completionModel.model;
        const reported = completed ?? created;
        if (
          reported &&
          (created === completed || (completionModel.id && (!created || !completed)))
        ) {
          output.responseModel = reported;
        }
      }

      if (latestThoughtSignature) {
        for (const block of output.content) {
          if (block.type === "thinking" && !block.thinkingSignature) {
            block.thinkingSignature = latestThoughtSignature;
          }
        }
      }

      if (output.stopReason === "aborted" || output.stopReason === "error") {
        throw new Error("An unknown error occurred");
      }

      toolTiming.confirmed = output.stopReason === "toolUse";
      stream.push(
        {
          type: "done",
          reason: output.stopReason,
          message: output,
        },
        terminalAt,
      );
      stream.end();
    } catch (error) {
      const failure = options?.signal?.aborted ? transportAbortError(options.signal) : error;
      for (const block of output.content) {
        if (block.type === "toolCall") {
          delete block.partialJson;
        }
      }
      failTransportStream({ stream, output, signal: options?.signal, error: failure });
    } finally {
      if (reader) {
        const cancellation = reader.cancel().catch(() => undefined);
        reader.releaseLock();
        getAiTransportHost().observePendingProviderWork?.(cancellation);
      }
    }
  })();

  return stream;
};

export const streamSimpleGoogleInteractions: StreamFunction<
  "google-interactions",
  SimpleStreamOptions
> = (model, context, options) => {
  const apiKey = resolveGoogleInteractionsApiKey(model, options);
  if (!apiKey) {
    throw new Error(`No API key for provider: ${model.provider}`);
  }

  const base = buildBaseOptions(model, options, apiKey);
  const record = asRecord(options);
  const toolChoice = normalizeGoogleInteractionsToolChoice(record.toolChoice);
  const videoMetadata = record.videoMetadata ?? record.video_metadata;
  return streamGoogleInteractions(model, context, {
    ...base,
    ...(typeof record.perUserQuota === "boolean" ? { perUserQuota: record.perUserQuota } : {}),
    ...(typeof record.streamFunctionCallArguments === "boolean"
      ? { streamFunctionCallArguments: record.streamFunctionCallArguments }
      : {}),
    ...(typeof record.topP === "number" ? { topP: record.topP } : {}),
    ...(typeof record.seed === "number" ? { seed: record.seed } : {}),
    thinking: buildGoogleInteractionsSimpleThinking(model, options),
    ...(toolChoice ? { toolChoice } : {}),
    ...(videoMetadata !== undefined ? { videoMetadata } : {}),
  });
};
