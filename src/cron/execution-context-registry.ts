import type { OperationalRunInstanceRef } from "../agents/operational-run-instance.js";
import { setScheduledRunAccessPolicy } from "../agents/scheduled-run-access-policy.js";
import type { TelegramPostingRestriction } from "../channels/telegram-posting-restrictions.types.js";
import type { ScheduledMemoryParent } from "../plugins/memory-audience.js";
import type {
  ScheduledExecutionContextResult,
  ScheduledExecutionFacts,
} from "./execution-context.js";
import type { ScheduledExecutionContext } from "./scheduled-occurrence.js";

const contextsByRun = new WeakMap<OperationalRunInstanceRef, ScheduledExecutionContext>();

export function bindScheduledExecutionContext(
  run: OperationalRunInstanceRef,
  context: ScheduledExecutionContext,
): () => void {
  contextsByRun.set(run, context);
  setScheduledRunAccessPolicy(run, context.requesterAccess);
  return () => {
    if (contextsByRun.get(run) === context) {
      contextsByRun.delete(run);
      setScheduledRunAccessPolicy(run, undefined);
    }
  };
}

export type ScheduledToolTargets = Readonly<{
  telegramPostingRestrictions?: readonly TelegramPostingRestriction[];
  boardSessionKey: string;
  assertCurrent: () => void;
  assertOwnerCurrent?: () => void;
  verifiedJobOwner?: boolean;
  placement?: ScheduledExecutionFacts["placement"];
  execTarget?: ScheduledExecutionFacts["toolPolicy"]["execTarget"];
  sessionReadAgentOnly?: true;
  spawnSenderIsOwner?: boolean;
}>;

export function readScheduledToolTargets(
  owner: Readonly<{ operationalRunInstance?: OperationalRunInstanceRef }> | undefined,
): ScheduledToolTargets | undefined {
  const run = owner?.operationalRunInstance;
  const context = run ? contextsByRun.get(run) : undefined;
  if (!context) {
    return undefined;
  }
  const ownerRecheck = senderBitOf(context) ? context.assertOwnerCurrent : undefined;
  const { execTarget, sessionReadAgentOnly } = context.toolPolicy;
  const { memory } = context.resources;
  return {
    boardSessionKey: context.resources.boardSessionKey,
    telegramPostingRestrictions: context.telegramPostingRestrictions,
    assertCurrent: context.assertCurrent,
    ...(ownerRecheck
      ? { assertOwnerCurrent: ownerRecheck, verifiedJobOwner: context.verifiedJobOwner }
      : {}),
    ...(context.principal.kind === "ingress" ? {} : { placement: context.placement }),
    ...(execTarget ? { execTarget } : {}),
    ...(sessionReadAgentOnly ? { sessionReadAgentOnly } : {}),
    ...(context.placement === "child" && memory.source === "parent"
      ? { spawnSenderIsOwner: memory.owner }
      : {}),
  };
}

export function readScheduledToolOptions(
  owner: Readonly<{ operationalRunInstance?: OperationalRunInstanceRef }> | undefined,
  toolsAllow: readonly string[] | undefined,
): { scheduledToolTargets?: ScheduledToolTargets; runtimeToolAllowlist?: string[] } {
  const scheduledToolTargets = readScheduledToolTargets(owner);
  if (!scheduledToolTargets) {
    return {};
  }
  return { scheduledToolTargets, ...(toolsAllow ? { runtimeToolAllowlist: [...toolsAllow] } : {}) };
}

export function readScheduledOccurrenceAutomationsScope(
  owner: Readonly<{ operationalRunInstance?: OperationalRunInstanceRef }> | undefined,
): ScheduledExecutionFacts["toolPolicy"]["automations"] | undefined {
  const run = owner?.operationalRunInstance;
  const context = run ? contextsByRun.get(run) : undefined;
  return context && context.principal.kind !== "ingress"
    ? context.toolPolicy.automations
    : undefined;
}

export function readScheduledAutomationsSelfJobId(
  scope: ScheduledExecutionFacts["toolPolicy"]["automations"] | undefined,
): string | undefined {
  return scope && scope.scope !== "none" ? scope.jobId : undefined;
}

export function readScheduledIngressAutomationsScope(
  owner: Readonly<{ operationalRunInstance?: OperationalRunInstanceRef }> | undefined,
): ScheduledExecutionFacts["toolPolicy"]["automations"] | undefined {
  const run = owner?.operationalRunInstance;
  const context = run ? contextsByRun.get(run) : undefined;
  return context?.principal.kind === "ingress" ? context.toolPolicy.automations : undefined;
}

function memoryParentOf(
  memory: ScheduledExecutionFacts["resources"]["memory"] | undefined,
): ScheduledMemoryParent | undefined {
  if (memory?.source !== "parent") {
    return undefined;
  }
  const { parent, owner } = memory;
  return {
    sessionKey: parent.sessionKey,
    sessionId: parent.sessionId,
    ...(parent.lifecycleRevision ? { lifecycleRevision: parent.lifecycleRevision } : {}),
    senderIsOwner: owner,
  };
}

export function readScheduledMemoryParent(
  run: OperationalRunInstanceRef | undefined,
): ScheduledMemoryParent | undefined {
  return memoryParentOf(run ? contextsByRun.get(run)?.resources.memory : undefined);
}

export function readScheduledOwnerRun(
  run: OperationalRunInstanceRef | undefined,
): { creatorSessionKey?: string } | undefined {
  const context = run ? contextsByRun.get(run) : undefined;
  if (!context?.authority.owner) {
    return undefined;
  }
  const { principal, authority } = context;
  if (principal.kind === "parent" && principal.requester.kind !== "unknown") {
    return { creatorSessionKey: principal.parent.sessionKey };
  }
  return principal.kind === "operator" && authority.admissionSource === "operator-schedule"
    ? {}
    : undefined;
}

export function resolveScheduledRunMemoryReceipt(
  result: ScheduledExecutionContextResult,
): ScheduledMemoryParent | undefined {
  return result.status === "ready" && result.facts.placement === "child"
    ? memoryParentOf(result.facts.resources.memory)
    : undefined;
}

function senderBitOf(
  facts: Pick<ScheduledExecutionFacts, "authority" | "placement" | "principal">,
  sessionTurn = true,
): Readonly<{ senderIsOwner?: false }> | undefined {
  const { basis, owner } = facts.authority;
  if ((basis === "profile-role" || basis === "channel-owner") && !owner) {
    return { senderIsOwner: false };
  }
  if ((sessionTurn && facts.placement === "in-session") || facts.principal.kind === "ingress") {
    return undefined;
  }
  return facts.authority.owner ? {} : { senderIsOwner: false };
}

export function resolveScheduledSenderBit(
  result: ScheduledExecutionContextResult,
): Readonly<{ senderIsOwner?: false }> | undefined {
  return result.status === "ready" ? senderBitOf(result.facts) : undefined;
}

export function resolveScheduledRunOwner(
  result: ScheduledExecutionContextResult,
): Readonly<{ senderIsOwner: boolean }> {
  return { senderIsOwner: result.status === "ready" && result.facts.authority.owner };
}

export function readScheduledSenderBit(
  owner: Readonly<{ operationalRunInstance?: OperationalRunInstanceRef }> | undefined,
): Readonly<{ senderIsOwner?: false }> | undefined {
  const run = owner?.operationalRunInstance;
  const context = run ? contextsByRun.get(run) : undefined;
  return context ? senderBitOf(context) : undefined;
}

export function readScheduledScriptSenderBit(
  owner: Readonly<{ operationalRunInstance?: OperationalRunInstanceRef }> | undefined,
): Readonly<{ senderIsOwner?: false }> | undefined {
  const run = owner?.operationalRunInstance;
  const context = run ? contextsByRun.get(run) : undefined;
  return context ? senderBitOf(context, false) : undefined;
}

export function readSignedInRequester(
  owner: Readonly<{ operationalRunInstance?: OperationalRunInstanceRef }> | undefined,
) {
  const run = owner?.operationalRunInstance;
  const context = run && contextsByRun.get(run);
  return context?.signedIn ? context : undefined;
}

export function isScheduledOwnerChecked(
  owner: Readonly<{ operationalRunInstance?: OperationalRunInstanceRef }> | undefined,
) {
  const run = owner?.operationalRunInstance;
  return Boolean(run && contextsByRun.get(run)?.ownerChecked);
}

export function readScheduledRequesterProfileId(
  owner: Readonly<{ operationalRunInstance?: OperationalRunInstanceRef }> | undefined,
) {
  const run = owner?.operationalRunInstance;
  return run ? contextsByRun.get(run)?.requesterProfileId : undefined;
}

export function readScheduledRequesterCeiling(
  owner: Readonly<{ operationalRunInstance?: OperationalRunInstanceRef }> | undefined,
) {
  const run = owner?.operationalRunInstance;
  return run ? contextsByRun.get(run)?.requesterCeiling : undefined;
}
