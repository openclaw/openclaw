import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { AutomationResult } from "../../packages/gateway-protocol/src/schema/cron-automation-result.js";
import { isAutomationResult } from "./persisted-validators.generated.js";

const checkId = Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$" });
export const MAX_AUTOMATION_CHECKS = 32;
export const AutomationChecksSchema = Type.Array(
  Type.Union([
    Type.Object(
      { id: checkId, requestRepair: Type.String({ pattern: "\\S", maxLength: 500 }) },
      { additionalProperties: false },
    ),
    Type.Object({ id: checkId, verified: Type.Literal(true) }, { additionalProperties: false }),
  ]),
  {
    maxItems: MAX_AUTOMATION_CHECKS,
    description:
      "record_result: for a broken check in this job, hold its checkpoint and ask the creating conversation to fix it with {id, requestRepair: reason}. Use a stable check id. Report {id, verified: true} only after that check succeeds. No match or waiting on someone is normal.",
  },
);
export type AutomationChecks = Static<typeof AutomationChecksSchema>;

export function isAutomationChecks(value: unknown): value is AutomationChecks {
  return (
    Value.Check(AutomationChecksSchema, value) &&
    new Set(value.map((check) => check.id)).size === value.length
  );
}

export function hasPendingAutomationContinuation(
  meta:
    | {
        yielded?: boolean;
        continuationPending?: boolean;
        pendingToolCalls?: readonly unknown[];
      }
    | undefined,
): boolean {
  return (
    meta?.yielded === true ||
    meta?.continuationPending === true ||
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
