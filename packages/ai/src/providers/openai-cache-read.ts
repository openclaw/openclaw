import { asNonNegativeFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import type { Usage } from "../types.js";

/**
 * Cache-read measurement shared by the OpenAI Responses and Chat Completions usage mappers.
 *
 * Only a valid read count measures reuse: a missing or invalid read is unavailable even beside a
 * cache write, because a write does not show that nothing was read. A split larger than a valid
 * reported prompt keeps its billed read but carries no telemetry, so it measures nothing.
 */
export function resolveOpenAICacheRead(params: { read: unknown; write: number; prompt: unknown }): {
  cacheRead: number;
  cacheTelemetry?: NonNullable<Usage["cacheTelemetry"]>;
} {
  const read = asNonNegativeFiniteNumber(params.read);
  if (read === undefined) {
    return { cacheRead: 0, cacheTelemetry: { state: "unavailable" } };
  }
  const prompt = asNonNegativeFiniteNumber(params.prompt);
  return prompt !== undefined && read + params.write > prompt
    ? { cacheRead: read }
    : { cacheRead: read, cacheTelemetry: { state: "available" } };
}
