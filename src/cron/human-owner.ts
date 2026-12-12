import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { isConfiguredCommandOwner } from "../auto-reply/command-owner-facts.js";
import type { SessionCreatedActor } from "../config/sessions/session-entry-provenance.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { type OperatorRefusalCause, operatorRefusalText } from "../gateway/operator-refusal.js";
import { resolveUserChannelIdentity } from "../state/user-channel-identities.js";
import {
  isUserProfileCatalogReady,
  readResidentUserProfileId,
} from "../state/user-profile-list.js";
import { prepareCurrentUserProfileIdentity } from "../state/user-profile-reads.js";
import type { CronStoredJob } from "./types.js";

export class CronHumanOwnerUnavailableError extends Error {
  constructor(
    cause: OperatorRefusalCause,
    readonly retryable = false,
  ) {
    super(operatorRefusalText(cause, "run this automation"));
  }
}

type RecordedJobOwner = Pick<CronStoredJob, "ownerProfileId" | "createdActor">;

function refuseUnavailableOwnerCatalog(): never {
  throw new CronHumanOwnerUnavailableError("automation-owner-catalog-unavailable", true);
}

function requireExistingOwner(ownerId: string | undefined): void {
  if (!ownerId) {
    throw new CronHumanOwnerUnavailableError("automation-owner-removed");
  }
}

export function assertCronHumanOwner(job: RecordedJobOwner): void {
  if (!job.ownerProfileId) {
    if (job.createdActor?.type === "human" && job.createdActor.source === "profile") {
      throw new CronHumanOwnerUnavailableError("automation-owner-unrecorded");
    }
    return;
  }
  let ownerId: string | undefined;
  try {
    ownerId = readResidentUserProfileId(job.ownerProfileId);
  } catch {
    refuseUnavailableOwnerCatalog();
  }
  requireExistingOwner(ownerId);
}

/** Standalone schedulers can start an occurrence before a Gateway retains the profile catalog. */
export async function assertCronOccurrenceHumanOwner(job: RecordedJobOwner): Promise<void> {
  if (!job.ownerProfileId || isUserProfileCatalogReady()) {
    assertCronHumanOwner(job);
    return;
  }
  const { profile } = await prepareCurrentUserProfileIdentity(job.ownerProfileId).catch(
    refuseUnavailableOwnerCatalog,
  );
  requireExistingOwner(profile?.profileId);
}

/** A label cannot authorize a script copy; it can only reject a mismatched authenticated source. */
export function isCronScriptClonerSource(
  job: Pick<CronStoredJob, "createdActor" | "ownerProfileId">,
  source: NonNullable<CronStoredJob["operatorSource"]>["source"] | undefined,
): boolean {
  return (
    source?.kind === "gateway" &&
    job.createdActor?.type === "human" &&
    job.createdActor.source === "profile" &&
    job.createdActor.id === source.snapshot.profileId &&
    job.ownerProfileId === source.snapshot.profileId
  );
}

/** Audit provenance stays immutable; execution follows the current human owner. */
export function cronExecutionActor(
  job: Pick<CronStoredJob, "ownerProfileId" | "createdActor">,
): SessionCreatedActor | undefined {
  return job.ownerProfileId
    ? { type: "human", source: "profile", id: job.ownerProfileId }
    : job.createdActor;
}

/** A channel creator's role is what that sender gets now: owner, linked profile, else unlinked. */
export function resolveCronCreatorActor(
  cfg: OpenClawConfig,
  job: Pick<CronStoredJob, "toolsAllowProvenance">,
  actor: SessionCreatedActor | undefined,
): SessionCreatedActor | undefined {
  const requester =
    actor?.type === "human" && actor.source === "channel"
      ? job.toolsAllowProvenance?.channelRequester
      : undefined;
  if (!requester) {
    return actor;
  }
  if (isConfiguredCommandOwner(cfg, requester)) {
    return undefined;
  }
  const linked = resolveUserChannelIdentity({
    channelId: requester.channel,
    accountId: requester.accountId,
    senderId: requester.senderId,
  });
  return linked ? { type: "human", source: "profile", id: linked.profileId } : actor;
}

/** Model runs must not borrow a retained session's previous owner's credentials. */
export function resolveCronOwnerTransferRecoveryError(
  job: Pick<
    CronStoredJob,
    | "ownerTransferPending"
    | "useTransferredOwnerAccount"
    | "operatorSource"
    | "ownerProfileId"
    | "payload"
  >,
): string | undefined {
  if (
    (job.ownerTransferPending ||
      (job.useTransferredOwnerAccount &&
        (!job.ownerProfileId ||
          job.operatorSource?.source.snapshot.profileId !== job.ownerProfileId))) &&
    (job.payload.kind === "agentTurn" || job.payload.kind === "systemEvent")
  ) {
    return "This automation needs fresh execution authority. Reauthorize it from an authenticated owner turn before running it.";
  }
  return undefined;
}

/** A transferred model or fallback must not explicitly select the former owner's account. */
export function clearCronOwnerAccountPins(job: CronStoredJob): void {
  delete job.inferenceBinding;
  delete job.systemEventAccount;
  if (job.payload.kind !== "agentTurn") {
    return;
  }
  if (job.payload.model) {
    job.payload.model = splitTrailingAuthProfile(job.payload.model).model;
  }
  if (job.payload.fallbacks) {
    job.payload.fallbacks = job.payload.fallbacks.map(
      (model) => splitTrailingAuthProfile(model).model,
    );
  }
}

/** Remove the previous person's access without changing when the job is scheduled. */
export function retireTransferredCronAuthority(job: CronStoredJob): void {
  job.ownerTransferPending = true;
  delete job.useTransferredOwnerAccount;
  delete job.operatorSource;
  delete job.inferenceBinding;
  delete job.runtimeAuthority;
  job.runtimeAuthorityRecoveryRequired = true;
  delete job.toolsAllowProvenance;
  // Keep restrict-only sandbox and exec pins: losing them would broaden execution.
}
