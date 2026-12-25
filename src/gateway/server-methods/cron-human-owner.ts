import { isDeepStrictEqual } from "node:util";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../../packages/gateway-protocol/src/client-info.js";
import type { CronGetParams } from "../../../packages/gateway-protocol/src/schema/cron.types.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { captureScheduledOperatorSource } from "../../agents/operator-run-recovery-source.js";
import { resolveAgentMainSessionKey } from "../../config/sessions/main-session.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveCronJobEffectiveAgentId } from "../../cron/agent-id.js";
import {
  CronJobConfigRevisionConflictError,
  cronJobNameEntersPrompt,
  resolveCronJobConfigRevision,
} from "../../cron/config-revision.js";
import {
  cronJobRequiresHostAdmin,
  resolveCronOwnerAccountReplacementRefusal,
} from "../../cron/human-owner.js";
import { normalizeCronJobPatch } from "../../cron/normalize.js";
import { cronPersonalProfileMatchesOwner } from "../../cron/operator-source-retention.js";
import {
  cronJobUsesCurrentOwnerAccount,
  isCronReceivingOwnerSource,
} from "../../cron/service/jobs-tool-policy.js";
import { resolveCronSessionTargetSessionKey } from "../../cron/session-target.js";
import { cronUpdateRequiresStreamExecAuthority } from "../../cron/stream-exec-authority.js";
import type { CronJob, CronJobPatch, CronStoredJob } from "../../cron/types.js";
import { normalizeOptionalAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { isOpenClawIdEnabled } from "../../shared/openclaw-id-policy.js";
import { operatorScopeSatisfied } from "../../shared/operator-scope-compat.js";
import { prepareUserProfileSelectionAuthority } from "../../state/user-channel-identity-operations.js";
import { readResidentUserProfileId } from "../../state/user-profile-list.js";
import { readCronSourceRefusal } from "../cron-operator-source.js";
import { resolveOpenClawIdOwnerProfile } from "../openclaw-id/owner-account.js";
import { sameScheduleLineage } from "../openclaw-id/schedule-lineage.js";
import {
  currentOwnerDevicePrincipal,
  type OpenClawIdTunnelPrincipal,
} from "../openclaw-id/tunnel-principal.js";
import { CronPermissionRefusal } from "../operator-refusal.js";
import { authorizeGatewaySessionCreation } from "../operator-role-policy.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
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
import { resolveSessionStoreIdentity } from "../session-store-key.js";
import { isDirectGatewayUserClient } from "./cron-creator-authority-admission.js";
import type { GatewayClient, GatewayRequestHandlerOptions } from "./types.js";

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
  const canSupplyAccount =
    client?.internal?.authenticatedOperator === true &&
    directWriter &&
    (admin || owner?.profileId !== GATEWAY_OWNER_PROFILE_ID);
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
  const canReplaceAccount = (job: CronStoredJob) =>
    canSupplyAccount && (admin || (job.ownerProfileId !== GATEWAY_OWNER_PROFILE_ID && owns(job)));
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
    canSupplyAccount,
    canReplaceAccount,
    supportsOwnAccount: hasGatewayClientCap(
      client?.connect?.caps,
      GATEWAY_CLIENT_CAPS.CRON_ACCOUNT_ELIGIBILITY,
    ),
    canUseOwnAccount: (job: CronStoredJob, needsRecovery = false) =>
      canReplaceAccount(job) &&
      resolveCronOwnerAccountReplacementRefusal(job) === undefined &&
      (admin ||
        needsRecovery ||
        job.ownerProfileId !== owner?.profileId ||
        (job.operatorSource !== undefined &&
          job.operatorSource.source.snapshot.profileId !== owner?.profileId) ||
        job.useTransferredOwnerAccount === true),
    canAuthorizeOwnerExecution: (job: CronStoredJob) =>
      Boolean(
        directWriter &&
        owner &&
        (owner.profileId === GATEWAY_OWNER_PROFILE_ID
          ? job.ownerProfileId === owner.profileId && admin
          : cronPersonalProfileMatchesOwner(
              owner.profileId,
              job.ownerProfileId,
              readResidentUserProfileId,
            )) &&
        job.ownerTransferPending &&
        !job.requiresOperatorSource &&
        (!cronJobRequiresHostAdmin(job) || admin) &&
        !job.openClawIdSuspension,
      ),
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

export async function prepareCronAccountViewer(
  options: GatewayRequestHandlerOptions,
  accountTarget?: CronGetParams["accountTarget"],
) {
  const human = captureHumanCronAccess(options.client);
  if (!human.supportsOwnAccount || !human.canSupplyAccount || !options.hasCurrentClientAuthority) {
    return undefined;
  }
  const prepared = await prepareGatewayOperatorRunAuthority(options).catch(() => undefined);
  if (!prepared) {
    return undefined;
  }
  let target: CronJobPatch | null | undefined;
  if (accountTarget) {
    try {
      target = normalizeCronJobPatch(accountTarget);
    } catch {
      target = null;
    }
  }
  const accountJob = (job: CronStoredJob): CronStoredJob | undefined => {
    if (target === undefined) {
      return job;
    }
    if (!target) {
      return undefined;
    }
    const next = {
      ...job,
      ...("agentId" in target ? { agentId: normalizeOptionalAgentId(target.agentId) } : {}),
      ...("sessionKey" in target ? { sessionKey: normalizeOptionalString(target.sessionKey) } : {}),
      ...(target.sessionTarget ? { sessionTarget: target.sessionTarget } : {}),
    };
    try {
      if (next.sessionTarget !== "main") {
        for (const sessionKey of [
          next.sessionKey,
          resolveCronSessionTargetSessionKey(next.sessionTarget),
        ]) {
          if (sessionKey) {
            resolveSessionStoreIdentity({
              cfg: options.context.getRuntimeConfig(),
              sessionKey,
              agentId: next.agentId,
            });
          }
        }
      }
      return next;
    } catch {
      return undefined;
    }
  };
  const currentSource = (job: CronStoredJob) => {
    try {
      if (prepared.authority.signal?.aborted) {
        return undefined;
      }
      return captureScheduledOperatorSource({
        authority: prepared.authority,
        agentId: resolveCronJobEffectiveAgentId(job, options.context.cron.getDefaultAgentId()),
        sourceRunId: "cron-account-view",
        independent: true,
      });
    } catch {
      return undefined;
    }
  };
  const checked = new Map<string, boolean>();
  const allowedTargets = new Map<string, { revision: string; saved: boolean; account: boolean }>();
  const needsRecovery = (job: CronStoredJob) =>
    job.operatorSource !== undefined &&
    checked.get(JSON.stringify(job.operatorSource.source.snapshot)) === true;
  const assertCurrent = () => {
    prepared.authority.signal?.throwIfAborted();
    options.signal?.throwIfAborted();
    if (options.hasCurrentClientAuthority?.() === false) {
      throw new Error("Cron account viewer authority closed");
    }
  };
  const canAccess = async (job: CronStoredJob, next: CronStoredJob) => {
    try {
      await assertHumanCronTargetAccess(
        options.client,
        human,
        options.context.getRuntimeConfig(),
        job,
        next,
        options.context.cron.getDefaultAgentId(),
        true,
      );
      assertCurrent();
      return true;
    } catch {
      assertCurrent();
      return false;
    }
  };
  return {
    release: prepared.release,
    prepare: human.admin
      ? undefined
      : async (jobs: readonly CronStoredJob[]) => {
          for (const job of jobs) {
            const eligible = human.canUseOwnAccount(job, true);
            const pending = human.canAuthorizeOwnerExecution(job);
            if (!eligible && !pending) {
              continue;
            }
            const fresh = currentSource(job);
            const next = accountJob(job);
            const replacement = next === job ? fresh : next && currentSource(next);
            const canRecover =
              eligible && isCronReceivingOwnerSource(replacement, human.profileId, job);
            const canAuthorize = pending && isCronReceivingOwnerSource(fresh, human.profileId, job);
            if (!canRecover && !canAuthorize) {
              continue;
            }
            const snapshot = job.operatorSource?.source.snapshot;
            if (
              snapshot &&
              canRecover &&
              !human.canUseOwnAccount(job) &&
              !isDeepStrictEqual(snapshot, replacement?.snapshot)
            ) {
              const key = JSON.stringify(snapshot);
              if (!checked.has(key)) {
                try {
                  const refusal = await readCronSourceRefusal({
                    snapshot,
                    context: options.context,
                    assertCurrent,
                  });
                  checked.set(
                    key,
                    refusal !== undefined && refusal.refusal !== "access-check-unavailable",
                  );
                } catch {
                  assertCurrent();
                  checked.set(key, false);
                }
              }
            }
            const offerAccount =
              canRecover &&
              human.canUseOwnAccount(job, needsRecovery(job)) &&
              !cronJobUsesCurrentOwnerAccount(job, fresh);
            if (!canAuthorize && !offerAccount) {
              continue;
            }
            const revision = resolveCronJobConfigRevision(job);
            const saved =
              (canAuthorize || (offerAccount && next === job)) && (await canAccess(job, job));
            const account = Boolean(
              offerAccount && next && (next === job ? saved : await canAccess(job, next)),
            );
            if (saved || account) {
              allowedTargets.set(job.id, { revision, saved, account });
            }
          }
        },
    canAccessTarget: (job: CronStoredJob, action: "saved" | "account") => {
      const allowed = allowedTargets.get(job.id);
      return (
        human.admin ||
        Boolean(allowed?.[action] && allowed.revision === resolveCronJobConfigRevision(job))
      );
    },
    needsRecovery,
    currentSource,
    accountSource: (job: CronStoredJob, saved: ReturnType<typeof currentSource>) => {
      const next = accountJob(job);
      return next === job ? saved : next && currentSource(next);
    },
  };
}

export type CronAccountViewer = Awaited<ReturnType<typeof prepareCronAccountViewer>>;

export function cronViewerAccess(
  human: HumanCronAccess,
  view: Record<string, unknown>,
  job?: CronStoredJob,
  accountViewer?: CronAccountViewer,
) {
  const current =
    job && job.id === view.id && job.ownerProfileId === view.ownerProfileId ? job : undefined;
  const canManage = Boolean(current && human.canManage(current));
  const eligible = Boolean(
    current &&
    human.supportsOwnAccount &&
    human.canUseOwnAccount(current, accountViewer?.needsRecovery(current)),
  );
  const currentRevision =
    current &&
    (eligible ||
      (human.supportsOwnAccount && current.ownerTransferPending) ||
      view.pendingOwnerProfileId) &&
    resolveCronJobConfigRevision(current) === view.configRevision;
  const source = current && currentRevision ? accountViewer?.currentSource(current) : undefined;
  const replacement =
    current && currentRevision ? accountViewer?.accountSource(current, source) : undefined;
  const canAuthorize = Boolean(
    current &&
    current.ownerTransferPending &&
    isCronReceivingOwnerSource(source, human.profileId, current) &&
    accountViewer?.canAccessTarget(current, "saved"),
  );
  const ownAccount = human.supportsOwnAccount
    ? {
        canUseOwnAccount: Boolean(
          eligible &&
          current &&
          isCronReceivingOwnerSource(replacement, human.profileId, current) &&
          accountViewer?.canAccessTarget(current, "account") &&
          !cronJobUsesCurrentOwnerAccount(current, source),
        ),
        ...(current &&
        currentRevision &&
        current.ownerTransferPending &&
        !current.requiresOperatorSource &&
        !current.openClawIdSuspension
          ? {
              pendingOwnerAuthorization: {
                canAuthorize: canAuthorize && human.canAuthorizeOwnerExecution(current),
              },
            }
          : {}),
      }
    : {};
  const pending = view.pendingOwnerProfileId;
  const shared = pending === GATEWAY_OWNER_PROFILE_ID;
  if (!pending || (!shared && !current?.openClawIdSuspension)) {
    return { canManage, ...ownAccount };
  }
  const offer =
    current && current.pendingOwnerProfileId === pending && currentRevision ? current : undefined;
  const blocked = offer?.openClawIdSuspension;
  return {
    canManage,
    ...ownAccount,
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

function isPassiveControl([key, value]: [string, unknown]) {
  return (
    key === "name" ||
    key === "ownerProfileId" ||
    key === "displayName" ||
    key === "description" ||
    (key === "enabled" && value === false)
  );
}

export function humanCronUpdatePatch(
  human: HumanCronAccess,
  job: CronStoredJob,
  submitted: CronJobPatch,
): { patch: CronJobPatch; passiveHost: boolean } {
  const passiveHost = !human.canManageAny && cronJobRequiresHostAdmin(job, submitted);
  if (!passiveHost) {
    return { patch: submitted, passiveHost };
  }
  const patch: CronJobPatch = Object.fromEntries(
    Object.entries(submitted).filter(isPassiveControl),
  );
  if (cronJobNameEntersPrompt(job) && patch.name !== undefined) {
    const label = patch.name.trim();
    if (label !== job.name && patch.displayName === undefined) {
      patch.displayName = label;
    }
    delete patch.name;
  }
  return { patch, passiveHost };
}

export function assertHumanCronExecutionAccess(
  human: HumanCronAccess,
  job: CronStoredJob,
  patch?: CronJobPatch,
  applied?: CronJobPatch,
): void {
  if (human.canManageAny || !cronJobRequiresHostAdmin(job, patch)) {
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
    (!cronJobNameEntersPrompt(job) ||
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
      const error =
        (!current.target &&
          facts.storageTarget.agentId !== agentId &&
          authorizeGatewaySessionCreation(
            { cfg, client, agentId: facts.storageTarget.agentId },
            { policy: projected.policy },
          )) ||
        authorizePreparedSessionMutation(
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
