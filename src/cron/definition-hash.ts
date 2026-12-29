import { stableStringify } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sha256Base64Url } from "../infra/crypto-digest.js";

export function hashCronJobConfigRevision(
  projected: Record<string, unknown>,
  skillMarker?: { value: unknown },
): string {
  const {
    pendingOwnerProfileId: _offer,
    updatedAtMs: _updatedAtMs,
    state: _state,
    ...definition
  } = projected;
  return hashCronJobDefinition(
    skillMarker ? { ...definition, skillReferenceSemantics: skillMarker.value } : definition,
  );
}

export function cronRequesterExecutionRevisionJob(
  job: Record<string, unknown>,
  forceEnabled = false,
): Record<string, unknown> {
  const {
    operatorSource: _operatorSource,
    description: _description,
    displayName: _displayName,
    openClawIdSuspension: _openClawIdSuspension,
    streamOperatorSource: _streamOperatorSource,
    createdActor: _createdActor,
    ownerProfileId: _ownerProfileId,
    ownerTransferPending: _ownerTransferPending,
    toolsAllowProvenance: _toolsAllowProvenance,
    ...executableJob
  } = job;
  return forceEnabled ? { ...executableJob, enabled: true } : executableJob;
}

export function hashCronJobDefinition(definition: Record<string, unknown>): string {
  const payload = isRecord(definition.payload) ? definition.payload : undefined;
  const env = payload && isRecord(payload.env) ? payload.env : undefined;
  if (payload?.kind !== "command" || !env) {
    return `sha256:${sha256Base64Url(stableStringify(definition))}`;
  }

  const foldedKeys = new Set<string>();
  const hasWindowsCollision = Object.keys(env).some((key) => {
    const folded = key.toLowerCase();
    if (foldedKeys.has(folded)) {
      return true;
    }
    foldedKeys.add(folded);
    return false;
  });
  if (!hasWindowsCollision) {
    return `sha256:${sha256Base64Url(stableStringify(definition))}`;
  }

  const { env: _env, ...payloadWithoutEnv } = payload;
  const orderedDefinition = {
    ...definition,
    payload: { ...payloadWithoutEnv, envEntries: Object.entries(env) },
  };
  return `sha256:${sha256Base64Url(stableStringify(orderedDefinition))}`;
}
