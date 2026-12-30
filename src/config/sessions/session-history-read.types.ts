import type { AgentMessage } from "@openclaw/agent-core";
import type { SessionForkTurn } from "../../agents/session-fork-requester.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import type { ConversationRecord } from "./conversation-registry.types.js";
import type {
  SessionTranscriptBoundedActiveContext,
  SessionTranscriptContextVersion,
  TranscriptEvent,
} from "./session-accessor.sqlite-contract.js";
import type {
  SessionTranscriptRuntimeTarget,
  SessionBranchSummary,
} from "./session-accessor.types.js";
import type { SessionTranscriptAnchorFacts } from "./session-transcript-anchor-read.types.js";
import type { SessionTranscriptWatermark } from "./session-transcript-context-version.types.js";
import type { InternalSessionEntry } from "./types.js";

export type { SessionTranscriptWatermark } from "./session-transcript-context-version.types.js";

export type SessionTitleFields = {
  firstUserMessage: string | null;
  lastMessagePreview: string | null;
};

export type SessionPreviewItem = {
  role: "user" | "assistant" | "tool" | "system" | "other";
  text: string;
};

export type SessionBranchSummarySnapshot = SessionTranscriptWatermark & {
  branches: SessionBranchSummary[];
  appendSafe?: boolean;
  source?: { sessionId: string; databaseIdentity: string };
  scan?: readonly Uint8Array[];
  /** Rows in `scan` whose headline the list still needs. */
  headlineRows?: readonly number[];
  /** The active headline is known up to `after`; later rows up to `through` still need a search. */
  headlineSearch?: { after: number; through?: number };
};

export type SessionBranchSummaryReadResult =
  | ({ status: "ok" } & SessionBranchSummarySnapshot)
  | { status: "missing-session" | "failed" };

export type SessionBranchSummaryWorkerResult =
  | SessionBranchSummaryReadResult
  | ({ status: "partial" } & SessionBranchSummarySnapshot);

export type SessionModelContextLimits = {
  maxBytes: number;
  maxEvents: number;
  toolResultOverflow?: "omit";
};

export type SessionTranscriptContextSelection =
  | { maxBytes: number; maxEvents: number }
  | { compaction: true; forkFrom?: "current" | "last-completed" };

export type SessionTranscriptModelContext = {
  events: TranscriptEvent[];
  version?: SessionTranscriptContextVersion;
  forkFacts?: SessionModelContextForkFacts;
};

export type SessionForkHistoryBudget = {
  contextWindowTokens: number;
  maxTokens: number;
  maxEvents: number;
  recentHistory?: true;
};

export type SessionModelContextForkRead =
  | "latest-message"
  | "turn"
  | "token-pressure"
  | "history"
  | SessionForkHistoryBudget;

export type SessionModelContextForkFacts = {
  latestMessageId?: string;
  turn?: SessionForkTurn;
  tokenPressure?: SessionModelContextTokenPressure;
  historyFits?: boolean;
};

export type SessionModelContextTokenPressure = {
  tokens: number;
  nonToolMessages: number;
};

export type SessionTranscriptReadSnapshot = {
  events: TranscriptEvent[];
  eventJson?: string[];
  eventSeqs?: number[];
  version: SessionTranscriptContextVersion;
};

export type SessionTranscriptContextSnapshot = {
  messages: AgentMessage[];
  header: unknown;
  version?: SessionTranscriptContextVersion;
  seed?: {
    omittedCount: number;
    omittedNonSummary: boolean;
    retainedInputTokens: number;
    admittedUser?: AgentMessage;
    summary?: AgentMessage;
  };
};

export type SessionContextSeedRequest = {
  maxBytes: number;
  tokenBudget: number;
  admittedKey?: string;
  beforeAdmittedUser: boolean;
};

export type SessionCompactionPreparation = {
  sessionTarget: SessionTranscriptRuntimeTarget;
  entry: InternalSessionEntry | undefined;
  runtimeEntry: InternalSessionEntry | undefined;
  primaryConversation: ConversationRecord | undefined;
};

export type PreparedSessionTranscriptHydration =
  | {
      kind: "full";
      snapshot: SessionTranscriptReadSnapshot;
    }
  | {
      kind: "bounded";
      snapshot: SessionTranscriptBoundedActiveContext;
      transcript?: SessionTranscriptAnchorFacts;
      residentRows?: readonly Readonly<{ rawSeq: number; serializedBytes: number }>[];
      compaction?: SessionCompactionPreparation;
    };

export type SessionPendingInputReceipt =
  | { runId: string; state: "pending"; cancelled?: true }
  | { runId: string; state: "consumed"; consumedByEventId: string };

export type SessionTranscriptEventMatch =
  | { kind: "latest" }
  | { kind: "custom-entry"; customType: string }
  | { kind: "canvas-widget"; docId: string }
  | { kind: "acp-request"; requestId?: string }
  | { kind: "memory-import" }
  | { kind: "visible-final"; runId: string }
  | {
      kind: "idempotency";
      key: string;
      assistant?: boolean;
      runId?: string;
      deliveryMirror?: boolean;
    }
  | { kind: "active-assistant"; runId: string };

export type SessionTranscriptMatchCaller =
  | "background-result"
  | "internal-source-reply"
  | "committed-source-reply"
  | "subagent-final-answer"
  | "canvas-widget"
  | "public-session-widget";

export type SessionTranscriptMatchDiagnostics = {
  caller?: SessionTranscriptMatchCaller;
  selector: SessionTranscriptEventMatch["kind"];
  outcome: "incomplete" | "hit" | "miss";
  rowsVisited: number;
  projectedRows: number;
  identityRows: number;
  coldRows: number;
};

export type SessionContextMessagesWorkerInput = {
  kind: "context-messages";
  target: SessionTranscriptRuntimeTarget;
  admission?: UserTurnTranscriptAdmissionReceipt;
  expectedIdentity?: import("../../infra/sqlite-worker-identity.js").DatabaseFileIdentity;
  seed?: SessionContextSeedRequest;
};
