import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ScheduleLineage } from "../../gateway/openclaw-id/schedule-lineage.js";

const GUEST_JOB_ERROR =
  "This automation was created by a guest. Guests can no longer run automations. An owner can review and enable it.";
const UNKNOWN_PERSON_ERROR =
  "This automation does not say who it belongs to. An owner can review and enable it.";

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function humanProfileId(actor: unknown): string | undefined {
  return isRecord(actor) && actor.type === "human" && actor.source === "profile"
    ? text(actor.id)
    : undefined;
}

function savedSnapshot(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (isRecord(value.source)) {
    return savedSnapshot(value.source);
  }
  return isRecord(value.snapshot) ? value.snapshot : value;
}

function savedLineage(snapshot: Record<string, unknown>): ScheduleLineage | "unknown" | undefined {
  const principal = snapshot.openclawIdPrincipal;
  if (isRecord(principal)) {
    const authority = isRecord(principal.authority) ? principal.authority : {};
    const clawId = text(authority.clawId);
    const generation = text(authority.generation);
    const rootPub = text(authority.rootPub);
    if (clawId && generation && authority.v === 2) {
      return { v: 2, clawId, generation };
    }
    return clawId && rootPub ? { clawId, rootPub } : "unknown";
  }
  const policy = isRecord(snapshot.authPolicy) ? snapshot.authPolicy : undefined;
  return isRecord(policy?.browserOrigin) && policy.browserOrigin.openclawIdTunnel
    ? "unknown"
    : undefined;
}

export function retireSavedCronLogin(config: Record<string, unknown>): {
  config: Record<string, unknown>;
  disabledError?: string;
} {
  const {
    operatorSource,
    streamOperatorSource,
    requiresOperatorSource,
    ownerTransferPending,
    useTransferredOwnerAccount,
    ...job
  } = config;
  const payload = isRecord(job.payload) ? job.payload : undefined;
  const sandbox = isRecord(job.streamSandbox) ? job.streamSandbox : undefined;
  const {
    operatorSource: sandboxSource,
    operator: sandboxOperator,
    ...streamSandbox
  } = sandbox ?? {};
  const saved = [operatorSource, streamOperatorSource, sandboxSource, sandboxOperator];
  if (
    [...saved, requiresOperatorSource, useTransferredOwnerAccount].every(
      (value) => value === undefined,
    ) &&
    payload?.kind !== "operatorScript"
  ) {
    return { config };
  }
  const snapshots = saved.map(savedSnapshot).filter((value) => value !== undefined);
  const ownerProfileId =
    text(job.ownerProfileId) ??
    humanProfileId(job.createdActor) ??
    snapshots.map((snapshot) => text(snapshot.profileId)).find(Boolean);
  const provenance = isRecord(job.toolsAllowProvenance) ? job.toolsAllowProvenance : undefined;
  const origin = isRecord(provenance?.callerOrigin) ? provenance.callerOrigin : undefined;
  const dashboardOrigin =
    provenance !== undefined &&
    snapshots.some((snapshot) => snapshot.sourceIngress === "control-ui") &&
    (!origin || origin.kind === "unknown" || origin.channel === "webchat");
  const lineage = snapshots.map(savedLineage).find(Boolean);
  const limited = snapshots.some(
    ({ scopes }) => Array.isArray(scopes) && !scopes.includes("operator.admin"),
  );
  const disabledError = snapshots.some((snapshot) => snapshot.participationCeiling !== undefined)
    ? GUEST_JOB_ERROR
    : !ownerProfileId && provenance?.channelRequester === undefined
      ? UNKNOWN_PERSON_ERROR
      : undefined;
  return {
    config: {
      ...job,
      ...(sandbox ? { streamSandbox } : {}),
      ...(payload?.kind === "operatorScript" ? { payload: { ...payload, kind: "script" } } : {}),
      ...(ownerProfileId ? { ownerProfileId } : {}),
      ...(limited ? { limitedRights: true } : {}),
      ...(ownerTransferPending && !useTransferredOwnerAccount
        ? { ownerTransferPending: true }
        : {}),
      ...(dashboardOrigin
        ? { toolsAllowProvenance: { ...provenance, callerOrigin: { kind: "control-ui" } } }
        : {}),
      ...(lineage ? { openClawIdLineage: lineage } : {}),
      ...(disabledError ? { enabled: false } : {}),
    },
    ...(disabledError ? { disabledError } : {}),
  };
}
