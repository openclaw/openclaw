import type { HealthSummary } from "./types.js";

const expirations = new WeakMap<HealthSummary, number>();

export function expireHealthSummary(summary: HealthSummary, expiresAt: number) {
  expirations.set(summary, expiresAt);
}

export function isExpiredHealthSummary(summary: HealthSummary) {
  return (expirations.get(summary) ?? Infinity) <= performance.now();
}
