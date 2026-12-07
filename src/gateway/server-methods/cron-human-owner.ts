import { isDeepStrictEqual } from "node:util";
import { resolveAgentMainSessionKey } from "../../config/sessions/main-session.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveCronJobEffectiveAgentId } from "../../cron/agent-id.js";
import { resolveCronSessionTargetSessionKey } from "../../cron/session-target.js";
import type { CronJob, CronJobPatch, CronStoredJob } from "../../cron/types.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { operatorScopeSatisfied } from "../../shared/operator-scope-compat.js";
import { prepareUserProfileSelectionAuthority } from "../../state/user-channel-identity-operations.js";
import { readResidentUserProfileId } from "../../state/user-profile-list.js";
import { authorizeGatewaySessionCreation } from "../operator-role-policy.js";
import { authorizePreparedSessionMutation } from "../session-sharing-policy.js";
import {
  prepareSessionMutationFacts,
  type SessionFactsRead,
  type PreparedSessionSourceFacts,
} from "../session-sharing-preparation.js";
import {
  prepareProjectedSessionSharing,
  prepareSessionSharingProfiles,
} from "../session-sharing-read.js";
import { isDirectGatewayUserClient } from "./cron-creator-authority-admission.js";
import type { GatewayClient } from "./types.js";

/** Direct human management never substitutes for an agent turn's narrower capability. */
export function isHumanCronMutation(method: string): boolean {
  return (
    method === "cron.update" ||
    method === "cron.remove" ||
    method === "cron.run" ||
    method === "cron.scratch.set"
  );
}

export function isDirectCronOwnerClient(client: GatewayClient | null | undefined): boolean {
  return (
    !client?.internal?.agentRuntimeIdentity &&
    Boolean(client?.authenticatedUserProfile) &&
    operatorScopeSatisfied("operator.cron", client?.connect?.scopes ?? [])
  );
}

export function isCronOwnerOnlyReader(client: GatewayClient | null | undefined): boolean {
  return (
    isDirectCronOwnerClient(client) &&
    !operatorScopeSatisfied("operator.read", client?.connect?.scopes ?? [])
  );
}

export function isHumanCronJobOwner(
  client: GatewayClient | null | undefined,
  job: CronJob,
): boolean {
  if (client?.internal?.agentRuntimeIdentity || !job.ownerProfileId) {
    return false;
  }
  const profileId = client?.authenticatedUserProfile?.profileId;
  const ownerId = readResidentUserProfileId(job.ownerProfileId);
  return Boolean(ownerId && profileId && ownerId === readResidentUserProfileId(profileId));
}

/** An offer lets its named recipient review the job, not edit or run it. */
export function cronTransferRecipient(
  client: GatewayClient | null | undefined,
  job: CronJob,
): string | undefined {
  const id = client?.authenticatedUserProfile?.profileId;
  return id &&
    job.pendingOwnerProfileId === id &&
    isDirectGatewayUserClient(client) &&
    isDirectCronOwnerClient(client)
    ? id
    : undefined;
}

export function canHumanManageCronJob(
  client: GatewayClient | null | undefined,
  job: CronJob,
  accepting?: string,
): boolean {
  if (accepting && accepting === cronTransferRecipient(client, job)) {
    return true;
  }
  if (
    !client?.connect ||
    client.internal?.agentRuntimeIdentity ||
    client.connect.scopes?.includes("operator.admin")
  ) {
    return true;
  }
  return isDirectCronOwnerClient(client) && isHumanCronJobOwner(client, job);
}

export function assertHumanCronJobAccess(
  client: GatewayClient | null | undefined,
  job: CronJob,
  accepting?: string,
): void {
  if (!canHumanManageCronJob(client, job, accepting)) {
    throw new TypeError(
      "Only the automation's human owner or an administrator can change or run it.",
    );
  }
}

/** Validate the selected profile at the identity owner, retaining its commit-time check. */
export async function prepareCronOwnerChange(
  client: GatewayClient | null | undefined,
  job: CronJob,
  patch: CronJobPatch,
  accepting?: string,
): Promise<(() => void) | undefined> {
  if (patch.ownerProfileId === undefined) {
    return undefined;
  }
  if (client?.internal?.agentRuntimeIdentity) {
    throw new TypeError("Change the human owner from the Automations page.");
  }
  assertHumanCronJobAccess(client, job, accepting);
  const selection = await prepareUserProfileSelectionAuthority(patch.ownerProfileId);
  if (!selection) {
    throw new TypeError("Select an existing human owner.");
  }
  patch.ownerProfileId = selection.profileId;
  return () => {
    if (!selection.isCurrent()) {
      throw new TypeError("The selected human owner changed. Select the owner again.");
    }
  };
}

/** Owning a schedule does not grant host command execution or arbitrary session routing. */
export function assertHumanCronExecutionAccess(
  client: GatewayClient | null | undefined,
  job: CronJob,
  patch?: CronJobPatch,
): void {
  if (!isDirectCronOwnerClient(client) || client?.connect?.scopes?.includes("operator.admin")) {
    return;
  }
  if (operatorScopeSatisfied("operator.write", client?.connect?.scopes ?? [])) {
    return;
  }
  const hostCommand =
    job.payload.kind === "command" ||
    job.schedule.kind === "on-exit" ||
    job.schedule.kind === "stream" ||
    patch?.payload?.kind === "command" ||
    patch?.schedule?.kind === "on-exit" ||
    patch?.schedule?.kind === "stream";
  // Pause, delete, and transfer remain available without authorizing another host process.
  const currentFields = new Map(Object.entries(job));
  const passivePatch =
    patch &&
    Object.entries(patch).every(
      ([key, value]) =>
        isDeepStrictEqual(value, currentFields.get(key)) ||
        key === "name" ||
        key === "ownerProfileId" ||
        key === "displayName" ||
        key === "description" ||
        (key === "enabled" && patch.enabled === false),
    );
  if (hostCommand && !passivePatch) {
    throw new TypeError(
      "Running or changing host-command automations requires operator.write. You can still pause, transfer, or delete your automation.",
    );
  }
}

/** Retargeting uses the same agent ceiling and session access as an interactive run. */
export async function prepareHumanCronTargetAccess(
  client: GatewayClient | null,
  getConfig: () => OpenClawConfig,
  previous: CronJob,
  next: CronStoredJob,
  defaultAgentId?: string,
  newExecution = false,
): Promise<{ assertCurrent: () => void; release: () => void } | undefined> {
  if (!isDirectCronOwnerClient(client) || client?.connect?.scopes?.includes("operator.admin")) {
    return undefined;
  }
  if (
    !newExecution &&
    previous.agentId === next.agentId &&
    previous.sessionKey === next.sessionKey &&
    previous.sessionTarget === next.sessionTarget
  ) {
    return undefined;
  }
  const cfg = getConfig();
  const agentId = resolveCronJobEffectiveAgentId(next, defaultAgentId);
  const sessionKey =
    next.sessionTarget === "main"
      ? resolveAgentMainSessionKey({ cfg, agentId })
      : (resolveCronSessionTargetSessionKey(next.sessionTarget) ?? next.sessionKey);
  const profiles = await prepareSessionSharingProfiles(client);
  // A handoff starts new execution. Receiving a job is not access to a former owner's
  // linked conversation or workspace, even when its session target itself is isolated.
  const keys = new Set([
    sessionKey,
    ...(newExecution ? [next.sourceConversation?.sessionKey, next.owner?.sessionKey] : []),
  ]);
  const targets: {
    key: string;
    agentId: string;
    facts: SessionFactsRead<PreparedSessionSourceFacts>;
  }[] = [];
  const release = () => {
    for (const target of targets) {
      target.facts.release();
    }
  };
  try {
    for (const key of keys) {
      if (!key) {
        continue;
      }
      const targetAgent = parseAgentSessionKey(key)?.agentId ?? agentId;
      targets.push({
        key,
        agentId: targetAgent,
        facts: await prepareSessionMutationFacts({
          cfg,
          agentId: targetAgent,
          sessionKey: key,
          allowMissing: true,
        }),
      });
    }
    const assertCurrent = () => {
      const currentConfig = getConfig();
      const allowed = authorizeGatewaySessionCreation({ cfg: currentConfig, client, agentId });
      if (allowed) {
        throw new TypeError(allowed.message);
      }
      for (const target of targets) {
        const current = target.facts.readCurrent(currentConfig);
        const projected = prepareProjectedSessionSharing({
          cfg: currentConfig,
          client,
          profiles,
          isMember: (_target, id) => current.membership.has(id),
        });
        const error = authorizePreparedSessionMutation(
          { cfg: currentConfig, client, agentId: target.agentId, sessionKey: target.key },
          current,
          {
            policy: projected.policy,
            aliases: profiles.readCurrent().profile?.aliases ?? new Set(),
          },
        );
        if (error) {
          throw new TypeError(error.message);
        }
      }
    };
    assertCurrent();
    return { assertCurrent, release };
  } catch (error) {
    release();
    throw error;
  }
}
