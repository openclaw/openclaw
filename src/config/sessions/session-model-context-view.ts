import { preparedSessionTargetRelation } from "./prepared-session-store.js";
import type { MemorySessionActorOwner } from "./session-actor-memory-owner-contract.js";
import { sameSessionTranscriptContextVersion } from "./session-transcript-context-version.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";
import { SessionTranscriptWriterClaimReboundError } from "./session-transcript-writer-claim-error.js";
import {
  sessionModelContextMemoryOwner,
  type SessionTranscriptTargetBinding,
} from "./transcript-target-binding.js";

export { sessionModelContextMemoryOwner };
type ObservedTarget = SessionTranscriptTargetBinding & {
  [sessionModelContextMemoryOwner]?: MemorySessionActorOwner["identity"];
};

type SelectedModelContext = {
  getSessionTarget(): ObservedTarget | undefined;
  getTranscriptSnapshotVersion(): Readonly<SessionTranscriptContextVersion> | undefined;
  getLeafId(): string | null;
};

export function captureSessionModelContextView(source: SelectedModelContext) {
  const target = source.getSessionTarget();
  const snapshot = source.getTranscriptSnapshotVersion();
  const version = snapshot && { ...snapshot };
  const leafId = source.getLeafId();
  const owner = target?.[sessionModelContextMemoryOwner];
  const isBoundTo = (current: ObservedTarget | undefined) =>
    target && current
      ? preparedSessionTargetRelation(target, current) === "current"
      : target === current;
  return {
    isBoundTo,
    isCurrent(
      current: SelectedModelContext,
      appendedParent?: (id: string) => string | null | undefined,
    ): boolean {
      const selected = current.getSessionTarget();
      if (!isBoundTo(selected)) {
        throw new SessionTranscriptWriterClaimReboundError();
      }
      if (Boolean(owner) !== Boolean(selected?.[sessionModelContextMemoryOwner])) {
        throw new Error("Cannot verify the selected memory owner for transcript recovery");
      }
      let leaf = current.getLeafId();
      const after = current.getTranscriptSnapshotVersion();
      if (leaf === leafId && sameSessionTranscriptContextVersion(version, after)) {
        return true;
      }
      if (
        !appendedParent ||
        version?.rawSeq == null ||
        after?.rawSeq == null ||
        version.generation !== after.generation ||
        after.rawSeq <= version.rawSeq
      ) {
        return false;
      }
      for (let seq = after.rawSeq; seq > version.rawSeq; seq--) {
        const parent: string | null | undefined = leaf === null ? undefined : appendedParent(leaf);
        if (parent === undefined) {
          return false;
        }
        leaf = parent;
      }
      return leaf === leafId;
    },
  };
}
