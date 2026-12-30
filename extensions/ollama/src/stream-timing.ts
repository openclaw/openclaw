import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import {
  asNonNegativeFiniteNumber,
  asPositiveFiniteNumber,
} from "openclaw/plugin-sdk/number-runtime";
import {
  normalizeOptionalString,
  readStringValue,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { isOllamaRemoteModel } from "./provider-models.js";
import type { OllamaChatResponse } from "./stream-ndjson.js";

export function applyOllamaTerminalTiming(
  message: AssistantMessage,
  response: OllamaChatResponse,
  reportedOutputTokens: number | undefined,
  localGeneration: boolean | undefined,
): void {
  if (!response.done) {
    return;
  }
  const promptNs = asNonNegativeFiniteNumber(response.prompt_eval_duration);
  const evalNs = asNonNegativeFiniteNumber(response.eval_duration);
  if (
    localGeneration &&
    reportedOutputTokens !== undefined &&
    evalNs &&
    !isOllamaRemoteModel({
      name: readStringValue(response.model) ?? "",
      remote_model: normalizeOptionalString(response.remote_model),
      remote_host: normalizeOptionalString(response.remote_host),
    })
  ) {
    const rate = asPositiveFiniteNumber(reportedOutputTokens / (evalNs / 1e9));
    if (rate !== undefined) {
      message.usage.generationTokensPerSecond = rate;
    }
  }
  const processingMs =
    promptNs !== undefined && evalNs !== undefined
      ? asNonNegativeFiniteNumber((promptNs + evalNs) / 1e6)
      : undefined;
  if (processingMs !== undefined) {
    message.diagnostics = [
      ...(message.diagnostics ?? []),
      { type: "provider_timing", timestamp: Date.now(), details: { processingMs } },
    ];
  }
}
