import { isRecord } from "@openclaw/normalization-core/record-coerce";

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
  const sender =
    !ownerProfileId &&
    payload?.kind === "command" &&
    job.trigger === undefined &&
    isRecord(streamOperatorSource) &&
    streamOperatorSource.kind === "channel-owner" &&
    isRecord(streamOperatorSource.sender)
      ? streamOperatorSource.sender
      : undefined;
  const recorded = isRecord(job.toolsAllowProvenance) ? job.toolsAllowProvenance : undefined;
  const provenance =
    sender && !recorded?.channelRequester
      ? {
          ...(recorded ?? { version: 1, source: "authenticated-requester" }),
          channelRequester: {
            version: 1,
            channel: sender.channelId,
            accountId: sender.accountId,
            senderId: sender.senderId,
          },
        }
      : recorded;
  const origin = isRecord(provenance?.callerOrigin) ? provenance.callerOrigin : undefined;
  const dashboardOrigin =
    provenance !== undefined &&
    snapshots.some((snapshot) => snapshot.sourceIngress === "control-ui") &&
    (!origin || origin.kind === "unknown" || origin.channel === "webchat");
  const scopeLimit = snapshots
    .map(({ scopes }) => scopes)
    .find((scopes) => Array.isArray(scopes) && !scopes.includes("operator.admin"));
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
      ...(scopeLimit ? { scopeLimit } : {}),
      ...(ownerTransferPending && !useTransferredOwnerAccount
        ? { ownerTransferPending: true }
        : {}),
      ...(provenance ? { toolsAllowProvenance: provenance } : {}),
      ...(dashboardOrigin
        ? { toolsAllowProvenance: { ...provenance, callerOrigin: { kind: "control-ui" } } }
        : {}),
      ...(disabledError ? { enabled: false } : {}),
    },
    ...(disabledError ? { disabledError } : {}),
  };
}
