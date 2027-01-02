import type { ErrorShape } from "../../../packages/gateway-protocol/src/index.js";
import type { ChatAbortDiagnosticReason } from "../../agents/run-termination.js";
import type { abortControlledSubagents } from "../../agents/subagents/cancel-descendants.js";
import type { SessionControllerInput } from "../../sessions/session-controller.contracts.js";
import type { SessionTarget } from "../../sessions/session-controller.lifecycle.js";
import type { RpcSourceRef } from "../../sessions/session-controller.rpc-sources.js";
import type {
  SessionStopHookContext,
  SessionStopSource,
} from "../../sessions/session-controller.stop.js";
import type { ChatAbortOps } from "../chat-abort.js";
import type { ChatAbortRequester } from "./chat-abort-authorization.js";
import type { ChatAbortSessionSnapshot } from "./chat-aborted-partial.js";
import type { GatewayRequestContext } from "./types.js";

export type ChatAbortPhase = "prepare" | "descendants" | "stopSettlement" | "terminalPersistence";

export type ChatSessionAbortParams = {
  context: GatewayRequestContext;
  ops: ChatAbortOps;
  sessionKey: string;
  sessionKeyAliases?: string[];
  agentId?: string;
  sessionId?: string;
  runId?: string;
  requiredSessionId?: string;
  session?: ChatAbortSessionSnapshot;
  defaultAgentId?: string;
  stopReason?: string;
  diagnosticReason: ChatAbortDiagnosticReason;
  stopSource: SessionStopSource;
  hookContext?: SessionStopHookContext;
  controllerTargets?: readonly SessionTarget[];
  requester: ChatAbortRequester;
  assertCurrent?: () => void;
  announceRunStopped?: true;
  preserveSideRuns?: boolean;
  cascadeDescendants?: true;
  keepQueued?: true;
  onStopAuthorized?: (
    queued: readonly SessionControllerInput[],
    senders?: readonly string[],
  ) => void;
  yieldedRequesterRunId?: string;
  includeProtectedRuns?: boolean;
  onSessionQueueClearApplied?: () => void;
  onControllerTargets?: (targets: Array<{ runId: string; entry: RpcSourceRef }>) => void;
  onCancellationStarted?: () => void;
  markPhase?: (phase: ChatAbortPhase) => void;
};

export type ChatSessionAbortResult = {
  aborted: boolean;
  runIds: string[];
  unauthorized: boolean;
  error?: ErrorShape;
  descendants?: Awaited<ReturnType<typeof abortControlledSubagents>>;
};

export type ChatAbortLifecycle = {
  pointRead?: true;
  onExactRunAborted?: (runId: string) => void;
  onDescendantsCancelled?: (
    result: NonNullable<Awaited<ReturnType<typeof abortControlledSubagents>>>,
  ) => void;
  cascadeDescendants?: true;
  keepQueued?: true;
  onStopAuthorized?: (
    queued: readonly SessionControllerInput[],
    senders?: readonly string[],
  ) => void;
  yieldedRequesterRunId?: string;
  hookContext?: SessionStopHookContext;
  markPhase?: (phase: ChatAbortPhase) => void;
};
