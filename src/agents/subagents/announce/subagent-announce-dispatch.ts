import type { ContinuationTrigger } from "../../../auto-reply/get-reply-options.types.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { PreparedSessionRun } from "../../../gateway/in-process-session-run.js";
import type { AgentRunRequest } from "../../../gateway/server-methods/agent-request-types.js";
import type { GatewayContextResolver } from "../../../gateway/server-methods/types.js";
import type { SessionDeliveryRequesterBinding } from "../../../infra/session-delivery-queue.records.js";
import type { SessionControllerInput } from "../../../sessions/session-controller.contracts.js";
import type { UserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.types.js";
import type { SubagentCompletion } from "../../../shared/subagent-completion.js";
import type { DeliveryContext } from "../../../utils/delivery-context.types.js";
import type { AgentInternalEvent } from "../../internal-events.js";
import type { GatewayToolCallerReceiptAdmission } from "../../tools/gateway-caller-receipt.types.js";

type SubagentDeliveryPath = "steered" | "direct" | "queued" | "none";
type SubagentAnnounceDeliveryFailureReason =
  | "completion_handoff_pending"
  | "completion_handoff_unavailable"
  | "delivery_suppressed"
  | "gateway_restarting"
  | "requester_abandoned"
  | "requester_incarnation_mismatch"
  | "requester_turn_pending"
  | "source_owner_changed";

export type CompletedRequesterReview = PreparedSessionRun & { spawnedChildren: boolean };

export type SubagentAnnounceDeliveryResult = {
  delivered: boolean;
  path: SubagentDeliveryPath;
  deliveredAt?: number;
  enqueuedAt?: number;
  requesterVisibleFinalDelivered?: true;
  requesterReview?: CompletedRequesterReview;
  finalAssistantVisibleText?: string;
  reason?: SubagentAnnounceDeliveryFailureReason;
  error?: string;
  phases?: SubagentAnnounceDispatchPhaseResult[];
};

type SubagentAnnounceDispatchPhase = "steer-primary" | "direct-primary" | "steer-fallback";

type SubagentAnnounceDispatchPhaseResult = {
  phase: SubagentAnnounceDispatchPhase;
  delivered: boolean;
  path: SubagentDeliveryPath;
  deliveredAt?: number;
  enqueuedAt?: number;
  reason?: SubagentAnnounceDeliveryFailureReason;
  error?: string;
};

export type PreparedAnnounceRequester = {
  binding: SessionDeliveryRequesterBinding;
  entry: SessionEntry;
};

export type SubagentAnnounceDirectParams = {
  preparedRequester?: PreparedAnnounceRequester;
  requesterSessionKey: string;
  requesterAgentId?: string;
  expectedRequesterTarget?: {
    sessionId: string;
    lifecycleRevision?: string;
    chainId: string;
  };
  requesterCwd?: string;
  targetRequesterSessionKey: string;
  triggerMessage: string;
  internalEvents?: AgentInternalEvent[];
  subagentCompletions?: readonly SubagentCompletion[];
  inputAttachments?: AgentRunRequest["attachments"];
  expectsCompletionMessage: boolean;
  completionTarget?: "parent";
  requireVisibleReply?: boolean;
  requireDirectDelivery?: boolean;
  bestEffortDeliver?: boolean;
  directIdempotencyKey: string;
  completionDirectOrigin?: DeliveryContext;
  directOrigin?: DeliveryContext;
  requesterSessionOrigin?: DeliveryContext;
  sourceSessionKey?: string;
  sourceAgentId?: string;
  oneShotSourceRevision?: string;
  sourceTool?: string;
  settleWakeSourceSessionKeys?: readonly string[];
  isSourceSessionEffectsAllowed?: () => boolean;
  sourceReceiptAdmission?: GatewayToolCallerReceiptAdmission;
  isSourceSessionAdmissionAllowed?: () => boolean;
  isCompletionOwnedByRequesterYield?: () => boolean;
  requesterIsSubagent: boolean;
  continuationTriggerOverride?: ContinuationTrigger;
  traceparent?: string;
  createUserTurnTranscriptRecorder?: (sessionId: string) => UserTurnTranscriptRecorder;
  onDeliveryResult?: (delivery: SubagentAnnounceDeliveryResult) => void | Promise<void>;
  onDeliveryError?: (error: unknown) => void;
  signal?: AbortSignal;
  onAccepted?: (payload: unknown) => void;
  onExecutionStarted?: () => void;
  onBeforeDispatch?: () => void | Promise<void>;
  resolveGatewayContext?: GatewayContextResolver;
  controllerInput?: SessionControllerInput;
};
