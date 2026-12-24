import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AutomationResult } from "../../packages/gateway-protocol/src/schema/cron-automation-result.js";
import type { AutomationChecks } from "./automation-checks-schema.js";
import { isAutomationCheckList, isAutomationResult } from "./persisted-validators.generated.js";

export function isAutomationChecks(value: unknown): value is AutomationChecks {
  return (
    isAutomationCheckList(value) && new Set(value.map((check) => check.id)).size === value.length
  );
}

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
