import type { SessionEntryRenderedPage } from "../../../packages/memory-host-sdk/src/host/session-entry-render.js";
import type {
  BuildSessionEntryOptions,
  SessionEntrySummary,
} from "../../../packages/memory-host-sdk/src/host/session-files.js";
import type { SessionResetRecallCutoff } from "../../../packages/memory-host-sdk/src/host/session-reset-recall.js";
import type { BoardReadOperations } from "../../boards/sqlite-board-operations.js";
import type { DatabaseFileIdentity } from "../../infra/sqlite-worker-identity.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import type { OpenClawRegisteredAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import type { VoiceSessionLookup } from "../../talk/client-voice-session-store.js";
import type { ArchivedSessionEvictionQuery } from "./disk-budget.types.js";
import type {
  SessionTranscriptRawDeltaLimits,
  VisibleMessageDeltaReadOptions,
} from "./session-accessor.sqlite-contract.js";
import type {
  ResolvedTranscriptReadScope,
  ResolvedTranscriptScope,
} from "./session-accessor.sqlite-scope-helpers.js";
import type {
  SessionTranscriptReadScope,
  SessionTranscriptRuntimeTarget,
} from "./session-accessor.types.js";
import type {
  SessionEntryCurrentFacts,
  SessionEntryCurrentSource,
} from "./session-entry-current.types.js";
import type { CapturedSessionEntryReadSource } from "./session-entry-read-source.types.js";
import type { SessionEntryReadWorkerInput } from "./session-entry-read.types.js";
import type {
  SessionModelContextForkRead,
  SessionModelContextLimits,
  SessionTranscriptEventMatch,
  SessionTranscriptMatchCaller,
  SessionTranscriptMatchDiagnostics,
} from "./session-history-read.types.js";
import type { SessionForkPlanRequest } from "./session-parent-fork.types.js";
import type { SessionTranscriptAnchorSelection } from "./session-transcript-anchor-read.kernel.js";
import type { SessionTranscriptAnchorEntry } from "./session-transcript-anchor-read.types.js";
import type { SessionTranscriptReplaySelection } from "./session-transcript-replay.types.js";
import type { SessionTranscriptSearchParams } from "./session-transcript-search.types.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";

export type SessionEntryCurrentWorkerInput = Omit<SessionEntryReadWorkerInput, "kind"> & {
  kind: "session-entry-current";
  source?: SessionEntryCurrentSource;
};

export type SessionEntryCurrentWorkerResult = {
  kind: "session-entry-current";
  entry: SessionEntryCurrentFacts | undefined;
  source?: CapturedSessionEntryReadSource & { databaseIdentity: string };
};

type BoardReadWorkerInput<Kind extends string, Operation extends keyof BoardReadOperations> = {
  kind: Kind;
  database: { agentId: string; path: string };
  env: NodeJS.ProcessEnv;
  expectedIdentity: DatabaseFileIdentity;
} & BoardReadOperations[Operation]["input"];
export type BoardSnapshotWorkerInput = BoardReadWorkerInput<
  "board-snapshot",
  "boards.readSnapshot"
>;
export type BoardWidgetDocumentWorkerInput = BoardReadWorkerInput<
  "board-widget-document",
  "boards.readWidgetDocument"
>;

export type SessionHistoricalEvictionCandidatesWorkerInput = {
  kind: "historical-eviction-candidates";
  database: { agentId: string; path: string };
  env: NodeJS.ProcessEnv;
  admissionIdentities: readonly string[];
  preserveRecentMs?: number | null;
};

export type SessionArchivedEvictionCandidatesWorkerInput = Omit<
  SessionHistoricalEvictionCandidatesWorkerInput,
  "admissionIdentities" | "preserveRecentMs"
> & { archived: ArchivedSessionEvictionQuery };

export type SessionTranscriptEventMatchRequest = {
  target: ResolvedTranscriptReadScope;
  match: SessionTranscriptEventMatch;
  caller?: SessionTranscriptMatchCaller;
  diagnostics?: SessionTranscriptMatchDiagnostics;
};

export type SessionTranscriptMatchWorkerInput = {
  kind: "transcript-match";
  database: { agentId: string; path: string };
  request: SessionTranscriptEventMatchRequest;
};

export type SessionTranscriptSearchWorkerInput = {
  kind: "transcript-search";
  database: { agentId: string; path: string };
  params: SessionTranscriptSearchParams;
};

export type SessionProjectionStatusWorkerInput = {
  kind: "projection-status";
  database: { agentId: string; path: string };
  env: NodeJS.ProcessEnv;
  sessionId: string;
};

export type SessionProjectionScanWorkerInput = {
  kind: "projection-scan";
  database: { agentId: string; path: string };
  env: NodeJS.ProcessEnv;
  after: string;
};

export type SessionTranscriptAnchorsWorkerInput = {
  kind: "transcript-anchors";
  database: { agentId: string; path: string };
  resolved: ResolvedTranscriptScope;
  selection: SessionTranscriptAnchorSelection;
  preparedEntry?: SessionTranscriptAnchorEntry;
  expectedIdentity: DatabaseFileIdentity;
};

export type SessionProgressCardWorkerInput = {
  kind: "session-progress-card";
  database: { agentId: string; path: string };
  sessionKey: string;
  env: NodeJS.ProcessEnv;
};

export type SessionModelContextWorkerInput = {
  kind: "model-context";
  target: SessionTranscriptRuntimeTarget;
  admission?: UserTurnTranscriptAdmissionReceipt;
  through?: TranscriptEntryAnchor;
  limits?: SessionModelContextLimits;
  forkRead?: SessionModelContextForkRead;
  expectedIdentity?: DatabaseFileIdentity;
};

export type SessionTranscriptWatermarkWorkerInput = {
  kind: "transcript-watermark";
  database: { agentId: string; path: string };
  scope: SessionTranscriptReadScope;
  expectedIdentity?: DatabaseFileIdentity;
};

export type SessionTranscriptMessagePresenceWorkerInput = Omit<
  SessionTranscriptWatermarkWorkerInput,
  "kind"
> & {
  kind: "transcript-message-presence";
};

export type SessionTranscriptInactiveIdentityProbe =
  | { kind: "entry"; entryId: string }
  | { kind: "transport"; sourceTurnId: string };

export type SessionTranscriptInactiveIdentityWorkerInput = Omit<
  SessionTranscriptWatermarkWorkerInput,
  "kind"
> & {
  kind: "transcript-inactive-identity";
  probe: SessionTranscriptInactiveIdentityProbe;
};

export type SessionTranscriptStatsWorkerInput = Omit<
  SessionTranscriptWatermarkWorkerInput,
  "kind"
> & {
  kind: "transcript-stats";
};

export type SessionTranscriptDeltaWorkerInput = Omit<
  SessionTranscriptWatermarkWorkerInput,
  "kind"
> & {
  resolved: ResolvedTranscriptReadScope;
  admission?: UserTurnTranscriptAdmissionReceipt;
} & (
    | { kind: "transcript-raw-delta"; limits: SessionTranscriptRawDeltaLimits }
    | { kind: "transcript-visible-delta"; limits: VisibleMessageDeltaReadOptions }
    | { kind: "transcript-replay-groups"; selection: SessionTranscriptReplaySelection }
  );

export type SessionForkPlanWorkerInput = {
  kind: "session-fork-plan";
  database: { agentId: string; path: string };
  env?: NodeJS.ProcessEnv;
  plan: SessionForkPlanRequest;
};

export type SessionTranscriptLatestAssistantWorkerInput = Omit<
  SessionTranscriptWatermarkWorkerInput,
  "kind"
> & {
  kind: "transcript-latest-assistant";
  resolved: ResolvedTranscriptReadScope;
  admission?: UserTurnTranscriptAdmissionReceipt;
};

export type SessionMemoryCaptureWorkerInput = Omit<
  SessionTranscriptWatermarkWorkerInput,
  "kind"
> & {
  kind: "session-memory-capture";
  resolved: ResolvedTranscriptReadScope;
  messageCount: number;
  admission?: UserTurnTranscriptAdmissionReceipt;
};

export type VoiceSessionsWorkerInput = {
  kind: "voice-sessions";
  database: { agentId: string; path: string };
  request: VoiceSessionLookup;
  env: NodeJS.ProcessEnv;
};

export type SessionSqliteTargetWorkerInput = {
  kind: "sqlite-target";
  storePath: string;
  agentId?: string;
  defaultAgentId?: string;
  env: NodeJS.ProcessEnv;
  registeredDatabases: readonly Pick<OpenClawRegisteredAgentDatabase, "agentId" | "path">[];
};

export type SessionResetRecallWorkerInput = {
  kind: "session-reset-recall";
  scope: {
    agentId: string;
    sessionId: string;
    sessionKey?: string;
    storePath: string;
  };
  admission?: UserTurnTranscriptAdmissionReceipt;
};

export type SessionEntriesWorkerInput = {
  kind: "session-entries";
  entries: {
    absPath: string;
    options: Omit<BuildSessionEntryOptions, "onTranscriptMessage"> & {
      agentId: string;
      sessionId: string;
      storePath: string;
    };
    admission?: UserTurnTranscriptAdmissionReceipt;
    pages: boolean;
    messages: boolean;
    prefixLineCount?: number;
  }[];
};

export type SessionEntriesWorkerUpdate =
  | { page: SessionEntryRenderedPage }
  | {
      reset: true;
      resetMessages?: true;
    }
  | {
      value:
        | { summary: SessionEntrySummary | null; resetRecallCutoff: SessionResetRecallCutoff }
        | { cold: true };
    };
