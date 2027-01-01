import type { MediaAttachmentMarker } from "../../../packages/media-understanding-common/src/format.js";
import type {
  BlockReplyContext,
  PartialReplyPayload,
} from "../../auto-reply/get-reply-options.types.js";
import type { InboundEventKind } from "../../channels/inbound-event/kind.js";
import type { PrepareAssistantTranscriptMessage } from "../../config/sessions/transcript-assistant-delivery.js";
import type { ReplyToMode } from "../../config/types.base.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ImageContent } from "../../llm/types.js";
import type { MediaFact } from "../../media/media-facts.js";
import type { PromptImageOrderEntry } from "../../media/prompt-image-order.js";
import type { CommandLaneConfiguration } from "../../process/lanes.js";
import type { ReplyOperation } from "../../sessions/session-controller.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import type { AdmittedRunContext, PreparedAgentRunAdmission } from "../admitted-run-context.js";
import type { BootstrapContextRunKind } from "../bootstrap-mode.js";
import type { BlockReplyPayload } from "../embedded-agent-payloads.js";
import type { FastModeAutoProgressState } from "../fast-mode.js";
import type { ContextEngineLogicalTurnLease } from "../harness/context-engine-logical-turn.js";
import type { ContextEngineTurnAttemptFacts } from "../harness/context-engine-turn-outbox.js";
import type { ModelFallbackAttemptProvenance } from "../model-fallback.types.js";
import type { RequesterOrigin } from "../requester-origin.js";
import type { AgentMessage } from "../runtime/index.js";
import type { SessionManager } from "../sessions/index.js";
import type { QueuedAgentRunParams } from "./queued-run-params.types.js";

export type AgentRunClientContext = Pick<
  QueuedAgentRunParams,
  "clientCaps" | "bootstrapUserProfileId" | "sessionUserProfileId" | "gatewayUiCommandTarget"
> & {
  pinnedWidgetAuthoring?: boolean;
};

export type AgentRunMessageContext = Pick<
  QueuedAgentRunParams,
  | "agentAccountId"
  | "senderIsOwner"
  | "gitContributorProfileId"
  | "mcpRequesterProfileId"
  | "sourceReplyDeliveryMode"
  | "taskSuggestionDeliveryMode"
  | "typedInChatWindow"
> & {
  messageActionTurnCapability?: string;
  currentChannelId?: string;
  currentMessagingTarget?: string;
  currentThreadTs?: string;
  currentConversationOrigin?: import("../../gateway/mcp-grant-store.js").McpCurrentConversationOrigin;
  currentMessageId?: string | number;
  currentInboundAudio?: boolean;
  replyToMode?: ReplyToMode;
  requireExplicitMessageTarget?: boolean;
  messageToolFinalByDefault?: boolean;
  finalAnswerOnly?: boolean;
};

export type AgentRunChannelContext = Pick<
  QueuedAgentRunParams,
  "messageProvider" | "chatType" | "channelContext" | "approvalReviewerDeviceId" | "messageThreadId"
> & {
  requesterOrigin?: RequesterOrigin;
  toolPolicyCeilingOrigin?: RequesterOrigin;
  operatorProfileId?: string;
  conversationId?: string | null;
  messageChannel?: string;
  senderId?: string | null;
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
  groupId?: string | null;
  groupChannel?: string | null;
  groupSpace?: string | null;
  spawnedBy?: string | null;
};

type AgentRunModelOptions = Pick<
  QueuedAgentRunParams,
  | "authProfileId"
  | "thinkLevel"
  | "thinkingExplicit"
  | "fastMode"
  | "fastModeAutoOnSeconds"
  | "cyberAccessProgram"
> & {
  modelHasVision?: boolean;
  contextWindow?: string;
  model?: string;
  modelRoutingProvenance?: ModelFallbackAttemptProvenance;
  fastModeStartedAtMs?: number;
  fastModeAutoProgressState?: FastModeAutoProgressState;
  isFinalFallbackAttempt?: boolean;
};

type AgentRunInputContext = Pick<
  QueuedAgentRunParams,
  | "workspaceDir"
  | "cwd"
  | "toolOverrides"
  | "skillsSnapshot"
  | "ownerNumbers"
  | "inputProvenance"
  | "extraSystemPrompt"
  | "extraSystemPromptTurnContext"
> & {
  bootstrapWorkspaceDir?: string;
  agentDir?: string;
  config?: OpenClawConfig;
  prompt: string;
  transcriptPrompt?: string;
  currentInboundEventKind?: InboundEventKind;
  images?: ImageContent[];
  imageOrder?: PromptImageOrderEntry[];
  media?: MediaFact[];
  mediaAttachmentMarkers?: MediaAttachmentMarker[];
  bootstrapPromptWarningSignaturesSeen?: string[];
  bootstrapPromptWarningSignature?: string;
  bootstrapContextRunKind?: BootstrapContextRunKind;
};

export type AgentRunTranscriptContext = Pick<
  QueuedAgentRunParams,
  "sessionId" | "sessionKey" | "suppressNextUserMessagePersistence"
> & {
  privateCompletion?: true;
  sessionManager?: SessionManager;
  prepareAssistantTranscriptMessage?: PrepareAssistantTranscriptMessage;
  userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
  contextEngineLogicalTurnLease?: ContextEngineLogicalTurnLease;
  onContextEngineTurnCandidate?: (facts: ContextEngineTurnAttemptFacts) => void;
  onUserMessagePersisted?: (message: Extract<AgentMessage, { role: "user" }>) => void;
};

type AgentRunLifecycle = Pick<
  QueuedAgentRunParams,
  "providerReviewAcknowledgment" | "timeoutMs" | "runTimeoutOverrideMs" | "scheduledToolPolicy"
> & {
  admittedRunContext?: AdmittedRunContext;
  preparedRunAdmission?: PreparedAgentRunAdmission;
  agentId?: string;
  runId: string;
  toolAuthorityFingerprint?: string;
  lifecycleGeneration?: string;
  lane?: string;
  swarmExecutionLane?: CommandLaneConfiguration;
  jobId?: string;
  disableTools?: boolean;
  abortSignal?: AbortSignal;
  onPartialReply?: (payload: PartialReplyPayload) => boolean | void | Promise<boolean | void>;
  onBlockReply?: (payload: BlockReplyPayload, context?: BlockReplyContext) => void | Promise<void>;
  replyOperation?: ReplyOperation;
  cleanupBundleMcpOnRunEnd?: boolean;
  oneShotCliRun?: boolean;
};

export type AgentRunExecutionContext = AgentRunClientContext &
  AgentRunMessageContext &
  AgentRunChannelContext &
  AgentRunModelOptions &
  AgentRunInputContext &
  AgentRunTranscriptContext &
  AgentRunLifecycle;
