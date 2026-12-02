import type {
  AsyncSessionSourceCheck,
  SessionSourceCheck,
} from "../../config/sessions/session-source-authority.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { SessionControllerInput } from "../../sessions/session-controller.contracts.js";
import type { FinalizedRuntimeMsgContext } from "../templating.js";

export type FastAbortRequestParams = {
  ctx: FinalizedRuntimeMsgContext;
  cfg: OpenClawConfig;
  isCommandTargetCurrent?: SessionSourceCheck | AsyncSessionSourceCheck;
  onAbortRequest?: () => void;
  /** Process-local: this Stop message's own reply-source input, never counted as stopped work. */
  ownInput?: SessionControllerInput;
};

/** What one Stop changed; the Stop reply names only these facts. */
export type AbortReplyOutcome = {
  /** Active work (a turn, reply or command, a child's included) was cancelled. */
  aborted: boolean;
  rejectionReason?: "finalizing";
  localModelMayStillBeFinishing?: true;
  /** Queued input withdrawn before it started. */
  queuedCancelled?: number;
  stoppedSubagents?: number;
  failedSubagents?: number;
};

export type FastAbortResult = AbortReplyOutcome & { handled: boolean };

export type FastAbortResolver = (params: FastAbortRequestParams) => Promise<FastAbortResult>;

export type FormatAbortReplyText = (outcome: AbortReplyOutcome) => string;
