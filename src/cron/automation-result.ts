import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AutomationResult } from "../../packages/gateway-protocol/src/schema/cron-automation-result.js";
import { isAutomationResult } from "./persisted-validators.generated.js";

export function hasPendingAutomationContinuation(
  meta:
    | {
        yielded?: boolean;
        continuationPending?: boolean;
        pendingToolCalls?: readonly unknown[];
        intentionalTerminalCompletion?: "tool-batch" | "pending-yield";
      }
    | undefined,
): boolean {
  return (
    meta?.yielded === true ||
    meta?.continuationPending === true ||
    meta?.intentionalTerminalCompletion === "pending-yield" ||
    (meta?.pendingToolCalls?.length ?? 0) > 0
  );
}

export function parseAutomationResult(value: unknown): AutomationResult | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const result =
    typeof value.summary === "string" ? { ...value, summary: value.summary.trim() } : { ...value };
  return isAutomationResult(result) ? result : undefined;
}
