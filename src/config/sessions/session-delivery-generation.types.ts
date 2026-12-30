import type { ChatRef } from "../../sessions/chat-ref.js";
import type {
  SessionEntryCreationOperation,
  SessionSharingEntry,
} from "./session-accessor.sqlite-entry-cache.types.js";
import type { SessionSourceAssertion } from "./session-source-authority.js";

export type SessionGenerationEntry = Pick<
  SessionSharingEntry,
  "sessionId" | "lifecycleRevision" | "permissionMode" | "toolOverrides"
>;

export type TranscriptPin = { sessionId: string | null; lifecycleRevision?: string | null };

export type LeaseFacts = Pick<ChatRef, "agentId" | "storePath" | "sessionKey"> & {
  env?: NodeJS.ProcessEnv;
  sessionId?: string | null;
  lifecycleRevision?: string | null;
  exact?: "transcript" | "lifecycle";
};

export function matchesSessionGeneration(
  input: Pick<LeaseFacts, "sessionId" | "lifecycleRevision" | "exact">,
  entry: Pick<SessionGenerationEntry, "sessionId" | "lifecycleRevision"> | null | undefined,
): boolean {
  if (!entry || input.sessionId === null) {
    return Boolean(entry) !== (input.sessionId === null);
  }
  return (
    !input.exact ||
    ((input.exact === "lifecycle" || entry.sessionId === input.sessionId) &&
      (entry.lifecycleRevision ?? null) === (input.lifecycleRevision ?? null))
  );
}

export type SessionGenerationLease = {
  assertCurrent: SessionSourceAssertion;
  assertNativeTransactionCurrent: SessionSourceAssertion;
  assertDeliveryCurrent: () => void;
  readSessionSettings: () => Readonly<SessionGenerationEntry> | undefined;
  prepareRead: () => Promise<void> | undefined;
  release: () => void;
  bindCreation: (
    operation: SessionEntryCreationOperation,
    publishBinding?: (
      binding: Pick<SessionGenerationEntry, "sessionId" | "lifecycleRevision">,
    ) => void,
  ) => SessionSourceAssertion;
  isCreationAdopted: () => boolean;
};
