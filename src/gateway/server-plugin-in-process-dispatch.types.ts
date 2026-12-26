import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import type { ReplyExpectation } from "../agents/reply-completion.js";
import type { SubagentCompletionToolHandoffRegistration } from "../agents/subagents/announce/subagent-announce-handoff.js";
import type { PluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.types.js";
import type { PluginSubagentRequesterContext } from "../plugins/runtime/subagent-requester-context.js";
import type { RuntimePluginToolGrant } from "../plugins/runtime/tool-grant.js";
import type { SessionControllerInput } from "../sessions/session-controller.contracts.js";
import type { SubagentCompletion } from "../shared/subagent-completion.js";
import type {
  AgentTurnStartOwner,
  RequesterSettleWakeReplay,
} from "./agent-turn/internal-facade.types.js";
import type { PreparedSessionRun } from "./in-process-session-run.js";
import type { GatewayOperatorRoleActor } from "./server-methods/shared-types.js";
import type {
  GatewayAgentRunTaskOwner,
  GatewayContextResolver,
  GatewayNodeInvokeStream,
  GatewayRequestContext,
  GatewayRequestOptions,
  TrustedAgentToolCaller,
} from "./server-methods/types.js";
import type { TrustedSessionCreation } from "./session-creation-provenance.js";

export type PrepareInProcessAgentExecutionOptions = {
  sessionRun?: PreparedSessionRun;
  agentId: string;
  pluginRuntimeOwnerId: string;
  resolveGatewayContext?: GatewayContextResolver;
};

export type DispatchGatewayMethodInProcessOptions = {
  sessionSendCompletionOwner?: PluginRuntimeGatewayRequestScope["sessionSendCompletionOwner"];
  controllerInput?: SessionControllerInput;
  privateCompletion?: true;
  replyExpectation?: ReplyExpectation;
  settleWakeReplay?: RequesterSettleWakeReplay;
  subagentCompletions?: readonly SubagentCompletion[];
  allowSyntheticModelOverride?: boolean;
  agentToolCaller?: TrustedAgentToolCaller;
  agentRunTracking?: GatewayAgentRunTaskOwner;
  cancelOnDeadline?: boolean;
  disableSyntheticClient?: boolean;
  expectFinal?: boolean;
  forceSyntheticClient?: boolean;
  allowHostPluginApprovalRequest?: boolean;
  nodeInvokeStream?: GatewayNodeInvokeStream;
  nodeInvokeApprovalSessionKey?: string;
  onAccepted?: (payload: unknown) => void;
  onStartOwner?: (owner: AgentTurnStartOwner) => void;
  onExecution?: (execution: Promise<void>) => void;
  onExecutionStarted?: () => void;
  onSignalAbort?: () => Promise<void> | void;
  operatorRoleActor?: GatewayOperatorRoleActor;
  pluginRuntimeOwnerId?: string;
  pluginSubagentRequester?: PluginSubagentRequesterContext;
  runtimePluginToolGrant?: RuntimePluginToolGrant;
  pluginSubagentToolsAllow?: string[];
  delegatedToolPolicyHandoff?: SubagentCompletionToolHandoffRegistration;
  sessionCreation?: TrustedSessionCreation;
  requireScopedClient?: boolean;
  syntheticScopes?: string[];
  syntheticScopeMode?: "minimum" | "exact";
  timeoutMs?: number;
  signal?: AbortSignal;
  hasCurrentClientAuthority?: GatewayRequestOptions["hasCurrentClientAuthority"];
  resolveGatewayContext?: GatewayContextResolver;
  prepareDispatchCurrent?: () => Promise<void>;
  sessionMutationCommitGuard?: () => void;
  expectedSessionMutationTarget?: import("./session-sharing-authorization.js").ExpectedSessionMutationTarget;
};

export type ResolvedInProcessGatewayDispatch = {
  assertGatewayCurrent: () => void;
  assertSourceCurrent: () => void;
  assertContextCurrent: () => void;
  assertCreatedInputSourceCurrent?: () => void;
  assertInvocationCurrent: () => void;
  client: NonNullable<GatewayRequestOptions["client"]>;
  context: GatewayRequestContext;
  delegatedToolPolicyHandoffId?: string;
  isWebchatConnect: NonNullable<GatewayRequestOptions["isWebchatConnect"]>;
  operatorSourceClient: NonNullable<GatewayRequestOptions["client"]>;
  parentHttpRequestAuthority?: PluginRuntimeGatewayRequestScope["parentHttpRequestAuthority"];
  hasCurrentClientAuthority?: GatewayRequestOptions["hasCurrentClientAuthority"];
};

export type OperatorToolGatewayAuthority = {
  sessionEventToolsAllow?: import("../shared/tool-grant.js").ExactToolGrant;
  directHttpInvocation?: true;
  authenticatedUserProfile?: NonNullable<
    NonNullable<GatewayRequestOptions["client"]>["authenticatedUserProfile"]
  >;
  scopes: readonly string[];
  operatorRoleActor?: GatewayOperatorRoleActor;
  operatorRunAuthority?: AdmittedRunOperatorAuthority;
  signal: AbortSignal;
  assertCurrent?: () => void;
  assertInputCommitAllowed?: () => void;
};

export type OperatorContinuationOptions = {
  retainRequester?: true;
};
