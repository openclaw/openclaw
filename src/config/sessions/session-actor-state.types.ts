import type { WorkspaceFilesystemEvidence } from "../../agents/workspace-state-guard.js";
import type { AgentDatabaseExecutionFileIdentity } from "../../state/openclaw-agent-execution-identity.types.js";
import type { SessionMember, SessionParticipantRecord } from "./session-membership-facts.types.js";
import type { SessionPendingInputCustodyRow } from "./session-pending-input.types.js";
import type { SessionStoreReadCustody } from "./session-store-read-candidates.js";
import type {
  SessionTranscriptContextVersion,
  SessionTranscriptWatermark,
} from "./session-transcript-context-version.types.js";
import type {
  SessionTranscriptContextStats,
  SessionTranscriptProjectionFacts,
} from "./session-transcript-projection-facts.types.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export type SessionActorTarget = Readonly<{
  database:
    | AgentDatabaseExecutionFileIdentity
    | { kind: "memory"; handle: string; incarnation: string };
  sessionKey: string;
}>;

export type SessionActorVersion = Readonly<{
  epoch: string;
  sequence: number;
  postgresWriter?: number;
}>;

export type SessionActorLifetime = {
  assertAdmission?(): void;
  assertCurrent(): void;
  assertReadable(): void;
};

export type SessionActorAuthorityFacts = Pick<SessionActorHotState, "target" | "entry">;

export type SessionActorAuthority = {
  readCustody?: readonly SessionStoreReadCustody[];
  workspaceEvidence?: readonly WorkspaceFilesystemEvidence[];
  assertCurrent(): void;
  authorize(
    stage: "transaction" | "commit",
    facts: SessionActorAuthorityFacts,
    publication?: unknown,
  ): void;
};

export type SessionActorHotState = {
  target: SessionActorTarget;
  version: SessionActorVersion;
  writeToken: string;
  dependencySessionIds: string[];
  entry: SessionEntry | undefined;
  hasBoard: boolean;
  participants: SessionParticipantRecord[];
  members: SessionMember[];
  /** In-memory sessions only; stored sessions report `hasUnconsumedInputs`. */
  pendingInputs?: SessionPendingInputCustodyRow[];
  /** Any input row without a consumed event, including cancelled and interrupted rows. */
  hasUnconsumedInputs?: boolean;
  completionKeys: string[];
  transcript: {
    projection?: SessionTranscriptProjectionFacts;
    contextStats?: SessionTranscriptContextStats;
    watermark: SessionTranscriptWatermark;
    version: SessionTranscriptContextVersion;
    anchorsState: "resident" | "unavailable";
    anchors: TranscriptEntryAnchor[];
    idempotency: Array<{ key: string; eventId: string; rawSeq: number }>;
    modelContext:
      | { kind: "resident"; entries: Array<{ rawSeq: number; eventId: string | null }> }
      | { kind: "unavailable"; reason: "cold" | "projection"; generation: string | null };
  };
};

export type SessionActorSettlement = "committed" | "rolled-back" | "unknown";
