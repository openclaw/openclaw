import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";
import type { SessionTranscriptContextStats } from "./session-transcript-projection-facts.types.js";

export type SessionTranscriptAccountingSeed = {
  sessionId: string;
  version: SessionTranscriptContextVersion;
  stats: SessionTranscriptContextStats;
};

export const SQLITE_USAGE_TAIL_MAX_EVENTS = 512;

export type SessionTranscriptAccountingOptions = {
  includeByteSize: boolean;
  includeContextBoundary?: boolean;
  includeTurnTaint?: boolean;
  includeUsage: boolean;
};

export type SessionTranscriptUsageSnapshot = {
  promptTokens?: number;
  outputTokens?: number;
  trailingMessages: AgentMessage[];
};

export type SessionTranscriptAccountingSnapshot = {
  byteSize?: number;
  contextBoundary?: string;
  unavailable?: boolean;
  eventCount?: number;
  turnTainted?: boolean;
  usage?: SessionTranscriptUsageSnapshot;
};
