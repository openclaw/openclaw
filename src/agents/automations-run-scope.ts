import {
  readScheduledAutomationsSelfJobId,
  readScheduledIngressAutomationsScope,
  readScheduledOccurrenceAutomationsScope,
} from "../cron/execution-context-registry.js";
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
    return { denied: false };
  }
  const selfJobId = readScheduledAutomationsSelfJobId(scope);
  return selfJobId ? { selfJobId, denied: false } : { denied: true };
}
