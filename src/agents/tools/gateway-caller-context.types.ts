import type { ExecutionIdentityAdmissionToken } from "../../audit/execution-identity-admission.js";
import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { CronCreatorAuthorityGrant } from "../../gateway/cron-creator-authority-grant.types.js";
import type { GatewayContextResolver } from "../../gateway/server-methods/types.js";
import type { GatewayUiCommandTarget } from "../../gateway/ui-command-target.types.js";
import type { WorkerSessionTurnClaim } from "../../gateway/worker-environments/placement-record.js";
import type { WorkerTurnExecutionIdentityCapability } from "../../gateway/worker-environments/placement-turn-claim-events.js";
import type { AgentRunDelegatedAuthority } from "../../infra/agent-run-authority.types.js";
import type {
  EmbeddedRunToolAuthorityBinding,
  ReplyTurnParticipants,
} from "../../sessions/session-controller.contracts.js";
import type { SessionControllerWatchdogAttempt } from "../../sessions/session-controller.watchdog.js";
import type { AdmittedRunOperatorAuthority } from "../admitted-run-operator-authority.types.js";
import type { WebchatMcpRequester } from "../agent-bundle-mcp-webchat-requester.types.js";
import type { ModelRef } from "../model-ref-shared.js";
import type { OperationalRunInstanceRef } from "../operational-run-instance.js";
import type { RequesterOrigin } from "../requester-origin.js";
import type { GatewayToolCallerReceiptAdmission } from "./gateway-caller-receipt.types.js";

export type GatewayToolCallerSource = {
  agentSessionKey?: string;
  gatewayUiCommandTarget?: GatewayUiCommandTarget;
  agentChannel?: string;
  currentMessagingTarget?: string;
  currentChannelId?: string;
  agentTo?: string;
  agentAccountId?: string;
  currentThreadTs?: string;
  agentThreadId?: string | number;
};

export type GatewayToolOperatorSelection = Readonly<{
  operatorAuthority?: AdmittedRunOperatorAuthority;
  requesterOrigin?: RequesterOrigin;
  assertCurrent: () => void;
}>;

export type GatewayToolCallerIdentity = {
  webchatMcpRequester?: WebchatMcpRequester;
  watchdogAttempt?: SessionControllerWatchdogAttempt;
  personalToolParticipants?: ReplyTurnParticipants;
  personalToolUser?: string;
  personalToolIdentityScoped?: true;
  personalToolSelection?: GatewayToolOperatorSelection;
  agentId: string;
  sessionKey: string;
  runtimePolicySessionKey?: string;
  userTurnEntryId?: string | (() => string | undefined);
  requesterOrigin?: RequesterOrigin;
  sessionEventToolsAllow?: readonly string[];
  sessionEventToolsAllowSessionScoped?: true;
  sessionEventToolsAllowHostPrepared?: true;
  sessionEventSettings?: Readonly<Pick<SessionEntry, "permissionMode" | "toolOverrides">>;
  sessionEventDelivery?: false;
  sessionEventModel?: ModelRef;
  sessionEventCwd?: string;
  gatewayUiCommandTarget?: GatewayUiCommandTarget;
  fullPermission?: boolean;
  sessionFullAccessConsent?: boolean;
  permissionSelectionSessionId?: string;
  assertAutoApproveChangesCurrent?: () => void | Promise<void>;
  operationalRunInstance?: OperationalRunInstanceRef;
  embeddedRunToolAuthorityBinding?: EmbeddedRunToolAuthorityBinding;
  approvalAuthority?: AgentRunDelegatedAuthority;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  approvalOwnerPluginId?: string;
  approvalSignals?: readonly AbortSignal[];
  signedAgentRuntimeIdentityToken?: string;
  executionIdentityToken?: ExecutionIdentityAdmissionToken;
  receiptAuthority?: SessionSourceAssertion;
  receiptAdmissions?: readonly GatewayToolCallerReceiptAdmission[];
  assertToolAllowed?: (toolName: string) => void;
  workerTurnClaim?: WorkerSessionTurnClaim;
  workspaceBaseRefreshSandbox?: import("../sandbox/types.js").SandboxContext;
  workspacePrAdoptionSessionId?: string;
  workspacePublicationRunId?: string;
  workspacePublicationPolicy?: {
    allow: string[];
    deny: string[];
    permissionMode?: SessionEntry["permissionMode"];
  };
  workspaceEvidenceSandbox?: import("../sandbox/types.js").SandboxContext;
  workerTurnExecutionIdentityCapability?: WorkerTurnExecutionIdentityCapability;
  gatewayContextResolver?: GatewayContextResolver;
  cronSelfManagementJobId?: string;
  cronToolsAllowCapture?: "final-executable-surface";
  cronExecToolTarget?: { host: "gateway"; ask?: "always" };
  cronCreatorAuthorityGrant?: CronCreatorAuthorityGrant;
  mintCronRequesterGrant?: (signal?: AbortSignal) => CronCreatorAuthorityGrant;
  cronManagementGrant?: CronCreatorAuthorityGrant;
  turnSourceChannel?: string;
  turnSourceLocal?: true;
  turnSourceTo?: string;
  turnSourceAccountId?: string;
  turnSourceThreadId?: string | number;
};
