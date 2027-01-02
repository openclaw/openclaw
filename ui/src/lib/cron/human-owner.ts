import { GATEWAY_OWNER_PROFILE_ID } from "../../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { readOperatorRefusalCause } from "../../../../src/gateway/operator-refusal.js";
import { operatorScopeSatisfied } from "../../../../src/shared/operator-scope-compat.js";
import type { CronJob } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { readGatewayOperatorAccess } from "../../app/operator-access.ts";
import { profileDirectory } from "../profile-directory.ts";

const STREAM_OWNER_STOPPED = "This automation stopped because its owner can no longer run it.";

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

export function retireCronViewerActions(job: CronJob): CronJob {
  return job.canMakeStandalone ? { ...job, canMakeStandalone: undefined } : job;
}

export function canAcceptCronTransfer(
  gateway: ApplicationContext["gateway"],
  job: CronJob,
): boolean {
  const id = profileIdentity(gateway);
  const pending = job.pendingOwnerProfileId;
  if (!pending || !id || job.transferBlockedBySuspension || !job.configRevision) {
    return false;
  }
  return id === job.ownerProfileId
    ? canManageCronJob(gateway, job)
    : id === pending &&
        (pending === GATEWAY_OWNER_PROFILE_ID
          ? job.canAcceptTransfer === true
          : operatorScopeSatisfied("operator.write", gateway.snapshot.hello?.auth?.scopes ?? []));
}

function profileIdentity(gateway: ApplicationContext["gateway"]) {
  const identity = gateway.snapshot.selfUser?.identity;
  return identity?.type === "profile" ? identity.id : undefined;
}

export function resolveCronTakeover(
  gateway: ApplicationContext["gateway"],
  job: CronJob,
): "ready" | "signIn" | "recreate" | undefined {
  const id = profileIdentity(gateway);
  if (
    !readGatewayOperatorAccess(gateway.snapshot).canAdmin ||
    (id &&
      id === (profileDirectory(gateway).get(job.ownerProfileId ?? "")?.id ?? job.ownerProfileId)) ||
    job.payloadSource?.kind === "pluginCommand" ||
    job.transferBlockedBySuspension
  ) {
    return undefined;
  }
  if (job.canAcceptTransfer === false && job.pendingOwnerProfileId !== GATEWAY_OWNER_PROFILE_ID) {
    return "recreate";
  }
  if (!id || (id === GATEWAY_OWNER_PROFILE_ID && !job.canAcceptTransfer)) {
    return job.ownerProfileId || job.state.lastError?.includes("take it over")
      ? "signIn"
      : undefined;
  }
  return "ready";
}

export function cronLostAccess(
  job: CronJob,
): "access" | "channel" | "role" | "stopped" | "invitation" | "removed" | undefined {
  const stream = job.schedule.kind === "stream";
  const error = (stream && job.state.streamError) || job.state.lastError;
  const cause = readOperatorRefusalCause(error);
  if (!job.enabled) {
    return cause === "invitation-ended" ? "invitation" : undefined;
  }
  switch (cause) {
    case "automation-owner-removed":
      return "removed";
    case "channel-access-ended":
      return "channel";
    case "requester-access-ended":
    case "sign-in-ended":
      return "access";
    case "role-denies":
    case "agent-not-in-role":
      return "role";
    case "automation-host-sandbox-required":
      return stream ? "stopped" : "role";
    default:
      return error?.startsWith(STREAM_OWNER_STOPPED) ? "stopped" : undefined;
  }
}

export function canExecuteCronJob(
  gateway: ApplicationContext["gateway"] | null | undefined,
  job: Pick<CronJob, "streamExecutionHost"> & {
    schedule?: CronJob["schedule"];
    payload?: Pick<CronJob["payload"], "kind">;
  },
): boolean {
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
