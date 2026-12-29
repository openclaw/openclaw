import { isDeepStrictEqual } from "node:util";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { resolveAgentMainSessionKey } from "../../config/sessions/main-session.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveCronJobEffectiveAgentId } from "../../cron/agent-id.js";
import {
  CronJobConfigRevisionConflictError,
  resolveCronJobConfigRevision,
} from "../../cron/config-revision.js";
import { resolveCronSessionTargetSessionKey } from "../../cron/session-target.js";
import { cronUpdateRequiresStreamExecAuthority } from "../../cron/stream-exec-authority.js";
import type { CronJob, CronJobPatch, CronStoredJob } from "../../cron/types.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { isOpenClawIdEnabled } from "../../shared/openclaw-id-policy.js";
import { operatorScopeSatisfied } from "../../shared/operator-scope-compat.js";
import { prepareUserProfileSelectionAuthority } from "../../state/user-channel-identity-operations.js";
import {
  getResidentUserProfileDisplay,
  isUserProfileCatalogReady,
  readResidentUserProfileId,
} from "../../state/user-profile-list.js";
import { resolveOpenClawIdOwnerProfile } from "../openclaw-id/owner-account.js";
import { sameScheduleLineage } from "../openclaw-id/schedule-lineage.js";
import {
  currentOwnerDevicePrincipal,
  type OpenClawIdTunnelPrincipal,
} from "../openclaw-id/tunnel-principal.js";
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
  return captureHumanCronAccess(client).directWriter;
}

export function matchesSharedCronOwner(
  job: CronStoredJob,
  authority: OpenClawIdTunnelPrincipal["authority"],
): boolean {
  const source = job.operatorSource?.source.snapshot;
  const saved = source?.openclawIdPrincipal;
  return Boolean(
    authority &&
    job.ownerProfileId === GATEWAY_OWNER_PROFILE_ID &&
    source?.profileId === GATEWAY_OWNER_PROFILE_ID &&
    saved?.kind === "owner" &&
    saved.authority &&
    sameScheduleLineage(saved.authority, authority),
  );
}

export function captureHumanCronAccess(client: GatewayClient | null | undefined) {
  const owner = directCronOwner(client);
  const scopes = client?.connect?.scopes ?? [];
  const admin = scopes.includes("operator.admin");
  const directWriter = Boolean(owner) && operatorScopeSatisfied("operator.write", scopes);
  const canManageAny = !client?.connect || Boolean(client.internal?.agentRuntimeIdentity) || admin;
  const owns = (job: CronStoredJob) => {
    if (!owner || !job.ownerProfileId) {
      return false;
    }
    if (owner.authority) {
      return matchesSharedCronOwner(job, owner.authority);
    }
    const ownerId = readResidentUserProfileId(job.ownerProfileId);
    return Boolean(
      ownerId &&
      ownerId !== GATEWAY_OWNER_PROFILE_ID &&
      ownerId === readResidentUserProfileId(owner.profileId),
    );
  };
  const transferRecipient = (job: CronJob) =>
    directWriter &&
    owner &&
    job.pendingOwnerProfileId === owner.profileId &&
    (owner.profileId !== GATEWAY_OWNER_PROFILE_ID || admin)
      ? owner.profileId
      : undefined;
  return {
    profileId: client?.authenticatedUserProfile?.profileId,
    admin,
    directWriter,
    canManageAny,
    owns,
    transferRecipient,
    canManage: (job: CronStoredJob, accepting?: string) =>
      accepting
        ? accepting === transferRecipient(job)
        : canManageAny || (directWriter && owns(job)),
  };
}

export type HumanCronAccess = ReturnType<typeof captureHumanCronAccess>;

export function cronViewerAccess(
  human: HumanCronAccess,
  view: Record<string, unknown>,
  job?: CronStoredJob,
) {
  const current =
    job && job.id === view.id && job.ownerProfileId === view.ownerProfileId ? job : undefined;
  const canManage = Boolean(current && human.canManage(current));
  const pending = view.pendingOwnerProfileId;
  const shared = pending === GATEWAY_OWNER_PROFILE_ID;
  if (!pending || (!shared && !current?.openClawIdSuspension)) {
    return { canManage };
  }
  const offer =
    current &&
    current.pendingOwnerProfileId === pending &&
    resolveCronJobConfigRevision(current) === view.configRevision
      ? current
      : undefined;
  const blocked = offer?.openClawIdSuspension;
  return {
    canManage,
    ...(blocked ? { transferBlockedBySuspension: true } : {}),
    ...(shared
      ? {
          canAcceptTransfer: Boolean(
            offer && !blocked && human.transferRecipient(offer) === pending,
          ),
        }
      : {}),
  };
}

export function assertHumanCronJobAccess(
  human: HumanCronAccess,
  job: CronStoredJob,
  accepting?: string,
): void {
  if (!human.canManage(job, accepting)) {
    throw new TypeError(
      "Only the automation's human owner or an administrator can change or run it.",
    );
  }
}

export async function assertSharedOwnerAssignment(
  human: HumanCronAccess,
  job: CronStoredJob,
  patch: CronJobPatch,
  cfg: OpenClawConfig,
  acceptanceRevision?: string,
): Promise<void> {
  if (job.pendingOwnerProfileId === GATEWAY_OWNER_PROFILE_ID) {
    if (acceptanceRevision) {
      const actual = resolveCronJobConfigRevision(job);
      if (actual !== acceptanceRevision) {
        throw new CronJobConfigRevisionConflictError(acceptanceRevision, actual);
      }
      throw new CronPermissionRefusal("automation-shared-acceptance-required", {
        action: "accept this transfer",
      });
    }
    throw new TypeError(
      human.profileId === GATEWAY_OWNER_PROFILE_ID && human.directWriter && human.admin
        ? "Use the current transfer offer to accept this automation."
        : "This transfer offer is pending. Please wait for the recipient to accept it.",
    );
  }
  if (job.enabled && acceptanceRevision) {
    throw new TypeError(
      "Save the full settings to start a new transfer offer. The verified Shared owner administrator must accept it.",
    );
  }
  if (
    !job.enabled &&
    (job.payload.kind !== "agentTurn" || (patch.payload && patch.payload.kind !== "agentTurn"))
  ) {
    throw new TypeError(
      "Only paused agent turns can be assigned to Shared owner this way. Select an available personal profile.",
    );
  }
  if (job.enabled || human.profileId !== GATEWAY_OWNER_PROFILE_ID) {
    if (!isOpenClawIdEnabled(cfg.gateway?.openclawId)) {
      throw new TypeError(
        "OpenClaw ID is disabled. Select an available personal profile instead of Shared owner.",
      );
    }
    if (await resolveOpenClawIdOwnerProfile()) {
      throw new TypeError(
        "The OpenClaw ID owner signs in with a linked profile. Select that profile instead of Shared owner.",
      );
    }
    return;
  }
  if (job.pendingOwnerProfileId) {
    throw new TypeError("Ask the current owner to cancel the pending transfer offer first.");
  }
  if (patch.payload?.kind !== "agentTurn" || patch.payload.message === undefined) {
    throw new TypeError(
      "To assign a paused agent turn without a transfer offer, save its full settings.",
    );
  }
  if (!human.directWriter || !human.admin) {
    throw new CronPermissionRefusal("automation-shared-owner-required", {
      action: "assign this automation to Shared owner",
    });
  }
}

export async function prepareCronOwnerChange(
  client: GatewayClient | null | undefined,
  patch: CronJobPatch,
): Promise<(() => void) | undefined> {
  if (patch.ownerProfileId === undefined) {
    return undefined;
  }
  if (client?.internal?.agentRuntimeIdentity) {
    throw new TypeError("Change the human owner from the Automations page.");
  }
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
  human: HumanCronAccess,
  job: CronStoredJob,
  submitted: CronJobPatch,
): { patch: CronJobPatch; passiveHost: boolean } {
  const passiveHost = !human.canManageAny && isHostCommand(job, submitted);
  if (!passiveHost) {
    return { patch: submitted, passiveHost };
  }
  const patch: CronJobPatch = Object.fromEntries(
    Object.entries(submitted).filter(isPassiveControl),
  );
  keepPromptName(job, patch);
  return { patch, passiveHost };
}

export function keepPromptName(
  job: CronStoredJob,
  patch: CronJobPatch,
  restoresName = false,
): void {
  if (!nameEntersPrompt(job) || patch.name === undefined) {
    return;
  }
  const label = patch.name.trim();
  if (patch.displayName === undefined && label !== job.name) {
    patch.displayName = label;
  } else if (restoresName && patch.displayName === undefined && job.displayName) {
    patch.displayName = null;
  }
  delete patch.name;
}

export function canTakeCronJobOwnership(job: CronStoredJob): boolean {
  return !(
    job.requiresOperatorSource ||
    job.runtimeAuthority ||
    job.streamOperatorSource ||
    job.streamSandbox ||
    job.payload.kind === "command" ||
    job.schedule.kind === "stream" ||
    job.schedule.kind === "on-exit"
  );
}

export function cronJobOwnerDisplayName(job: CronStoredJob): string {
  try {
    return (
      (job.ownerProfileId && getResidentUserProfileDisplay(job.ownerProfileId).displayName) ||
      "Another person"
    );
  } catch {
    return "Another person";
  }
}

export function isOwnCronJob(job: CronStoredJob, editorProfileId: string | undefined): boolean {
  const owner = job.ownerProfileId;
  if (!owner || !editorProfileId) {
    return false;
  }
  const resolve = isUserProfileCatalogReady()
    ? (id: string) => readResidentUserProfileId(id) ?? id
    : (id: string) => id;
  return resolve(owner) === resolve(editorProfileId);
}

export function isAnotherPersonsCronJob(
  job: CronStoredJob,
  editorProfileId: string | undefined,
): boolean {
  const owner = job.ownerProfileId;
  if (!owner || owner === GATEWAY_OWNER_PROFILE_ID) {
    return false;
  }
  const resolve = isUserProfileCatalogReady()
    ? (id: string) => readResidentUserProfileId(id)
    : (id: string) => id;
  const resident = resolve(owner);
  if (!resident) {
    return false;
  }
  return !editorProfileId || (resolve(editorProfileId) ?? editorProfileId) !== resident;
}

export function assertHumanCronExecutionAccess(
  human: HumanCronAccess,
  job: CronStoredJob,
  patch?: CronJobPatch,
  applied?: CronJobPatch,
): void {
  if (human.canManageAny || !isHostCommand(job, patch)) {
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
  human: HumanCronAccess,
  cfg: OpenClawConfig,
  previous: CronJob,
  next: CronStoredJob,
  defaultAgentId?: string,
  newExecution = false,
): Promise<void> {
  if (!human.directWriter || human.admin) {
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
