import type { SubagentRunRecord } from "./subagent-registry.types.js";

export function matchesSubagentKillIntent(
  intent: SubagentRunRecord["killIntent"],
  claim: NonNullable<SubagentRunRecord["killIntent"]>,
): boolean {
  return (
    intent !== undefined &&
    intent.requestedAt === claim.requestedAt &&
    intent.reason === claim.reason &&
    intent.lifecycleGeneration === claim.lifecycleGeneration &&
    intent.sessionId === claim.sessionId &&
    intent.sessionLifecycleRevision === claim.sessionLifecycleRevision &&
    intent.suppressTaskDelivery === claim.suppressTaskDelivery
  );
}

export function hasSubagentKill(entry: SubagentRunRecord): boolean {
  return Boolean(entry.killIntent || entry.killReconciliation);
}

/** When a killed helper had paused. Only a later ending can still replace its kill. */
export function pausedBeforeKillAt(entry: SubagentRunRecord): number | undefined {
  const { endedAt } = entry.execution;
  const killedAt = entry.killReconciliation?.killedAt;
  return endedAt !== undefined && killedAt !== undefined && endedAt < killedAt
    ? endedAt
    : undefined;
}

export function isSubagentCompletionCancelled(entry: SubagentRunRecord): boolean {
  return hasSubagentKill(entry) || entry.suppressCompletionDelivery === true;
}
