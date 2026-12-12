import { GEN_AI_OPERATION_NAME_VALUE_INVOKE_AGENT } from "@opentelemetry/semantic-conventions/incubating";
import { normalizeDiagnosticValue } from "openclaw/plugin-sdk/diagnostic-runtime";
import type { DiagnosticEventPayload } from "openclaw/plugin-sdk/diagnostic-runtime";
import {
  asNonNegativeFiniteNumber,
  asPositiveFiniteNumber,
} from "openclaw/plugin-sdk/number-runtime";
import { redactSensitiveText } from "openclaw/plugin-sdk/security-runtime";
import { asFiniteNumber } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  GEN_AI_LATEST_EXPERIMENTAL_OPT_IN,
  OTEL_SEMCONV_STABILITY_OPT_IN_ENV,
} from "./service-constants.js";
import type { ModelCallLifecycleDiagnosticEvent } from "./service-types.js";

function emitLatestGenAiSemconv(): boolean {
  return (
    process.env[OTEL_SEMCONV_STABILITY_OPT_IN_ENV]
      ?.split(",")
      .map((part) => part.trim())
      .includes(GEN_AI_LATEST_EXPERIMENTAL_OPT_IN) ?? false
  );
}

export function genAiOperationName(
  api: string | undefined,
  observationUnit?: "request" | "turn",
): "chat" | "generate_content" | "invoke_agent" | "text_completion" {
  // CLI/app-server diagnostics bracket an opaque agent turn, not one inference request.
  // Label that boundary as agent invocation so its latency stays distinct from request latency.
  if (observationUnit === "turn") {
    return GEN_AI_OPERATION_NAME_VALUE_INVOKE_AGENT;
  }
  const normalized = api?.trim().toLowerCase();
  if (!normalized) {
    return "chat";
  }
  if (normalized === "completions" || normalized.endsWith("-completions")) {
    return "text_completion";
  }
  if (normalized === "generate_content" || normalized.includes("generative-ai")) {
    return "generate_content";
  }
  return "chat";
}

export function assignPositiveNumberAttr(
  attrs: Record<string, string | number | boolean>,
  key: string,
  value: number | undefined,
): void {
  const normalized = asPositiveFiniteNumber(value);
  if (normalized !== undefined) {
    attrs[key] = normalized;
  }
}

export function assignModelCallPromptStatsAttrs(
  attrs: Record<string, string | number | boolean>,
  evt: Pick<Extract<DiagnosticEventPayload, { type: "model.call.started" }>, "promptStats">,
): void {
  const stats = evt.promptStats;
  if (!stats) {
    return;
  }
  for (const [key, value] of [
    ["openclaw.model_call.prompt.input_messages_count", stats.inputMessagesCount],
    ["openclaw.model_call.prompt.input_messages_chars", stats.inputMessagesChars],
    ["openclaw.model_call.prompt.system_prompt_chars", stats.systemPromptChars],
    ["openclaw.model_call.prompt.tool_definitions_count", stats.toolDefinitionsCount],
    ["openclaw.model_call.prompt.tool_definitions_chars", stats.toolDefinitionsChars],
    ["openclaw.model_call.prompt.total_chars", stats.totalChars],
  ] as const) {
    const normalized = asFiniteNumber(value);
    if (normalized !== undefined) {
      attrs[key] = normalized;
    }
  }
}

export function assignModelCallUsageAttrs(
  attrs: Record<string, string | number | boolean>,
  evt: Pick<ModelCallLifecycleDiagnosticEvent, "usage">,
): void {
  const usage = evt.usage;
  if (!usage) {
    return;
  }
  const fiveMinutes = asNonNegativeFiniteNumber(usage.cacheWrite5m);
  const oneHour = asNonNegativeFiniteNumber(usage.cacheWrite1h);
  const ttlWrites =
    fiveMinutes === undefined && oneHour === undefined
      ? undefined
      : (fiveMinutes ?? 0) + (oneHour ?? 0);
  let promptTokens = asNonNegativeFiniteNumber(usage.promptTokens);
  if (promptTokens === undefined) {
    const input = asNonNegativeFiniteNumber(usage.input);
    const cacheRead = asNonNegativeFiniteNumber(usage.cacheRead);
    const cacheWrite = asNonNegativeFiniteNumber(usage.cacheWrite);
    if (input !== undefined || cacheRead !== undefined || cacheWrite !== undefined) {
      promptTokens = (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? ttlWrites ?? 0);
    }
  }
  let totalTokens: number | undefined;
  if (ttlWrites !== undefined) {
    totalTokens = asNonNegativeFiniteNumber(usage.total);
    if (totalTokens === undefined && ttlWrites > 0 && promptTokens !== undefined) {
      const output =
        asNonNegativeFiniteNumber(usage.output) ?? asNonNegativeFiniteNumber(usage.reasoningTokens);
      totalTokens = promptTokens + (output ?? 0);
    }
  }
  assignModelUsageAttrs(attrs, usage, promptTokens, totalTokens);
}

export function assignModelResponseUsageAttrs(
  attrs: Record<string, string | number | boolean>,
  evt: Pick<Extract<DiagnosticEventPayload, { type: "model.response.observed" }>, "usage">,
): void {
  assignModelUsageAttrs(attrs, evt.usage, evt.usage?.promptTokens);
}

function assignModelUsageAttrs(
  attrs: Record<string, string | number | boolean>,
  usage: ModelCallLifecycleDiagnosticEvent["usage"],
  promptTokens: number | undefined,
  totalTokens?: number,
): void {
  if (!usage) {
    return;
  }
  for (const [key, value] of [
    ["openclaw.model_call.usage.input_tokens", usage.input],
    ["openclaw.model_call.usage.output_tokens", usage.output],
    ["openclaw.model_call.usage.cache_read_input_tokens", usage.cacheRead],
    ["openclaw.model_call.usage.cache_creation_input_tokens", usage.cacheWrite],
    ["openclaw.model_call.usage.cache_creation_input_tokens_1h", usage.cacheWrite1h],
    ["openclaw.model_call.usage.cache_creation_input_tokens_5m", usage.cacheWrite5m],
    ["openclaw.model_call.usage.reasoning_output_tokens", usage.reasoningTokens],
    ["openclaw.model_call.usage.prompt_tokens", promptTokens],
    ["openclaw.model_call.usage.total_tokens", usage.total],
    ["gen_ai.usage.total_tokens", totalTokens],
    ["gen_ai.usage.input_tokens", promptTokens],
    ["gen_ai.usage.output_tokens", usage.output],
    ["gen_ai.usage.cache_read.input_tokens", usage.cacheRead],
    ["gen_ai.usage.cache_creation.input_tokens", usage.cacheWrite],
    ["gen_ai.usage.cache_creation.5m_input_tokens", usage.cacheWrite5m],
    ["gen_ai.usage.cache_creation.1h_input_tokens", usage.cacheWrite1h],
  ] as const) {
    const normalized = asNonNegativeFiniteNumber(value);
    if (normalized !== undefined) {
      attrs[key] = normalized;
    }
  }
}

export function assignGenAiSpanIdentityAttrs(
  attrs: Record<string, string | number | boolean>,
  input: {
    api?: string;
    model?: string;
    observationUnit?: "request" | "turn";
    provider?: string;
  },
): void {
  if (emitLatestGenAiSemconv()) {
    attrs["gen_ai.provider.name"] = normalizeDiagnosticValue(input.provider);
  } else {
    attrs["gen_ai.system"] = normalizeDiagnosticValue(input.provider);
  }
  if (input.model) {
    // Span attributes carry the full model id; only metric labels need bounded cardinality
    // (the gen_ai metrics below still use normalizeDiagnosticValue). The low-cardinality allowlist
    // regex rejects "/", so provider-qualified ids like "anthropic/claude-sonnet-4.6" collapse
    // to "unknown" on the SPAN — breaking model attribution in trace backends (e.g. Langfuse
    // reads gen_ai.request.model). Keep the redacted raw model on the span.
    attrs["gen_ai.request.model"] = redactSensitiveText(input.model.trim());
  }
  attrs["gen_ai.operation.name"] = genAiOperationName(input.api, input.observationUnit);
}

export function assignGenAiModelCallAttrs(
  attrs: Record<string, string | number | boolean>,
  evt: {
    api?: string;
    model?: string;
    responseModel?: string;
    observationUnit?: "request" | "turn";
    provider?: string;
  },
): void {
  assignGenAiSpanIdentityAttrs(attrs, evt);
  if (evt.observationUnit !== "turn" && evt.responseModel?.trim()) {
    // Span-only, with the same redaction as gen_ai.request.model; never a metric label.
    attrs["gen_ai.response.model"] = redactSensitiveText(evt.responseModel.trim());
  }
  attrs["openclaw.model_call.observation_unit"] = evt.observationUnit ?? "request";
}

export function modelCallSpanName(evt: {
  api?: string;
  model?: string;
  observationUnit?: "request" | "turn";
}): string {
  if (!emitLatestGenAiSemconv()) {
    return "openclaw.model.call";
  }
  const operationName = genAiOperationName(evt.api, evt.observationUnit);
  return operationName === GEN_AI_OPERATION_NAME_VALUE_INVOKE_AGENT
    ? operationName
    : `${operationName} ${normalizeDiagnosticValue(evt.model)}`;
}

export function addUpstreamRequestIdSpanEvent(
  span: { addEvent?: (name: string, attributes?: Record<string, string>) => void },
  upstreamRequestIdHash: string | undefined,
): void {
  if (!upstreamRequestIdHash) {
    return;
  }
  const boundedHash = normalizeDiagnosticValue(upstreamRequestIdHash);
  if (boundedHash === "unknown") {
    return;
  }
  span.addEvent?.("openclaw.provider.request", {
    "openclaw.upstreamRequestIdHash": boundedHash,
  });
}
