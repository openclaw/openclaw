import {
  intersectParticipationCeilings,
  type ParticipationCeiling,
} from "../agents/participation-ceiling.js";
import { isSessionParticipationSourceTarget } from "../config/sessions/session-participation-source.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { decodeQueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { isParticipantPublicationMethod } from "./session-method-policy.js";

export function readSessionDelegatedParticipation(entry: SessionEntry | undefined) {
  if (!entry?.delegatedOperatorSource) {
    return undefined;
  }
  const source = decodeQueuedOperatorRecoverySource(entry.delegatedOperatorSource);
  if (source.kind !== "gateway" || !source.snapshot.participationCeiling) {
    throw new Error("Delegated session requires its original participant source.");
  }
  return source.snapshot.participationCeiling;
}

/** Source admission permits the original return target and independently restricted child rows. */
export function resolveParticipantRunTarget(
  params: {
    participantRunAuthority?: { signal?: AbortSignal; participationCeiling?: ParticipationCeiling };
    method: string;
    requestParams: unknown;
  },
  target: { agentId: string; canonicalKey: string; entry: SessionEntry } | null,
): "source" | "child" | "publication" | undefined {
  const authority = params.participantRunAuthority;
  authority?.signal?.throwIfAborted();
  const ceiling = authority?.participationCeiling;
  if (!ceiling?.source || !target || target.agentId !== ceiling.source.agentId) {
    return undefined;
  }
  if (isSessionParticipationSourceTarget(ceiling, target)) {
    return "source";
  }
  const child = readSessionDelegatedParticipation(target.entry);
  if (child) {
    intersectParticipationCeilings(child, ceiling);
    return isParticipantPublicationMethod(params.method, params.requestParams)
      ? "publication"
      : "child";
  }
  return undefined;
}
