import type { PreparedSessionHistoryReadTarget } from "../../gateway/session-history-read.types.js";
import type { SessionActivitySummary } from "./activity-summary.js";
import type { TranscriptRewriteHop } from "./session-transcript-rewrite-continuity.js";

export type SessionActivitySummaryBatchInput = {
  history?: Pick<PreparedSessionHistoryReadTarget, "stateDatabase" | "sourceDiscovery">;
  scope: {
    agentId?: string;
    sessionId: string;
    sessionKey?: string;
    storePath?: string;
    env?: NodeJS.ProcessEnv;
  };
  previous?: SessionActivitySummary;
  rewriteHops?: readonly TranscriptRewriteHop[];
};

export type SessionActivitySummaryBatchResult =
  | {
      previous: SessionActivitySummary | undefined;
      snapshot: {
        totalMessages: number;
        activeLeafEntryId?: string | null;
        snapshot: { generation?: string };
      };
      watermark: { generation: string | null; maxSeq: number | null };
      covered: number;
      page: {
        events: { event: unknown }[];
        scannedMessages: number;
      };
      notes: string[];
      omitted: boolean;
      verifiedRawSeq: number;
    }
  | undefined;
