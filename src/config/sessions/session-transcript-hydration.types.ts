import type { CodeModeStoreWrites } from "../../agents/code-mode-session-store-replay.js";
import type { DatabaseFileIdentity } from "../../infra/sqlite-worker-identity.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import type {
  SessionTranscriptContextVersion,
  SessionTranscriptReadScope,
  SessionTranscriptWriteScope,
  TranscriptEvent,
} from "./session-accessor.sqlite-contract.js";
import type { SessionTranscriptMessageEvent } from "./session-accessor.sqlite-projection-read.js";
import type { ResolvedTranscriptReadScope } from "./session-accessor.sqlite-scope.js";
import type { SessionTranscriptRuntimeTarget } from "./session-accessor.types.js";
import type { SessionEntryCohortRequest } from "./session-entry-read.types.js";
import type {
  PreparedSessionTranscriptHydration,
  SessionTranscriptContextSelection,
  SessionTranscriptReadSnapshot,
} from "./session-history-read.types.js";
import type { SessionTranscriptAnchorEntry } from "./session-transcript-anchor-read.types.js";
import type { SessionTranscriptHydrationCaller } from "./session-transcript-hydration-caller.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";

export type { PreparedSessionTranscriptHydration } from "./session-history-read.types.js";

export type SessionTranscriptMaintenanceCheckpoint = {
  generation: string;
  rawSeq: number;
  leafEntryId: string | null;
};

export type SessionTranscriptMaintenanceRead =
  | {
      operation: "code-mode-store";
      leafEntryId: string | null;
      checkpoint?: SessionTranscriptMaintenanceCheckpoint;
    }
  | { operation: "previous"; beforeSeq: number }
  | { operation: "identity"; eventId: string }
  | { operation: "version" }
  | {
      operation: "rewrite";
      version: SessionTranscriptContextVersion;
      labelTargets: readonly string[];
      fromSeq: number;
    }
  | {
      operation: "rewrite";
      version: SessionTranscriptContextVersion;
      entryId: string;
      pendingLeafId?: string;
      branchWindow?: readonly number[];
      retainedIds: readonly string[];
      firstKeptIds?: readonly string[];
    }
  | { operation: "custom-branch"; leafEntryId: string | null; customType: string }
  | {
      operation: "nested-activity";
      scopeId: string;
      firstEntryId: string;
      lastEntryId: string;
    }
  | {
      operation: "suffix";
      startSeq: number;
      maxBytes: number;
      maxEvents: number;
      retainedCustomDataIds: readonly string[];
    };

export type SessionTranscriptMaintenanceFacts = {
  kind: "transcript-maintenance";
  previous?: TranscriptEvent;
  seq?: number;
  version?: SessionTranscriptContextVersion;
  rewrittenAt?: number;
  appendParentId?: string | null;
  lifecycleRevision?: SessionTranscriptWriteScope["expectedLifecycleRevision"];
  events?: TranscriptEvent[];
  labels?: { targetId: string; label?: string; timestamp: string }[];
  rewrite?: {
    keptTargets: [string, string][];
    order: string[];
    parentId: string | null;
    nextEntryId?: string;
    branchSeqs?: readonly number[];
  };
  store?: { writes: CodeModeStoreWrites; incremental: boolean };
};

export type SessionTranscriptHydrationWorkerResult =
  | {
      kind: "full";
      version: SessionTranscriptReadSnapshot["version"];
      eventCount: number;
    }
  | Extract<PreparedSessionTranscriptHydration, { kind: "bounded" }>
  | SessionTranscriptStreamedBoundedResult;

export type SessionTranscriptStreamedBoundedResult = Omit<
  Extract<PreparedSessionTranscriptHydration, { kind: "bounded" }>,
  "kind" | "snapshot"
> & {
  kind: "streamed-bounded";
  snapshot: Omit<
    Extract<PreparedSessionTranscriptHydration, { kind: "bounded" }>["snapshot"],
    "events"
  >;
  sequences: number[];
  eventCount: number;
};

export type SessionTranscriptHydrationChunk = {
  kind: "transcript-hydration-chunk";
  encoding: string;
  frames: Array<{ data: Uint8Array; endOfEvent: boolean; seq?: number }>;
};

export type SessionTranscriptHydrationObserver = (eventJson: string, seq: number) => void;

export type SessionTranscriptCurrentTurnEntryRead = {
  kind: "current-turn-entry";
  version: SessionTranscriptContextVersion;
  anchor?: TranscriptEntryAnchor;
  event?: TranscriptEvent;
};

export type SessionTranscriptCurrentTurnEntryRequest = {
  entryId: string;
  version: SessionTranscriptContextVersion;
  includeEntry: boolean;
  allowLaterAppends?: boolean;
};

export type SessionTranscriptHydrationWorkerInput = {
  kind: "transcript-hydration";
  caller?: SessionTranscriptHydrationCaller;
  database: { agentId: string; path: string };
  target: SessionTranscriptReadScope;
  resolvedScope: ResolvedTranscriptReadScope;
  expectedIdentity?: DatabaseFileIdentity;
  afterSeq?: number;
  messageIdempotencyKey?: string;
  includeEventJson?: boolean;
  compaction?: true;
  limits?: SessionTranscriptContextSelection;
  transcript?: SessionEntryCohortRequest["transcript"];
  preparedEntry?: SessionTranscriptAnchorEntry;
  admission?: UserTurnTranscriptAdmissionReceipt;
  held?: HeldTranscriptEntries;
};

export type HeldTranscriptEntries = {
  version: SessionTranscriptContextVersion;
  ranges: Array<[first: number, last: number]>;
};

type SessionTranscriptRuntimeHydrationInput = Omit<
  SessionTranscriptHydrationWorkerInput,
  "kind" | "caller" | "limits" | "target" | "expectedIdentity" | "held"
> & { target: SessionTranscriptRuntimeTarget & { env?: NodeJS.ProcessEnv } };

export type SessionTranscriptCurrentTurnEntryWorkerInput = SessionTranscriptRuntimeHydrationInput &
  SessionTranscriptCurrentTurnEntryRequest & { kind: "current-turn-entry" };

export type SessionTranscriptRecentActiveEventsWorkerInput =
  SessionTranscriptRuntimeHydrationInput & {
    kind: "recent-active-events";
    maxEvents: number;
  };

export type SessionTranscriptLatestActiveMessageWorkerInput =
  SessionTranscriptRuntimeHydrationInput & {
    kind: "latest-active-message";
  };

export type SessionTranscriptMaintenanceWorkerInput = SessionTranscriptRuntimeHydrationInput & {
  kind: "transcript-maintenance";
  request: SessionTranscriptMaintenanceRead;
};

export type SessionTranscriptHydrationWorkerRequest =
  | SessionTranscriptHydrationWorkerInput
  | SessionTranscriptMaintenanceWorkerInput
  | SessionTranscriptCurrentTurnEntryWorkerInput
  | SessionTranscriptRecentActiveEventsWorkerInput
  | SessionTranscriptLatestActiveMessageWorkerInput;

export type SessionTranscriptHydrationWorkerValues = {
  "transcript-hydration": SessionTranscriptHydrationWorkerResult;
  "transcript-maintenance": SessionTranscriptMaintenanceFacts;
  "current-turn-entry": SessionTranscriptCurrentTurnEntryRead;
  "recent-active-events": { kind: "recent-active-events"; events: TranscriptEvent[] };
  "latest-active-message": {
    kind: "latest-active-message";
    message: SessionTranscriptMessageEvent | undefined;
  };
};

export type SessionTranscriptHydrationReaders = {
  readTranscript: (
    input: Omit<SessionTranscriptHydrationWorkerInput, "kind" | "database">,
    signal?: AbortSignal,
    observeEventJson?: SessionTranscriptHydrationObserver,
  ) => Promise<PreparedSessionTranscriptHydration>;
  readCurrentTurnEntry: (
    input: Omit<SessionTranscriptCurrentTurnEntryWorkerInput, "kind" | "database">,
    signal?: AbortSignal,
  ) => Promise<SessionTranscriptCurrentTurnEntryRead>;
  readMaintenance: (
    input: Omit<SessionTranscriptMaintenanceWorkerInput, "kind" | "database">,
    signal?: AbortSignal,
  ) => Promise<SessionTranscriptMaintenanceFacts>;
  readRecentActiveEvents: (
    input: Omit<SessionTranscriptRecentActiveEventsWorkerInput, "kind" | "database">,
    signal?: AbortSignal,
  ) => Promise<TranscriptEvent[]>;
  readLatestActiveMessage: (
    input: Omit<SessionTranscriptLatestActiveMessageWorkerInput, "kind" | "database">,
    signal?: AbortSignal,
  ) => Promise<SessionTranscriptMessageEvent | undefined>;
};
