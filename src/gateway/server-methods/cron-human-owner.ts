import { isDeepStrictEqual } from "node:util";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { resolveAgentMainSessionKey } from "../../config/sessions/main-session.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveCronJobEffectiveAgentId } from "../../cron/agent-id.js";
import { resolveCronSessionTargetSessionKey } from "../../cron/session-target.js";
import type { CronJob, CronJobPatch, CronStoredJob } from "../../cron/types.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { operatorScopeSatisfied } from "../../shared/operator-scope-compat.js";
import { prepareUserProfileSelectionAuthority } from "../../state/user-channel-identity-operations.js";
import { readResidentUserProfileId } from "../../state/user-profile-list.js";
import { currentOwnerDevicePrincipal } from "../openclaw-id/tunnel-principal.js";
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

export function isHumanCronMutation(method: string): boolean {
  return (
    method === "cron.update" ||
    method === "cron.remove" ||
    method === "cron.run" ||
    method === "cron.scratch.set"
  );
}

function directCronOwner(client: GatewayClient | null | undefined) {
  const profileId = client?.authenticatedUserProfile?.profileId;
  if (!profileId || !isDirectGatewayUserClient(client) || client?.internal?.agentToolCaller) {
    return undefined;
  }
  if (profileId !== GATEWAY_OWNER_PROFILE_ID) {
    return { profileId };
  }
  const authority = client?.internal?.authenticatedOperator
    ? currentOwnerDevicePrincipal(client)?.authority
    : undefined;
  return authority ? { profileId, authority } : undefined;
}

export function isDirectCronOwnerClient(client: GatewayClient | null | undefined): boolean {
  return (
    operatorScopeSatisfied("operator.write", client?.connect?.scopes ?? []) &&
    Boolean(directCronOwner(client))
  );
}

export function isHumanCronJobOwner(
  client: GatewayClient | null | undefined,
  job: CronStoredJob,
): boolean {
  const owner = directCronOwner(client);
  if (!owner || !job.ownerProfileId) {
    return false;
  }
  const { profileId, authority } = owner;
  if (authority) {
    const source = job.operatorSource?.source.snapshot;
    const saved = source?.openclawIdPrincipal;
    return (
      job.ownerProfileId === profileId &&
      source?.profileId === profileId &&
      saved?.kind === "owner" &&
      saved.authority?.clawId === authority.clawId &&
      saved.authority.rootPub === authority.rootPub
    );
  }
  const ownerId = readResidentUserProfileId(job.ownerProfileId);
  return Boolean(
    ownerId &&
    ownerId !== GATEWAY_OWNER_PROFILE_ID &&
    ownerId === readResidentUserProfileId(profileId),
  );
}

export function cronTransferRecipient(
  client: GatewayClient | null | undefined,
  job: CronJob,
): string | undefined {
  const id = client?.authenticatedUserProfile?.profileId;
  return id &&
    job.pendingOwnerProfileId === id &&
    (id !== GATEWAY_OWNER_PROFILE_ID || client?.connect.scopes?.includes("operator.admin")) &&
    isDirectCronOwnerClient(client)
    ? id
    : undefined;
}

export function canHumanManageCronJob(
  client: GatewayClient | null | undefined,
  job: CronStoredJob,
  accepting?: string,
): boolean {
  if (accepting) {
    return accepting === cronTransferRecipient(client, job);
  }
  if (
    !client?.connect ||
    client.internal?.agentRuntimeIdentity ||
    client.connect.scopes?.includes("operator.admin")
  ) {
    return true;
  }
  return (
    operatorScopeSatisfied("operator.write", client.connect.scopes ?? []) &&
    isHumanCronJobOwner(client, job)
  );
}

export function assertHumanCronJobAccess(
  client: GatewayClient | null | undefined,
  job: CronStoredJob,
  accepting?: string,
): void {
  if (!canHumanManageCronJob(client, job, accepting)) {
    throw new TypeError(
      "Only the automation's human owner or an administrator can change or run it.",
    );
  }
}

export function assertSharedOwnerAssignment(
  client: GatewayClient | null,
  job: CronStoredJob,
  patch: CronJobPatch,
): void {
  if (job.pendingOwnerProfileId === GATEWAY_OWNER_PROFILE_ID) {
    throw new TypeError("Use the current transfer offer to accept this automation.");
  }
  if (client?.authenticatedUserProfile?.profileId !== GATEWAY_OWNER_PROFILE_ID) {
    return;
  }
  if (!directCronOwner(client)?.authority || !client?.connect.scopes?.includes("operator.admin")) {
    throw new TypeError(
      "Sign in as the OpenClaw ID owner with administrator access to accept this transfer.",
    );
  }
  if (
    job.pendingOwnerProfileId ||
    job.enabled ||
    job.payload.kind !== "agentTurn" ||
    patch.payload?.kind !== "agentTurn" ||
    patch.payload.message === undefined
  ) {
    throw new TypeError(
      "Refresh the automation and accept the current transfer offer. To assign a paused automation without an offer, save its full settings.",
    );
  }
}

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

export function assertHumanCronExecutionAccess(
  client: GatewayClient | null | undefined,
  job: CronStoredJob,
  patch?: CronJobPatch,
): void {
  if (
    !client?.connect ||
    client.internal?.agentRuntimeIdentity ||
    client.connect.scopes?.includes("operator.admin")
  ) {
    return;
  }
  const hostCommand =
    job.payload.kind === "command" ||
    job.schedule.kind === "on-exit" ||
    patch?.payload?.kind === "command" ||
    patch?.schedule?.kind === "on-exit" ||
    ((job.schedule.kind === "stream" || patch?.schedule?.kind === "stream") && !job.streamSandbox);
  if (!hostCommand) {
    return;
  }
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
  if (!passivePatch) {
    throw new TypeError(
      "You need operator.admin to run, enable, or change a host command. Ask an administrator to make this change.",
    );
  }
}

export async function assertHumanCronTargetAccess(
  client: GatewayClient | null,
  cfg: OpenClawConfig,
  previous: CronJob,
  next: CronStoredJob,
  defaultAgentId?: string,
  newExecution = false,
): Promise<void> {
  if (!isDirectCronOwnerClient(client) || client?.connect?.scopes?.includes("operator.admin")) {
    return;
  }
  if (
    !newExecution &&
    previous.agentId === next.agentId &&
    previous.sessionKey === next.sessionKey &&
    previous.sessionTarget === next.sessionTarget
  ) {
    return;
  }
  const agentId = resolveCronJobEffectiveAgentId(next, defaultAgentId);
  const sessionKey =
    next.sessionTarget === "main"
      ? resolveAgentMainSessionKey({ cfg, agentId })
      : (resolveCronSessionTargetSessionKey(next.sessionTarget) ?? next.sessionKey);
  const profiles = await prepareSessionSharingProfiles(client);
  const keys = new Set([
    sessionKey,
    ...(newExecution ? [next.sourceConversation?.sessionKey, next.owner?.sessionKey] : []),
  ]);
  const reads: SessionFactsRead<PreparedSessionSourceFacts>[] = [];
  try {
    const allowed = authorizeGatewaySessionCreation({ cfg, client, agentId });
    if (allowed) {
      throw new TypeError(allowed.message);
    }
    for (const key of keys) {
      if (!key) {
        continue;
      }
      const targetAgent = parseAgentSessionKey(key)?.agentId ?? agentId;
      const facts = await prepareSessionMutationFacts({
        cfg,
        agentId: targetAgent,
        sessionKey: key,
        allowMissing: true,
      });
      reads.push(facts);
      const current = facts.readCurrent(cfg);
      const projected = prepareProjectedSessionSharing({
        cfg,
        client,
        profiles,
        isMember: (_target, id) => current.membership.has(id),
      });
      const error = authorizePreparedSessionMutation(
        { cfg, client, agentId: targetAgent, sessionKey: key },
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
  } finally {
    for (const facts of reads) {
      facts.release();
    }
  }
}
