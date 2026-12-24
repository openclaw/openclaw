import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import type { SessionCreatedActor } from "../config/sessions/session-entry-provenance.js";
import { type OperatorRefusalCause, operatorRefusalText } from "../gateway/operator-refusal.js";
import { parseUserModelAuthProfileId } from "../state/user-model-account-id.js";
import {
  isUserProfileCatalogReady,
  readResidentUserProfileId,
} from "../state/user-profile-list.js";
import { prepareCurrentUserProfileIdentity } from "../state/user-profile-reads.js";
import { createTrustedCronScheduledToolPolicy } from "./scheduled-tool-policy.js";
import type { CronJobPatch, CronStoredJob } from "./types.js";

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

export function cronExecutionActor(
  job: Pick<CronStoredJob, "ownerProfileId" | "createdActor">,
): SessionCreatedActor | undefined {
  return job.ownerProfileId
    ? { type: "human", source: "profile", id: job.ownerProfileId }
    : job.createdActor;
}

export function resolveCronOwnerTransferRecoveryError(
  job: Pick<
    CronStoredJob,
    | "ownerTransferPending"
    | "useTransferredOwnerAccount"
    | "operatorSource"
    | "ownerProfileId"
    | "requiresOperatorSource"
  >,
): string | undefined {
  if (
    !job.ownerTransferPending &&
    (!job.useTransferredOwnerAccount ||
      (job.ownerProfileId && job.operatorSource?.source.snapshot.profileId === job.ownerProfileId))
  ) {
    return undefined;
  }
  return job.requiresOperatorSource
    ? operatorRefusalText("automation-script-source-required", "authorize this script")
    : "This automation needs fresh execution authority. Its owner must authorize future runs from their signed-in account.";
}

export function cronJobRequiresHostAdmin(
  job: Pick<CronStoredJob, "payload" | "schedule" | "streamSandbox">,
  patch?: CronJobPatch,
): boolean {
  return (
    job.payload.kind === "command" ||
    job.schedule.kind === "on-exit" ||
    patch?.payload?.kind === "command" ||
    patch?.schedule?.kind === "on-exit" ||
    ((job.schedule.kind === "stream" || patch?.schedule?.kind === "stream") && !job.streamSandbox)
  );
}

export function clearCronOwnerAccountPins(job: CronStoredJob, ownerProfileId?: string): void {
  delete job.inferenceBinding;
  delete job.systemEventAccount;
  if (job.payload.kind !== "agentTurn") {
    return;
  }
  const keepReceivingAccount = (model: string) => {
    const ref = splitTrailingAuthProfile(model);
    return ownerProfileId &&
      ref.profile &&
      parseUserModelAuthProfileId(ref.profile)?.ownerProfileId === ownerProfileId
      ? model
      : ref.model;
  };
  if (job.payload.model) {
    job.payload.model = keepReceivingAccount(job.payload.model);
  }
  if (job.payload.fallbacks) {
    job.payload.fallbacks = job.payload.fallbacks.map(keepReceivingAccount);
  }
}

export function retireTransferredCronAuthority(job: CronStoredJob): void {
  job.ownerTransferPending = true;
  delete job.useTransferredOwnerAccount;
  delete job.operatorSource;
  delete job.inferenceBinding;
  if (job.runtimeAuthority) {
    job.runtimeAuthorityRecoveryRequired = true;
  }
  delete job.runtimeAuthority;
  delete job.toolsAllowProvenance;
}

export function resolveCronOwnerAccountReplacementRefusal(job: CronStoredJob): string | undefined {
  if (job.openClawIdSuspension) {
    return "Reauthorize the suspended automation from the OpenClaw ID reset review.";
  }
  if (
    job.requiresOperatorSource ||
    job.pluginCommand ||
    job.toolsAllowExecTarget ||
    job.toolsAllowExecTargetRequirement ||
    job.streamOperatorSource ||
    job.streamSandbox ||
    job.schedule.kind === "stream" ||
    job.schedule.kind === "on-exit" ||
    job.payload.kind === "command"
  ) {
    return "This automation needs separate script or process authorization. Recreate it from your account using its existing approval flow.";
  }
  return undefined;
}

export function assertCronOwnerAccountReplacementSupported(job: CronStoredJob): void {
  const refusal = resolveCronOwnerAccountReplacementRefusal(job);
  if (refusal) {
    throw new TypeError(refusal);
  }
}

export function replaceCronOwnerAccountAuthority(job: CronStoredJob): void {
  assertCronOwnerAccountReplacementSupported(job);
  clearCronOwnerAccountPins(job, job.ownerProfileId);
  retireTransferredCronAuthority(job);
  delete job.pendingOwnerProfileId;
  delete job.ownerTransferPending;
  job.scheduledToolPolicy = createTrustedCronScheduledToolPolicy();
  job.useTransferredOwnerAccount = true;
}
