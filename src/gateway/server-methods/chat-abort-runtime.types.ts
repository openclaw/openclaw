import type { ErrorShape } from "../../../packages/gateway-protocol/src/index.js";
import type { ChatAbortDiagnosticReason } from "../../agents/run-termination.js";
import type { abortControlledSubagents } from "../../agents/subagents/cancel-descendants.js";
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

export type ChatSessionAbortParams = {
  context: GatewayRequestContext;
  ops: ChatAbortOps;
  sessionKey: string;
  sessionKeyAliases?: string[];
  agentId?: string;
  sessionId?: string;
  runId?: string;
  retryArmId?: string;
  retryStop?: () => Array<{ connId: string; retryArmId: string }>;
  /** Supplied only by narrow admission, from its original materialized target. */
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
  /**
   * Explicit user Stop: announce the stopped runs through `notifySessionRunStopped`, and
   * cancel each stopped run's descendants when no whole-session cascade runs.
   */
  announceRunStopped?: true;
  preserveSideRuns?: boolean;
  cascadeDescendants?: true;
  /** Key-only sessions.abort without clearQueued: Stop ends the turn and waiting inputs run next. */
  keepQueued?: true;
  /** Current session lifecycle owner; reporting only, never descendant selection. */
  yieldedRequesterRunId?: string;
  /** Exact lifecycle owners may include hidden and side runs for this one session. */
  includeProtectedRuns?: boolean;
  /** Captures exact registrations before cancellation can remove them. */
  onControllerTargets?: (targets: Array<{ runId: string; entry: RpcSourceRef }>) => void;
  /** Runs after authorized synchronous abort, before terminal/partial persistence can yield. */
  onCancellationStarted?: () => void;
};

export type ChatSessionAbortResult = {
  aborted: boolean;
  runIds: string[];
  unauthorized: boolean;
  error?: ErrorShape;
  descendants?: Awaited<ReturnType<typeof abortControlledSubagents>>;
};

export type ChatAbortLifecycle = {
  retryStop?: ChatSessionAbortParams["retryStop"];
  /** Internal composition may advance only after this exact run was cancelled. */
  onExactRunAborted?: (runId: string) => void;
  onDescendantsCancelled?: (
    result: NonNullable<Awaited<ReturnType<typeof abortControlledSubagents>>>,
  ) => void;
  cascadeDescendants?: true;
  keepQueued?: true;
  yieldedRequesterRunId?: string;
  hookContext?: SessionStopHookContext;
};
