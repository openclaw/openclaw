import type { SessionEntry } from "../config/sessions/types.js";
import { resolvePersonalCronProfileId } from "../cron/personal-management.js";
import { getAgentRunLifecycleGeneration } from "../infra/agent-run-registry.js";
import type { AdmittedRunOperatorAuthority } from "./admitted-run-operator-authority.types.js";
import {
  captureActiveCronManagementAuthority,
  createCronCreatorAuthorityCapability,
} from "./cron-creator-authority-context.js";
import { loadRequesterSessionEntry } from "./subagents/announce/subagent-announce-delivery.runtime.js";

type Turn = { runId: string; sessionKey: string; agentId: string };
type KeptRight = Omit<
  NonNullable<ReturnType<typeof captureActiveCronManagementAuthority>>,
  "isActive"
> & { sessionKey: string; agentId: string; lifecycleRevision?: string };

const rightsByTurn = new Map<string, KeptRight>();

export async function keepCronRight(turn: Turn): Promise<void> {
  const captured = captureActiveCronManagementAuthority(turn);
  if (!captured) {
    return;
  }
  const { isActive, ...right } = captured;
  const { entry } = await loadRequesterSessionEntry(turn.sessionKey, turn.agentId);
  if (!isActive() || !entry || entry.archivedAt !== undefined) {
    return;
  }
  dropCronRight(turn.sessionKey);
  rightsByTurn.set(turn.runId, {
    ...right,
    sessionKey: turn.sessionKey,
    agentId: turn.agentId,
    lifecycleRevision: entry.lifecycleRevision,
  });
}

export function dropCronRight(sessionKey: string): void {
  for (const [runId, right] of rightsByTurn) {
    if (right.sessionKey === sessionKey) {
      rightsByTurn.delete(runId);
    }
  }
}

export function resumeCronRight(
  turn: Turn & {
    resumesRunId: string | undefined;
    operatorAuthority?: AdmittedRunOperatorAuthority;
    readSession: () => SessionEntry | undefined;
  },
) {
  const pausedRunId = turn.resumesRunId ?? "";
  const right = rightsByTurn.get(pausedRunId);
  const isCurrent = () => {
    const session = turn.readSession();
    return (
      rightsByTurn.get(pausedRunId) === right &&
      right?.lifecycleGeneration === getAgentRunLifecycleGeneration() &&
      session !== undefined &&
      session.lifecycleRevision === right.lifecycleRevision &&
      session.archivedAt === undefined
    );
  };
  if (right?.sessionKey !== turn.sessionKey || right.agentId !== turn.agentId || !isCurrent()) {
    return undefined;
  }
  const grant = turn.operatorAuthority?.grant;
  const managementEntitlement =
    !grant || grant.automations === "manage" ? right.managementEntitlement : undefined;
  const personalProfileId =
    resolvePersonalCronProfileId(turn.operatorAuthority) === right.personalProfileId
      ? right.personalProfileId
      : undefined;
  return managementEntitlement || personalProfileId
    ? createCronCreatorAuthorityCapability(
        turn.runId,
        { kind: "unknown" },
        managementEntitlement,
        isCurrent,
        undefined,
        undefined,
        { personalProfileId },
      )
    : undefined;
}
