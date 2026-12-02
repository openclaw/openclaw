import type { SessionCreatedActor } from "../config/sessions/session-entry-provenance.js";
import { type OperatorRefusalCause, operatorRefusalText } from "../gateway/operator-refusal.js";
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

/** Legacy jobs keep their execution semantics until their human owner changes. */
export function hasTransferredCronOwner(
  job: Pick<CronStoredJob, "ownerProfileId" | "createdActor">,
): boolean {
  if (!job.ownerProfileId) {
    return false;
  }
  const creator = job.createdActor;
  return (
    creator?.type !== "human" || creator.source !== "profile" || creator.id !== job.ownerProfileId
  );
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

/** Model runs must not borrow a retained session's previous owner's credentials. */
export function resolveCronOwnerTransferRecoveryError(
  job: Pick<CronStoredJob, "ownerTransferPending" | "payload">,
): string | undefined {
  if (
    job.ownerTransferPending &&
    (job.payload.kind === "agentTurn" || job.payload.kind === "systemEvent")
  ) {
    return "This automation needs fresh execution authority. Select an inference account or reauthorize it from an authenticated owner turn before running it.";
  }
  return undefined;
}

/** A management transfer is not permission to lend the previous person's credentials. */
export function retireTransferredCronAuthority(job: CronStoredJob): void {
  job.enabled = false;
  job.ownerTransferPending = true;
  delete job.state.nextRunAtMs;
  delete job.operatorSource;
  delete job.inferenceBinding;
  delete job.runtimeAuthority;
  job.runtimeAuthorityRecoveryRequired = true;
  delete job.toolsAllowProvenance;
  // Keep restrict-only sandbox and exec pins: losing them would broaden execution.
}
