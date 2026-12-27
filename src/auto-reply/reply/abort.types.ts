import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { SessionControllerInput } from "../../sessions/session-controller.contracts.js";
import type { GetReplyOptions } from "../get-reply-options.types.js";
import type { FinalizedRuntimeMsgContext } from "../templating.js";

export type FastAbortRequestParams = {
  ctx: FinalizedRuntimeMsgContext;
  cfg: OpenClawConfig;
  isCommandTargetCurrent?: GetReplyOptions["isCommandTargetCurrent"];
  onAbortRequest?: () => void;
  ownInput?: SessionControllerInput;
};

export type AbortReplyOutcome = {
  aborted: boolean;
  rejectionReason?: "finalizing";
  localModelMayStillBeFinishing?: true;
  queuedCancelled?: number;
  stoppedSubagents?: number;
  failedSubagents?: number;
};

export type FastAbortResult = AbortReplyOutcome & { handled: boolean };

export type FastAbortResolver = (params: FastAbortRequestParams) => Promise<FastAbortResult>;

export type FormatAbortReplyText = (outcome: AbortReplyOutcome) => string;
