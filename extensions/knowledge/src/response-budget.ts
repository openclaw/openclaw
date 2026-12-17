import type { Static } from "typebox";
import type { Summary } from "./inspection-contract.js";

export function withinBudget(value: unknown): boolean {
  let nodes = 0;
  const json = JSON.stringify(value, function (_key, v: unknown) {
    nodes += v !== undefined || Array.isArray(this) ? 1 : 0;
    return v;
  });
  return nodes <= 3800 && Buffer.byteLength(json, "utf8") <= 240 * 1024;
}

export function compactSummary<T extends Static<typeof Summary>>(record: T): T {
  const result = { ...record };
  if (result.attributionConfidence) {
    const { level, basis } = result.attributionConfidence;
    result.attributionConfidence = { level, basis };
  }
  return result;
}
