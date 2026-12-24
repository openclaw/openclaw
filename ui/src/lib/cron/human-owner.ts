import { GATEWAY_OWNER_PROFILE_ID } from "../../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { operatorScopeSatisfied } from "../../../../src/shared/operator-scope-compat.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { CronJob } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { readGatewayOperatorAccess } from "../../app/operator-access.ts";
import type { OpenClawIdStatusResult } from "../openclaw-id/types.ts";
import { profileDirectory } from "../profile-directory.ts";

export function canManageCronJob(
  gateway: ApplicationContext["gateway"],
  job: Pick<CronJob, "ownerProfileId" | "canManage">,
): boolean {
  const snapshot = gateway.snapshot;
  if (readGatewayOperatorAccess(snapshot).canAdmin) {
    return true;
  }
  if (!operatorScopeSatisfied("operator.write", snapshot.hello?.auth?.scopes ?? [])) {
    return false;
  }
  if (job.canManage !== undefined) {
    return job.canManage;
  }
  const identity = snapshot.selfUser?.identity;
  const ownerId = job.ownerProfileId;
  const directory = profileDirectory(gateway);
  return Boolean(
    ownerId &&
    ownerId !== GATEWAY_OWNER_PROFILE_ID &&
    identity?.type === "profile" &&
    identity.id !== GATEWAY_OWNER_PROFILE_ID &&
    (directory.get(ownerId)?.id ?? ownerId) === identity.id,
  );
}

export async function isSharedCronOwnerConnection(client: GatewayBrowserClient) {
  const status = await client.request<OpenClawIdStatusResult>("openclawId.status", {});
  return (
    status?.channel === "tunnel" && status.owner === true && status.connection?.kind === "owner"
  );
}

export function retireCronViewerActions(job: CronJob): CronJob {
  const sharedOffer = job.pendingOwnerProfileId === GATEWAY_OWNER_PROFILE_ID;
  if (
    job.canUseOwnAccount === undefined &&
    job.pendingOwnerAuthorization?.canAuthorize !== true &&
    (!sharedOffer || job.canAcceptTransfer === false)
  ) {
    return job;
  }
  return {
    ...job,
    canUseOwnAccount: undefined,
    ...(job.pendingOwnerAuthorization
      ? { pendingOwnerAuthorization: { canAuthorize: false } }
      : {}),
    ...(sharedOffer ? { canAcceptTransfer: false } : {}),
  };
}

export function canAcceptCronTransfer(
  gateway: ApplicationContext["gateway"],
  job: CronJob,
  verifiedSharedOwner: boolean,
): boolean {
  const identity = gateway.snapshot.selfUser?.identity;
  const pending = job.pendingOwnerProfileId;
  if (
    !pending ||
    job.transferBlockedBySuspension ||
    !job.configRevision ||
    identity?.type !== "profile"
  ) {
    return false;
  }
  if (identity.id === job.ownerProfileId) {
    return canManageCronJob(gateway, job);
  }
  return (
    identity.id === pending &&
    (pending === GATEWAY_OWNER_PROFILE_ID
      ? (job.canAcceptTransfer ?? verifiedSharedOwner) &&
        readGatewayOperatorAccess(gateway.snapshot).canAdmin
      : operatorScopeSatisfied("operator.write", gateway.snapshot.hello?.auth?.scopes ?? []))
  );
}

export function canExecuteCronJob(
  gateway: ApplicationContext["gateway"] | null | undefined,
  job: Pick<CronJob, "streamExecutionHost" | "pendingOwnerAuthorization"> & {
    schedule?: CronJob["schedule"];
    payload?: Pick<CronJob["payload"], "kind">;
  },
  action?: "run" | "resume",
): boolean {
  if (
    action &&
    job.pendingOwnerAuthorization &&
    (action === "run" || !job.pendingOwnerAuthorization.canAuthorize)
  ) {
    return false;
  }
  return (
    Boolean(gateway && readGatewayOperatorAccess(gateway.snapshot).canAdmin) ||
    Boolean(
      job.payload &&
      job.schedule &&
      job.payload.kind !== "command" &&
      job.schedule.kind !== "on-exit" &&
      (job.schedule.kind !== "stream" || job.streamExecutionHost === "sandbox"),
    )
  );
}
