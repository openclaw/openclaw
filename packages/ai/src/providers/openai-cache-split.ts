import {
  asNonNegativeFiniteNumber,
  asNonNegativeInteger,
} from "@openclaw/normalization-core/number-coercion";
import type { Usage } from "../types.js";

export function resolveOpenAICacheSplit(params: {
  provider?: string;
  read: unknown;
  write: unknown;
  prompt: unknown;
}): {
  cacheRead: number;
  cacheWrite: number;
  cacheTelemetry?: NonNullable<Usage["cacheTelemetry"]>;
} {
  const mistral = params.provider === "mistral";
  const count = mistral ? asNonNegativeInteger : asNonNegativeFiniteNumber;
  const cacheWrite = count(params.write) ?? 0;
  const read = count(params.read);
  const prompt = count(params.prompt);
  if (mistral && prompt !== undefined && (read ?? 0) + cacheWrite > prompt) {
    const write = Math.min(prompt, cacheWrite);
    return {
      cacheRead: prompt - write,
      cacheWrite: write,
      cacheTelemetry: { state: "unavailable" },
    };
  }
  if (read === undefined) {
    return { cacheRead: 0, cacheWrite, cacheTelemetry: { state: "unavailable" } };
  }
  return prompt !== undefined && read + cacheWrite > prompt
    ? { cacheRead: read, cacheWrite }
    : { cacheRead: read, cacheWrite, cacheTelemetry: { state: "available" } };
}
