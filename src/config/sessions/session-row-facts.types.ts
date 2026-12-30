import type { SessionRowAssistantMessageFact } from "../../gateway/session-row-transcript-preview.js";
import type { SessionTranscriptTerminalModel } from "../../sessions/transcript-terminal-model.js";
import type { ContinuationRouteBlockKey } from "../../state/continuation-route-block.js";
import type { SessionAccessScope, SessionEntrySummary } from "./session-accessor.types.js";
import type { CanonicalSessionReaderContinuation } from "./session-canonical-key.js";
import type { SessionTranscriptWatermark } from "./session-history-read.types.js";

export type SessionRowDatabaseFacts = SessionEntrySummary & {
  hasBoard: boolean;
  activitySummaryWatermark?: SessionTranscriptWatermark;
  transcriptHasMessages?: boolean;
  transcriptPreview?: string | null;
  transcriptAssistantMessage: SessionRowAssistantMessageFact;
  transcriptTerminalModel?: SessionTranscriptTerminalModel | null;
  fallbackTitle?: string | null;
};

export type SessionRowFactsWorkerInput = {
  kind: "session-row-facts";
  database: { agentId: string; path: string };
  env: NodeJS.ProcessEnv;
  sessionKeys: readonly string[];
  continuation?: CanonicalSessionReaderContinuation;
  transcript?: true;
};

export type SessionRowFactsWorkerResult = {
  kind: "session-row-facts";
  rows: SessionRowDatabaseFacts[];
};

export type SessionRowPresenceWorkerInput = {
  kind: "session-row-presence";
  database: { agentId: string; path: string };
  scope: SessionAccessScope & { databaseAgentId: string };
};

/** Exact-key probe that keeps an unreadable row distinct from an absent one. */
export type ContinuationRouteBlockWorkerInput = {
  kind: "continuation-route-block";
  database: { agentId: string; path: string };
  scope: ContinuationRouteBlockKey & { env?: NodeJS.ProcessEnv };
};

export type SessionRowAvailabilityWorkerInput = {
  kind: "session-row-availability";
  database: { agentId: string; path: string };
  scope: SessionAccessScope;
};
