import type { AgentWaitParams } from "../../../packages/gateway-protocol/src/index.js";
import type { ConnectParams } from "../../../packages/gateway-protocol/src/schema/frames.js";
import type { ReplyExpectation } from "../../agents/reply-completion.js";
import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { SessionControllerInput } from "../../sessions/session-controller.contracts.js";
import type { SubagentCompletion } from "../../shared/subagent-completion.js";
import type { GatewayMethodDispatchResponse } from "../server-in-process-dispatch.types.js";
import type { AgentRunRequest } from "../server-methods/agent-request-types.js";
import type { GatewayClient } from "../server-methods/client-types.js";

export type InternalAgentTurnPrincipalOptions = {
  assertContextCurrent?: () => void;
  client: GatewayClient;
  isWebchatConnect?: (params: ConnectParams | null | undefined) => boolean;
};

export type AgentTurnStartOwner = {
  observe: () =>
    | {
        executionStarted: boolean;
        startDeadlineAtMs?: number | null;
      }
    | undefined;
  abort: () => boolean;
};

export type RequesterSettleWakeReplay = {
  sourceSessionKeys: readonly string[];
  personAwaitsReply?: true;
  assertCurrent: () => void;
};

export type InternalAgentTurnDispatchOptions = {
  controllerInput?: SessionControllerInput;
  privateCompletion?: true;
  replyExpectation?: ReplyExpectation;
  settleWakeReplay?: RequesterSettleWakeReplay;
  subagentCompletions?: readonly SubagentCompletion[];
  prepareDispatchCurrent?: () => Promise<void>;
  assertAdmissionCurrent?: () => void;
  assertCancellationCurrent?: () => void;
  executionSource?: SessionSourceAssertion;
  cancelOnDeadline?: boolean;
  expectFinal?: boolean;
  onAccepted?: (payload: unknown) => void;
  onStartOwner?: (owner: AgentTurnStartOwner) => void;
  onExecutionStarted?: () => void;
  onSignalAbort?: () => Promise<void> | void;
  signal?: AbortSignal;
  timeoutMs?: number;
};

export type InternalAgentTurnFacade = {
  dispatch: <T = unknown>(
    request: AgentRunRequest,
    options?: InternalAgentTurnDispatchOptions | number,
  ) => Promise<T>;
  dispatchRaw: (
    request: AgentRunRequest,
    options?: InternalAgentTurnDispatchOptions,
  ) => Promise<GatewayMethodDispatchResponse>;
  wait: <T = unknown>(
    params: AgentWaitParams,
    timeoutMs?: number,
    signal?: AbortSignal,
    onSignalAbort?: () => Promise<void> | void,
    prepareDispatchCurrent?: () => Promise<void>,
  ) => Promise<T>;
};

export type InternalAgentTurnFacadeFactory = (
  principal: InternalAgentTurnPrincipalOptions,
) => InternalAgentTurnFacade | Promise<InternalAgentTurnFacade>;
