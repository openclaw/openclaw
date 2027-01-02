import type { RequesterOrigin } from "../../agents/requester-origin.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import type { SessionActorStorageBinding } from "./session-actor-storage-binding.js";
import type { SessionPendingInputAuthority } from "./session-pending-input-authority.js";
import type { SessionPendingInputEndCause } from "./session-pending-input-end-cause.types.js";
import type { SessionPendingInputState } from "./session-pending-input-receipt.types.js";
import type { SessionPendingInputWorkerFacts } from "./session-pending-input.types.js";

export type SessionPendingInputOwner = Omit<
  SessionPendingInputWorkerFacts,
  "preparedAuthority" | "sources"
> & {
  sessionActor?: SessionActorStorageBinding;
  requesterOrigin?: RequesterOrigin;
  workerDatabasePath: string;
  config?: OpenClawConfig;
  assertCurrent: () => void;
  assertReadCurrent: () => void | Promise<void>;
  activeClaims?: number;
  preparePendingClaim?: () => Promise<void> | undefined;
  assertMentionInvitationCurrent?: () => void;
  authority?: SessionPendingInputAuthority;
  consumed?: true;
  awaitsCommittedReply?: true;
  promotedOwner?: SessionPendingInputOwner;
  settling?: true;
  finish: (
    disposition: Exclude<SessionPendingInputState, "queued">,
    endCause: SessionPendingInputEndCause,
  ) => void;
  release: () => void;
  relinquish: () => void;
  dedupeRetryAvailable?: true;
  preserveQueuedForRestart?: true;
  sources?: readonly SessionPendingInputOwner[];
};

export type SessionPendingInputTransactionOwner = Omit<
  SessionPendingInputOwner,
  "finish" | "release" | "relinquish" | "sources" | "promotedOwner"
> & {
  sources?: readonly SessionPendingInputTransactionOwner[];
  promotedOwner?: SessionPendingInputTransactionOwner;
};
