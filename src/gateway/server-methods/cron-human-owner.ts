import { isDeepStrictEqual } from "node:util";
import { resolveAgentMainSessionKey } from "../../config/sessions/main-session.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveCronJobEffectiveAgentId } from "../../cron/agent-id.js";
import { resolveCronSessionTargetSessionKey } from "../../cron/session-target.js";
import { cronUpdateRequiresStreamExecAuthority } from "../../cron/stream-exec-authority.js";
import type { CronJob, CronJobPatch, CronStoredJob } from "../../cron/types.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { operatorScopeSatisfied } from "../../shared/operator-scope-compat.js";
import { prepareUserProfileSelectionAuthority } from "../../state/user-channel-identity-operations.js";
import { readResidentUserProfileId } from "../../state/user-profile-list.js";
import { CronPermissionRefusal } from "../operator-refusal.js";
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

export function isDirectCronOwnerClient(client: GatewayClient | null | undefined): boolean {
  return (
    !client?.internal?.agentRuntimeIdentity &&
    Boolean(client?.authenticatedUserProfile) &&
    operatorScopeSatisfied("operator.write", client?.connect?.scopes ?? [])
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
  if (canManageAnyCronJob(client)) {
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

function canManageAnyCronJob(client: GatewayClient | null | undefined): boolean {
  return (
    !client?.connect ||
    Boolean(client.internal?.agentRuntimeIdentity) ||
    client.connect.scopes?.includes("operator.admin") === true
  );
}

function isHostCommand(job: CronStoredJob, patch?: CronJobPatch) {
  return (
    job.payload.kind === "command" ||
    job.schedule.kind === "on-exit" ||
    patch?.payload?.kind === "command" ||
    patch?.schedule?.kind === "on-exit" ||
    ((job.schedule.kind === "stream" || patch?.schedule?.kind === "stream") && !job.streamSandbox)
  );
}

function isPassiveControl([key, value]: [string, unknown]) {
  return (
    key === "name" ||
    key === "ownerProfileId" ||
    key === "displayName" ||
    key === "description" ||
    (key === "enabled" && value === false)
  );
}

function nameEntersPrompt(job: CronStoredJob) {
  return job.payload.kind === "agentTurn" || job.payload.kind === "systemEvent";
}

export function humanCronUpdatePatch(
  client: GatewayClient | null | undefined,
  job: CronStoredJob,
  submitted: CronJobPatch,
): { patch: CronJobPatch; passiveHost: boolean } {
  const passiveHost = !canManageAnyCronJob(client) && isHostCommand(job, submitted);
  if (!passiveHost) {
    return { patch: submitted, passiveHost };
  }
  const patch: CronJobPatch = Object.fromEntries(
    Object.entries(submitted).filter(isPassiveControl),
  );
  if (nameEntersPrompt(job) && patch.name !== undefined) {
    const label = patch.name.trim();
    if (label !== job.name && patch.displayName === undefined) {
      patch.displayName = label;
    }
    delete patch.name;
  }
  return { patch, passiveHost };
}

export function assertHumanCronExecutionAccess(
  client: GatewayClient | null | undefined,
  job: CronStoredJob,
  patch?: CronJobPatch,
  applied?: CronJobPatch,
): void {
  if (canManageAnyCronJob(client) || !isHostCommand(job, patch)) {
    return;
  }
  const currentFields = new Map(Object.entries(job));
  const replacesToolAuthority =
    patch?.payload &&
    Object.hasOwn(patch.payload, "toolsAllow") &&
    (job.toolsAllowExecTarget ||
      job.toolsAllowExecTargetRequirement ||
      job.toolsAllowProvenance ||
      job.runtimeAuthority);
  const passivePatch =
    patch &&
    !replacesToolAuthority &&
    (!nameEntersPrompt(job) ||
      (applied?.name === undefined &&
        (patch.name === undefined ||
          patch.name.trim() === job.name ||
          applied?.displayName === patch.name.trim()))) &&
    (!applied || Object.entries(applied).every(isPassiveControl)) &&
    patch.enabled !== true &&
    !cronUpdateRequiresStreamExecAuthority(patch, job) &&
    Object.entries(patch).every(
      ([key, value]) =>
        isDeepStrictEqual(value, currentFields.get(key)) ||
        (key === "deleteAfterRun" &&
          job.schedule.kind === "on-exit" &&
          job.deleteAfterRun === undefined &&
          value === false) ||
        isPassiveControl([key, value]),
    );
  if (!passivePatch) {
    throw new CronPermissionRefusal("automation-host-command-admin-only", {
      action: patch ? "update this automation" : "run this automation",
    });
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
