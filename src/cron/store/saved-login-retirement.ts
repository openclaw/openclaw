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

export function retireSavedCronLogin(config: Record<string, unknown>): {
  config: Record<string, unknown>;
  disabledError?: string;
} {
  const { operatorSource, streamOperatorSource, requiresOperatorSource, ...job } = config;
  if (
    operatorSource === undefined &&
    streamOperatorSource === undefined &&
    requiresOperatorSource === undefined
  ) {
    return { config };
  }
  const source = isRecord(operatorSource) ? operatorSource.source : undefined;
  const snapshot = isRecord(source) && isRecord(source.snapshot) ? source.snapshot : undefined;
  const stream = isRecord(streamOperatorSource) ? streamOperatorSource : undefined;
  const streamSnapshot = isRecord(stream?.snapshot) ? stream.snapshot : stream;
  const ownerProfileId =
    text(job.ownerProfileId) ??
    humanProfileId(job.createdActor) ??
    text(snapshot?.profileId) ??
    text(streamSnapshot?.profileId);
  const provenance = isRecord(job.toolsAllowProvenance) ? job.toolsAllowProvenance : undefined;
  const guest =
    snapshot?.participationCeiling !== undefined ||
    streamSnapshot?.participationCeiling !== undefined;
  const scopes = snapshot?.scopes ?? streamSnapshot?.scopes;
  const limited = Array.isArray(scopes) && !scopes.includes("operator.admin");
  const disabledError = guest
    ? GUEST_JOB_ERROR
    : !ownerProfileId && provenance?.channelRequester === undefined
      ? UNKNOWN_PERSON_ERROR
      : undefined;
  return {
    config: {
      ...job,
      ...(ownerProfileId ? { ownerProfileId } : {}),
      ...(limited ? { limitedRights: true } : {}),
      ...(disabledError ? { enabled: false } : {}),
    },
    ...(disabledError ? { disabledError } : {}),
  };
}
