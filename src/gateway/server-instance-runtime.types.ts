import type { AgentWaitParams } from "../../packages/gateway-protocol/src/index.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import type { RuntimeContextFragment } from "../agents/internal-runtime-context.js";
import type { ReplyExpectation } from "../agents/reply-completion.js";
import type { SubagentCompletionToolHandoffRegistration } from "../agents/subagents/announce/subagent-announce-handoff.js";
import type { SessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GatewayNativeApprovalRuntime } from "../infra/approval-gateway-runtime.types.js";
import type { ChannelApprovalKind } from "../infra/approval-types.js";
import type { SessionControllerInput } from "../sessions/session-controller.contracts.js";
import type {
  AgentTurnStartOwner,
  InternalAgentTurnFacadeFactory,
} from "./agent-turn/internal-facade.types.js";
import type { AgentRunRequest } from "./server-methods/agent-request-types.js";
import type { GatewayClient } from "./server-methods/client-types.js";

export type GatewayInstanceAgentDispatchOptions = {
  operatorRunAuthority?: AdmittedRunOperatorAuthority;
  agentToolCaller?: NonNullable<GatewayClient["internal"]>["agentToolCaller"];
  controllerInput?: SessionControllerInput;
  replyExpectation?: ReplyExpectation;

  assertAdmissionCurrent?: () => void;
  executionSource?: SessionSourceAssertion;
  prepareDispatchCurrent?: () => Promise<void>;
  allowModelOverride?: boolean;
  allowSyntheticModelOverride?: boolean;
  delegatedToolPolicyHandoff?: SubagentCompletionToolHandoffRegistration;
  expectFinal?: boolean;
  forceSyntheticClient?: boolean;
  runtimeContextFragments?: RuntimeContextFragment[];
  internalDeliverySuppressErrors?: boolean;
  onAccepted?: (payload: unknown) => void;
  onStartOwner?: (owner: AgentTurnStartOwner) => void;
  onExecutionStarted?: () => void;
  onSignalAbort?: () => Promise<void> | void;
  scopes?: string[];
  signal?: AbortSignal;
  syntheticScopes?: string[];
};

export type GatewayApprovalEventPublisher = {
  /** @deprecated Use publishRequestedAsync; final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
  publishRequested: (kind: ChannelApprovalKind, request: unknown) => number;
  publishRequestedAsync?: (kind: ChannelApprovalKind, request: unknown) => Promise<number>;
  publishResolved: (kind: ChannelApprovalKind, resolved: unknown) => void;
};

type GatewayApprovalEventPublisherV2 = GatewayApprovalEventPublisher & {
  publishRequestedAsync: (kind: ChannelApprovalKind, request: unknown) => Promise<number>;
};

export type GatewayLifecycleSessionMethod = "chat.history" | "chat.abort" | "sessions.delete";

export type GatewayLifecycleTypingParams = {
  agentId?: string;
  runId: string;
  key?: string;
  onStop?: () => void;
  channel: string;
  to: string;
  accountId?: string;
  threadId?: string | number;
  isCurrent: (cfg: OpenClawConfig) => boolean;
};

export type GatewayLifecycleRuntime = {
  dispatchSessionMethod: <T = unknown>(
    method: GatewayLifecycleSessionMethod,
    params: unknown,
    options?: {
      timeoutMs?: number;
      signal?: AbortSignal;
      assertCurrent?: () => void;
      onDispatch?: () => void;
      expectedSessionMutationTarget?: import("./session-sharing-authorization.js").ExpectedSessionMutationTarget;
    },
  ) => Promise<T>;
  startTyping?: (params: GatewayLifecycleTypingParams) => () => void;
  dispatchAgent: <T = unknown>(
    params: AgentRunRequest,
    timeoutMs?: number,
    options?: GatewayInstanceAgentDispatchOptions,
  ) => Promise<T>;
  waitForAgent: <T = unknown>(
    params: AgentWaitParams,
    timeoutMs?: number,
    signal?: AbortSignal,
  ) => Promise<T>;
  sendNotice: (params: {
    channel: string;
    to: string;
    accountId?: string;
    threadId?: string | number;
    replyToId?: string;
    text: string;
    idempotencyKey: `main-session-restart-recovery:${string}`;
    isCurrent?: (cfg: OpenClawConfig) => boolean;
  }) => Promise<{
    suppressed: boolean;
  }>;
};

export type GatewayInstanceRuntime = {
  createAgentTurnFacade: InternalAgentTurnFacadeFactory;
  approvalEvents: GatewayApprovalEventPublisherV2;
  nativeApprovals: GatewayNativeApprovalRuntime;
  lifecycle: GatewayLifecycleRuntime;
  isAvailable: () => boolean;
  close: () => void;
};
