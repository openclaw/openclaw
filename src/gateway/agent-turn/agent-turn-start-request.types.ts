import type { CommandReplyExpectation } from "../../agents/reply-completion.js";
import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { SessionControllerInput } from "../../sessions/session-controller.contracts.js";
import type { SubagentCompletion } from "../../shared/subagent-completion.js";
import type { AgentRequestPreflight } from "./agent-request-preflight.js";
import type { RequesterSettleWakeReplay } from "./internal-facade.types.js";
import type { AgentTurnIo, AgentTurnPrincipal } from "./types.js";

export type AgentTurnStartRequest = {
  admissionSignal?: AbortSignal;
  controllerInput?: SessionControllerInput;
  privateCompletion?: true;
  replyExpectation?: CommandReplyExpectation;
  settleWakeReplay?: RequesterSettleWakeReplay;
  subagentCompletions?: readonly SubagentCompletion[];
  assertAdmissionCurrent?: () => void;
  assertCancellationCurrent?: () => void;
  executionSource?: SessionSourceAssertion;
  assertInputCommitAllowed?: () => void;
  hasCurrentClientAuthority?: () => boolean;
  preflight: AgentRequestPreflight;
  principal: AgentTurnPrincipal | null;
  io: AgentTurnIo;
  onRunObserved?: (runId: string) => void;
};
