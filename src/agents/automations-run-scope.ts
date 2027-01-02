import {
  readScheduledAutomationsSelfJobId,
  readScheduledIngressAutomationsScope,
  readScheduledOccurrenceAutomationsScope,
} from "../cron/execution-context-registry.js";
import { readCronReport } from "../infra/agent-run-registry.automation.js";
import type { OperationalRunInstanceRef } from "./operational-run-instance.js";

type AutomationsRunScope = Readonly<{
  selfJobId?: string;
  denied: boolean;
}>;

export function resolveAutomationsRunScope(
  options: Readonly<{ operationalRunInstance?: OperationalRunInstanceRef }> | undefined,
): AutomationsRunScope {
  const scope =
    readScheduledOccurrenceAutomationsScope(options) ??
    readScheduledIngressAutomationsScope(options);
  if (!scope) {
    return {
      selfJobId: readCronReport(options?.operationalRunInstance?.runId)?.jobId,
      denied: false,
    };
  }
  const selfJobId = readScheduledAutomationsSelfJobId(scope);
  return selfJobId ? { selfJobId, denied: false } : { denied: true };
}
