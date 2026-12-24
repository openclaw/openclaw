import type { SessionPermissionMode } from "../../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import type { RuntimeContextFragment } from "../../agents/internal-runtime-context.js";
import type { RequesterOrigin } from "../../agents/requester-origin.js";
import type { ExecutionIdentityAdmissionToken } from "../../audit/execution-identity-admission.js";
import type { TranscriptSenderIdentity } from "../../chat/sender-identity.js";
import type { PluginSubagentRequesterContext } from "../../plugins/runtime/subagent-requester-context.js";
import type { RuntimePluginToolGrant } from "../../plugins/runtime/tool-grant.js";
import type { ScheduledRequesterCeiling } from "../scheduled-requester-ceiling.types.js";
import type { GatewayWsClient } from "../server/ws-types.js";
import type { TrustedSessionCreation } from "../session-creation-provenance.js";

export type GatewayAgentRunTaskOwner = "plugin_subagent" | "native_subagent";

export type TrustedAgentToolCaller = Readonly<{
  agentId: string;
  sessionKey: string;
  runtimePolicySessionKey?: string;
  workerMessageOwner?: string;
  requesterOrigin?: RequesterOrigin;
  /** In-process, live parent delegation; model input cannot create it. */
  personalReminder?: import("../../agents/cron-creator-authority-context.js").PersonalReminderDelegation;
  /** Parent audit binding captured with this caller; never grants execution authority. */
  executionIdentityToken?: ExecutionIdentityAdmissionToken;
  /** Mode of the sending session when it is restricted; the target turn runs within it. */
  senderPermissionMode?: SessionPermissionMode;
  assertCurrent?: () => void;
}>;

export type GatewayNodeInvokeStream = {
  onProgress: (chunk: string) => void;
  onDispatchReady: (invokeId: string) => void;
  idleTimeoutMs?: number;
  isRuntimeCurrent: () => boolean;
};

export type GatewayClient = Pick<
  GatewayWsClient,
  | "connect"
  | "authPolicy"
  | "invalidated"
  | "connectionSignal"
  | "remoteControlUiIngress"
  | "browserOrigin"
  | "presenceKey"
  | "presenceDeferred"
  | "presenceSnapshot"
  | "includeSessionMessageBodies"
  | "clientIp"
  | "pairedClientId"
  | "authenticatedUserId"
  | "authenticatedFactoryGitHubAccountId"
  | "authenticatedGitHubAccountId"
  | "authenticatedRepositoryCredentialSource"
  | "authenticatedUserIsTailscaleProvider"
  | "authenticatedGitHubIdentitySync"
  | "preparedSessionProfile"
  | "pluginSurfaceUrls"
  | "pluginNodeCapabilitySurfaces"
  | "pluginNodeCapabilities"
  | "isDeviceTokenAuth"
  | "sharedGatewaySessionGeneration"
  | "recoveryScope"
> & {
  usesSharedGatewayAuth?: boolean;
  connId?: string;
  authenticatedUserProfile?: Omit<
    NonNullable<GatewayWsClient["authenticatedUserProfile"]>,
    "avatarRevision"
  > & {
    avatarRevision?: string;
  };
  internal?: NonNullable<GatewayWsClient["internal"]> & {
    syntheticClient?: true;
    operatorRunAuthority?: AdmittedRunOperatorAuthority;
    scheduledRequesterCeiling?: ScheduledRequesterCeiling;
    senderAttribution?: { id: string; name?: string; identity?: TranscriptSenderIdentity };
    suggestedBy?: { id: string; name?: string };
    sessionCreation?: TrustedSessionCreation;
    agentToolCaller?: TrustedAgentToolCaller;
    allowModelOverride?: boolean;
    approvalRuntime?: boolean;
    pluginApprovalRequestOwnerId?: string;
    pluginRuntimeOwnerId?: string;
    nodeInvokeApprovalSessionKey?: string;
    nodeInvokeStream?: GatewayNodeInvokeStream;
    agentRunTracking?: GatewayAgentRunTaskOwner;
    pluginSubagentRequester?: PluginSubagentRequesterContext;
    runtimeContextFragments?: RuntimeContextFragment[];
    internalDeliverySuppressErrors?: boolean;
    runtimePluginToolGrant?: RuntimePluginToolGrant;
    pluginSubagentToolsAllow?: string[];
    delegatedToolPolicyHandoffId?: string;
  };
};
