import { asNonNegativeFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import type { Usage } from "../types.js";

/**
 * Cache split shared by the OpenAI Responses and Chat Completions usage mappers.
 *
 * Raw provider counts are untrusted: an invalid write bills as zero, and only a valid read count
 * measures reuse. A missing or invalid read is unavailable even beside a write, because a write does
 * not show that nothing was read. A split larger than a valid reported prompt keeps its billed
 * counts but carries no telemetry, so it measures nothing.
 */
export function resolveOpenAICacheSplit(params: {
  read: unknown;
  write: unknown;
  prompt: unknown;
}): {
  cacheRead: number;
  cacheWrite: number;
  cacheTelemetry?: NonNullable<Usage["cacheTelemetry"]>;
} {
  const cacheWrite = asNonNegativeFiniteNumber(params.write) ?? 0;
  const read = asNonNegativeFiniteNumber(params.read);
  if (read === undefined) {
    return { cacheRead: 0, cacheWrite, cacheTelemetry: { state: "unavailable" } };
  }
  const prompt = asNonNegativeFiniteNumber(params.prompt);
  return prompt !== undefined && read + cacheWrite > prompt
    ? { cacheRead: read, cacheWrite }
    : { cacheRead: read, cacheWrite, cacheTelemetry: { state: "available" } };
}
