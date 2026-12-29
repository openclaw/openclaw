import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import type {
  CurrentInboundPromptContext,
  SteeringInboundContext,
} from "../agents/internal-runtime-context.js";
import type { ReplyExpectation } from "../agents/reply-completion.types.js";
import type { RequesterOrigin } from "../agents/requester-origin.js";
import type { ScheduledToolPolicyContext } from "../agents/scheduled-tool-policy.js";
import type { TrustedSubagentCompletionHandoff } from "../agents/subagents/announce/subagent-announce-handoff.js";
import type {
  SourceReplyDeliveryMode,
  TaskSuggestionDeliveryMode,
} from "../auto-reply/get-reply-options.types.js";
import type {
  MessageInjectionRuntimeReason,
  ReplyMessageInjectionRejectionReason,
} from "../auto-reply/reply/message-injection-authority.js";
import type { OriginatingChannelType } from "../auto-reply/templating.js";
import type { ChatType } from "../channels/chat-type.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GroupToolPolicyConfig } from "../config/types.tools.js";
import type { GatewayUiCommandTarget } from "../gateway/ui-command-target.types.js";
import type { ImageContent } from "../llm/types.js";
import type { MediaFact } from "../media/media-facts.js";
import type { PromptImageOrderEntry } from "../media/prompt-image-order.js";
import type { RuntimePluginToolGrant } from "../plugins/runtime/tool-grant.js";
import type { ToolGrant } from "../shared/tool-grant.js";
import type { InputProvenance } from "./input-provenance.js";
import type { ReplyBackendTurnStatus } from "./session-controller.turn-status.types.js";
import type {
  NativeSteerInputIdentity,
  UserTurnTranscriptRecorder,
} from "./user-turn-transcript.types.js";

export type ReplyBackendCancelReason = "user_abort" | "restart" | "superseded";

export type {
  ReplyMessageInjectionRejectionReason,
  ReplyBackendQueueMessageMismatch,
} from "../auto-reply/reply/message-injection-authority.js";

export type ReplyBackendQueueMessageOptions = {
  currentInboundContext?: CurrentInboundPromptContext;
  steeringMode?: "all";
  steeringTiming?: "after-tool" | "after-step";
  isInboundUserMessage?: boolean;
  isInboundUserReply?: boolean;
  allowPendingUserInputAnswer?: false;
  terminalReplyExpectation?: ReplyExpectation;
  toolAuthorityFingerprint?: string;
  pendingInputAuthorityFingerprint?: string;
  debounceMs?: number;
  images?: ImageContent[];
  imageOrder?: PromptImageOrderEntry[];
  media?: MediaFact[];
  deliveryTimeoutMs?: number;
  waitForTranscriptCommit?: boolean;
  queueIdentity?: string;
  abortSignal?: AbortSignal;
  /** Withdraws the input until the run reads it, even after acceptance. */
  withdrawalSignal?: AbortSignal;
  /** The runtime queued the input in order but has not read it yet. */
  onInputSubmitted?: () => void;
  onQueueAccepted?: (accepted: boolean) => void;
  onQueueSettled?: (error?: unknown, closeReason?: unknown) => void;
  onNativeInputCommitted?: (identity: NativeSteerInputIdentity) => void;
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  taskSuggestionDeliveryMode?: TaskSuggestionDeliveryMode;
  userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
};

type GuardedQueueMessageOptions = ReplyBackendQueueMessageOptions & {
  currentInboundContext?: SteeringInboundContext;
};

export type ReplyMessageInjectionOptions = GuardedQueueMessageOptions & {
  requesterToolAuthority?: ReplyToolAuthorityRequester;
  waitForAutomation?: boolean;
  canAdmit?: () => boolean;
  toolAuthorityPreparation?: ReplyToolAuthorityPreparation & {
    prepareMessage?: () => Promise<string>;
    authorityKind?: "run" | "source-bound";
  };
  inboundAudio?: boolean;
  fromChatWindow?: true;
  toolAuthorityOverlay?: ReplyToolAuthorityOverlay;
  allowCollaborativeSteering?: boolean;
  personalToolParticipant?: ReplyTurnParticipantInput;
  inputRequesterDeviceId?: string;
  assertCurrent?: () => void;
  /** A supervised child's report to its completion owner joins the owner's turn even when narrowed. */
  childReport?: true;
};

export type ReplyToolAuthorityRoute = Readonly<{
  provider: string;
  model: string;
}>;

export type ReplyToolAuthorityOverlay = Readonly<{
  allowCollaborativeSteering?: true;
  sessionKey?: string;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  permissionMode?: SessionEntry["permissionMode"];
  toolOverrides?: SessionEntry["toolOverrides"];
  originatingChannel?: OriginatingChannelType;
  messageProvider?: string;
  chatType?: ChatType;
  agentAccountId?: string;
  conversationToolPolicy?: GroupToolPolicyConfig;
  conversationId?: string;
  messageThreadId?: string | number;
  groupId?: string;
  groupParentId?: string;
  groupChannel?: string;
  groupSpace?: string;
  memberRoleIds?: string[];
  spawnedBy?: string;
  senderId?: string;
  senderAliases?: readonly string[];
  senderName?: string;
  senderUsername?: string;
  senderE164?: string;
  senderNamesAtStart?: RequesterOrigin["senderNamesAtStart"];
  senderIsOwner: boolean;
  gitContributorProfileId?: string;
  inputProvenance?: InputProvenance;
  trustedInternalHandoff?: TrustedSubagentCompletionHandoff;
  scheduledToolPolicy?: ScheduledToolPolicyContext;
  runtimePluginToolGrant?: RuntimePluginToolGrant;
  toolsAllow?: ToolGrant;
  disableTools: boolean;
  traceAuthorized: boolean;
  approvalReviewerDeviceId?: string;
  clientCaps?: string[];
  gatewayUiCommandTarget?: GatewayUiCommandTarget;
  toolBindings?: Readonly<Record<string, unknown>>;
}>;

export type ReplyToolAuthorityRequester = Readonly<{
  requesterOrigin: RequesterOrigin;
  config: OpenClawConfig;
}>;

export type ReplyTurnParticipantInput = Pick<
  ReplyToolAuthorityOverlay,
  "operatorAuthority" | "senderId" | "senderName" | "gatewayUiCommandTarget"
> & { requesterOrigin?: RequesterOrigin };

export type ReplyToolAuthoritySnapshot = Readonly<{
  requesterPrincipalKey?: string;
  questionAnswerPrincipalKey?: string | null;
  close?(): void;
  personalToolOwner?: ReplyTurnParticipantInput;
  requestedRoute?: ReplyToolAuthorityRoute;
  /** @deprecated Use fingerprintAsync for worker-backed preparation. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
  fingerprint(route?: ReplyToolAuthorityRoute): string;
  /** @deprecated Use projectAsync for worker-backed preparation. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
  project: (overlay: ReplyToolAuthorityOverlay, route: ReplyToolAuthorityRoute) => string;
  fingerprintAsync?(route?: ReplyToolAuthorityRoute): Promise<string>;
  projectAsync?(
    overlay: ReplyToolAuthorityOverlay,
    route: ReplyToolAuthorityRoute,
  ): Promise<string>;
  projectRequester?(requester: ReplyToolAuthorityRequester, route: ReplyToolAuthorityRoute): string;
  projectRequesterAsync?(
    requester: ReplyToolAuthorityRequester,
    route: ReplyToolAuthorityRoute,
  ): Promise<string>;
}>;

export type ReplyTurnParticipant = Readonly<{
  profileId: string;
  senderId: string;
  name: string;
  operatorAuthority: AdmittedRunOperatorAuthority;
  requesterOrigin?: RequesterOrigin;
  gatewayUiCommandTarget?: GatewayUiCommandTarget;
  assertCurrent: () => void;
}>;

export type ReplyTurnParticipants = {
  accept(participant: ReplyTurnParticipantInput): void;
  resolve(
    this: void,
    user?: string,
    options?: { allowTurnOwner?: () => boolean },
  ): ReplyTurnParticipant | undefined;
  close(): void;
};

export type ReplyBackendQueueMessageResult = {
  transcriptCommit: "unconfirmed";
  errorMessage: string;
};

export type ReplyBackendMessageInjection = {
  isAvailable(): boolean;
  queueMessage(
    text: string,
    options?: ReplyBackendQueueMessageOptions,
  ): Promise<void | ReplyBackendQueueMessageResult>;
};

export type ReplyToolAuthorityPreparation = {
  assertCurrent(this: void): void;
  prepareCurrent(this: void): Promise<void>;
  compatAssertCurrent(this: void): void;
};

export type ReplyBackendMessageInjectionV2 = {
  readonly version: 2;
  readonly supportsDeferredContext?: true;
  isAvailable(): boolean;
  steerNow?: {
    read(queueIdentity: string, queuedFollowup?: boolean): ReplySteerNowState | undefined;
    send(queueIdentity: string): ReplySteerNowResult;
  };
  /** @deprecated Use queueMessageAsync with fresh policy preparation. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
  queueMessage(
    text: string,
    options: GuardedQueueMessageOptions | undefined,
    assertCurrent: () => void,
    authorityKind: "run" | "source-bound",
  ): Promise<void | ReplyBackendQueueMessageResult>;
  queueMessageAsync?(
    text: string,
    options: GuardedQueueMessageOptions | undefined,
    preparation: ReplyToolAuthorityPreparation,
    authorityKind: "run" | "source-bound",
  ): Promise<void | ReplyBackendQueueMessageResult>;
  /** @deprecated Use claimPendingUserInputAnswerAsync with fresh policy preparation. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
  claimPendingUserInputAnswer?(
    text: string,
    options: GuardedQueueMessageOptions | undefined,
    assertCurrent: () => void,
    authorityKind: "run" | "source-bound",
  ): Promise<boolean>;
  claimPendingUserInputAnswerAsync?(
    text: string,
    options: GuardedQueueMessageOptions | undefined,
    preparation: ReplyToolAuthorityPreparation,
    authorityKind: "run" | "source-bound",
  ): Promise<boolean>;
  /** @deprecated Use cancelPendingUserInputAsync with fresh policy preparation. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
  cancelPendingUserInput?(
    resolvedBy: string,
    assertCurrent: () => void,
    authorityKind: "run" | "source-bound",
  ): Promise<boolean>;
  cancelPendingUserInputAsync?(
    resolvedBy: string,
    preparation: ReplyToolAuthorityPreparation,
    authorityKind: "run" | "source-bound",
  ): Promise<boolean>;
};

export type ReplySteerNowState = {
  status: "available" | "blocked";
  tools: string[];
};

export type ReplySteerNowResult = {
  status: "interrupted" | "idle" | "blocked" | "settled" | "unavailable";
  tools: string[];
};

export type ReplyBackendHandle = {
  readonly kind: "embedded" | "cli";
  readonly runId?: string;
  readonly toolAuthorityFingerprint?: string;
  readonly sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  readonly terminalReplyExpectation?: ReplyExpectation;
  readonly supportsUserReplyPromotion?: boolean;
  readonly taskSuggestionDeliveryMode?: TaskSuggestionDeliveryMode;
  readonly supportsQueueMessageImages?: boolean;
  readonly supportsQueueMessageAudio?: boolean;
  readonly supportsTranscriptCommitWait?: boolean;
  readonly supportsCrossProfileSteering?: boolean;
  claimPendingUserInputAnswer?: (
    text: string,
    options?: ReplyBackendQueueMessageOptions,
  ) => Promise<boolean>;
  cancelPendingUserInput?: (resolvedBy: string) => Promise<boolean>;
  cancel(reason?: ReplyBackendCancelReason): void;
  readonly messageInjection?: ReplyBackendMessageInjection;
  readonly messageInjectionV2?: ReplyBackendMessageInjectionV2;
  /** @deprecated Compatibility for shipped embedded handles. Use messageInjection. */
  isStreaming?: () => boolean;
  isStopped?: () => boolean;
  isAborted?: () => boolean;
  isAbortable?: () => boolean;
  recoverStalledModelCall?: () => boolean;
  readonly turnStatus?: ReplyBackendTurnStatus;
  /** @deprecated Compatibility for shipped embedded handles. Use messageInjection. */
  queueMessage?: ReplyBackendMessageInjection["queueMessage"];
  isCompacting?: () => boolean;
};

export type ReplyMessageInjectionResolution =
  | {
      reason: ReplyMessageInjectionRejectionReason;
      runtimeReason?: MessageInjectionRuntimeReason;
      errorMessage?: string;
      backend?: ReplyBackendHandle;
      cancelPendingUserInput?: ReplyBackendHandle["cancelPendingUserInput"];
    }
  | {
      backend: ReplyBackendHandle;
      injection: ReplyBackendMessageInjection;
      prepareQueueMessage?: () => Promise<void>;
    };
