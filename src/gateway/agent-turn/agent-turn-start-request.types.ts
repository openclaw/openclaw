import type { ReplyExpectation } from "../../agents/reply-completion.js";
import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { SessionControllerInput } from "../../sessions/session-controller.contracts.js";
import type { AgentRequestPreflight } from "./agent-request-preflight.js";
import type { AgentTurnIo, AgentTurnPrincipal } from "./types.js";

export type AgentTurnStartRequest = {
  admissionSignal?: AbortSignal;
  controllerInput?: SessionControllerInput;
  replyExpectation?: ReplyExpectation;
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
