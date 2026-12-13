import { asNonNegativeFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import type { Usage } from "../types.js";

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
