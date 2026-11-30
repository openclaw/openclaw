import type {
  AsyncSessionSourceCheck,
  SessionSourceCheck,
} from "../../config/sessions/session-source-authority.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { FinalizedRuntimeMsgContext } from "../templating.js";

export type FastAbortRequestParams = {
  ctx: FinalizedRuntimeMsgContext;
  cfg: OpenClawConfig;
  isCommandTargetCurrent?: SessionSourceCheck | AsyncSessionSourceCheck;
  onAbortRequest?: () => void;
};

/** What one Stop changed; the Stop reply names only these facts. */
export type AbortReplyOutcome = {
  /** Active work (a turn, reply or command) was cancelled. */
  aborted: boolean;
  rejectionReason?: "finalizing";
  localModelMayStillBeFinishing?: boolean;
  /** Queued input withdrawn before it started. */
  queuedCancelled?: number;
  stoppedSubagents?: number;
  failedSubagents?: number;
};

export type FastAbortResult = AbortReplyOutcome & {
  handled: boolean;
  localModelMayStillBeFinishing?: true;
};

export type FastAbortResolver = (params: FastAbortRequestParams) => Promise<FastAbortResult>;

export type FormatAbortReplyText = (outcome: AbortReplyOutcome) => string;
