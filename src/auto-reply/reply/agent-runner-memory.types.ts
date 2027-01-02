import type { ServedAccount, ServedRoute } from "../../agents/prompt-cache-keep-warm-candidates.js";
import type { InternalSessionEntry as SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ReplyOperation } from "../../sessions/session-controller.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import type { VerboseLevel } from "../thinking.js";
import type { GetReplyOptions } from "../types.js";
import type { FollowupRun } from "./queue/types.js";

export type MemoryFlushOutcome = "skipped" | "completed" | "failed" | "exhausted";

export type MemoryFlushResult = {
  sessionEntry?: SessionEntry;
  outcome: MemoryFlushOutcome;
};

type MemoryCheckpointParams =
  | {
      recoveryContextTokenBudget: number;
      checkpointTurnId: string;
      checkpointedCycle?: number;
      acceptEarlierFlush?: boolean;
    }
  | {
      recoveryContextTokenBudget?: undefined;
      checkpointTurnId?: undefined;
      checkpointedCycle?: undefined;
      acceptEarlierFlush?: undefined;
    };

export type MemoryFlushRunParams = MemoryCheckpointParams & {
  backgroundMaintenance?: true;
  compactionPending?: true;
  preflightAdmission?: UserTurnTranscriptAdmissionReceipt;
  onlyAccount?: ServedAccount;
  servedSpeed?: ServedRoute;
  reuseChatPrompt?: boolean;
  cfg: OpenClawConfig;
  followupRun: FollowupRun;
  promptForEstimate?: string;
  opts?: Pick<GetReplyOptions, "promptCacheKey" | "runId">;
  defaultModel: string;
  resolvedVerboseLevel: VerboseLevel;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  runtimePolicySessionKey?: string;
  storePath?: string;
  replyOperation?: ReplyOperation;
  watchdog?: ReplyOperation["watchdog"];
  abortSignal?: AbortSignal;
  attemptSignal?: AbortSignal;
  beforeFlush?: () => Promise<void>;
};
