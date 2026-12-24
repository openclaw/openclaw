import type { Static } from "typebox";
import type { Summary } from "./inspection-contract.js";

export function withinBudget(value: unknown): boolean {
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json, "utf8") > 240 * 1024) {
    return false;
  }
  let nodes = 0;
  const visit = (v: unknown): boolean =>
    ++nodes <= 3800 && (v === null || typeof v !== "object" || Object.values(v).every(visit));
  return visit(JSON.parse(json));
}

export function compactSummary<T extends Static<typeof Summary>>(record: T): T {
  const result = { ...record };
  if (result.attributionConfidence) {
    const { level, basis } = result.attributionConfidence;
    result.attributionConfidence = { level, basis };
  }
  return result;
}
