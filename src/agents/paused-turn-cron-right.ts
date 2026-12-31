/**
 * A turn that waits for its helpers keeps its right to manage automations.
 *
 * The turn that continues it gets the same right back, never more. A new message from the user,
 * a reset, an archive or a Gateway restart ends it.
 */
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
> & { turnRunId: string; agentId: string; lifecycleRevision?: string };

const rightsBySession = new Map<string, KeptRight>();

export async function keepCronRight(turn: Turn): Promise<void> {
  const captured = captureActiveCronManagementAuthority(turn);
  if (!captured) {
    return;
  }
  const { isActive, ...right } = captured;
  const { entry } = await loadRequesterSessionEntry(turn.sessionKey, turn.agentId);
  if (!isActive() || entry?.sessionId !== right.sessionId || entry.archivedAt !== undefined) {
    return;
  }
  rightsBySession.set(turn.sessionKey, {
    ...right,
    turnRunId: turn.runId,
    agentId: turn.agentId,
    lifecycleRevision: entry.lifecycleRevision,
  });
}

export const dropCronRight = (sessionKey: string) => rightsBySession.delete(sessionKey);

export function resumeCronRight(
  turn: Turn & {
    resumesRunId: string | undefined;
    operatorAuthority?: AdmittedRunOperatorAuthority;
    readSession: () => SessionEntry | undefined;
  },
) {
  const right = rightsBySession.get(turn.sessionKey);
  const isCurrent = () => {
    const session = turn.readSession();
    return (
      rightsBySession.get(turn.sessionKey) === right &&
      right?.lifecycleGeneration === getAgentRunLifecycleGeneration() &&
      session?.sessionId === right.sessionId &&
      session.lifecycleRevision === right.lifecycleRevision &&
      session.archivedAt === undefined
    );
  };
  if (right?.turnRunId !== turn.resumesRunId || right?.agentId !== turn.agentId || !isCurrent()) {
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
