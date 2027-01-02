import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import type { SessionCreatedActor } from "../config/sessions/session-entry-provenance.js";
import { type OperatorRefusalCause, operatorRefusalText } from "../gateway/operator-refusal.js";
import {
  isUserProfileCatalogReady,
  readResidentUserProfileId,
} from "../state/user-profile-list.js";
import { prepareCurrentUserProfileIdentity } from "../state/user-profile-reads.js";
import { GUEST_JOB_ERROR, UNREADABLE_GUEST_ID } from "./store/saved-login-retirement.js";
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

function requireExistingOwner(recordedId: string, ownerId: string | undefined): void {
  if (!ownerId && recordedId !== GATEWAY_OWNER_PROFILE_ID) {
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
  requireExistingOwner(job.ownerProfileId, ownerId);
}

export async function assertCronOccurrenceHumanOwner(job: RecordedJobOwner): Promise<void> {
  if (!job.ownerProfileId || isUserProfileCatalogReady()) {
    assertCronHumanOwner(job);
    return;
  }
  const { profile } = await prepareCurrentUserProfileIdentity(job.ownerProfileId).catch(
    refuseUnavailableOwnerCatalog,
  );
  requireExistingOwner(job.ownerProfileId, profile?.profileId);
}

export function cronExecutionActor(job: RecordedJobOwner): SessionCreatedActor | undefined {
  return job.ownerProfileId
    ? { type: "human", source: "profile", id: job.ownerProfileId }
    : job.createdActor;
}

export function cronRunsHostCommand(
  job: Pick<CronStoredJob, "payload" | "schedule" | "streamSandbox">,
): boolean {
  return (
    job.payload.kind === "command" ||
    job.schedule.kind === "on-exit" ||
    (job.schedule.kind === "stream" && !job.streamSandbox)
  );
}

export function resolveCronOwnerTransferError(
  job: Pick<
    CronStoredJob,
    "ownerTransferPending" | "payload" | "schedule" | "streamSandbox" | "trigger" | "guestLimit"
  >,
): string | undefined {
  if (job.guestLimit?.profileId === UNREADABLE_GUEST_ID) {
    return GUEST_JOB_ERROR;
  }
  if (!job.ownerTransferPending || (job.payload.kind === "command" && !job.trigger)) {
    return undefined;
  }
  return cronRunsHostCommand(job)
    ? "This automation is waiting for its new owner. It runs a command, so an administrator must turn it on. They can take it over on the Automations page first."
    : "This automation is waiting for its new owner to accept it. The new owner can open it on the Automations page and turn it on, or an administrator can take it over there.";
}

export function clearCronOwnerAccountPins(job: CronStoredJob): void {
  delete job.messageEditTargets;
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

export function retireTransferredCronAuthority(job: CronStoredJob): void {
  delete job.messageEditTargets;
  if (job.runtimeAuthority) {
    job.runtimeAuthorityRecoveryRequired = true;
  }
  delete job.inferenceBinding;
  delete job.runtimeAuthority;
  delete job.toolsAllowProvenance;
}
