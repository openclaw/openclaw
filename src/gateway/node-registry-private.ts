import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { NodeUpdateStatus } from "../../packages/gateway-protocol/src/schema/nodes.js";
import { runWithSessionSourceScope } from "../config/sessions/session-source-authority.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { compareOpenClawVersions } from "../config/version.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import {
  isPrivateNodeInvokeCommand,
  NODE_UPDATE_COMMAND,
  NODE_WORKER_ENVIRONMENT_STOP_COMMAND,
  NODE_WORKER_PRIVATE_COMMANDS,
  NODE_WORKER_SANDBOX_EXEC_COMMAND,
  NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND,
  NODE_WORKER_SUPERVISOR_STATUS_COMMAND,
  NODE_WORKER_WORKSPACE_PREPARE_COMMAND,
  NODE_WORKER_WORKSPACE_EXEC_COMMAND,
} from "../infra/node-commands.js";
import {
  NODE_WORKER_BUNDLE_RETENTION_VERSION,
  NODE_WORKER_BUNDLE_STATUS_VERSION,
  type NodeRunnerInventoryIssue,
  type NodeRunnerInventoryDeclaration,
} from "../infra/node-runner-inventory.js";
import { ABSOLUTE_DEADLINE_EXPIRED, awaitWithinDeadline } from "../utils/absolute-deadline.js";
import { sameWorkerProtocolFeatures } from "../worker/worker-build-identity.js";
import { readWorkerConnectionTimeouts } from "../worker/worker-connection-timeouts.js";
import { NODE_WORKSPACE_GIT_INSPECTION_COMMAND } from "../worker/workspace-git-policy.js";
import { openOwnedGatewayNodeDuplex } from "./node-duplex-invoke.js";
import { prepareNodeInvokeRequest, serializeNodeEvent } from "./node-invoke-request.js";
import type { NodeInvokeParams, NodeInvokeResult } from "./node-invoke.types.js";
import type { NodePairingLeaseResolution } from "./node-registry-pairing.js";
import { NODE_INVOKE_PAIRING_CHANGED_ABORT } from "./node-registry-private-token.js";
import type { NodeInvokeStreamController, PendingInvoke } from "./node-registry.invoke-stream.js";
import {
  normalizeSystemRunInvokeParams,
  resolvePendingSystemRunEvent,
  type NodeSystemRunEvents,
} from "./node-registry.system-run.js";
import {
  createNodeRunnerStatePublisher,
  createNodeRunnerInventoryRecord,
  waitForNodeRunnerAvailability,
  collectNodeRunnerCatalogState,
  isNodeWorkerHostClientId,
  isNodeWorkerSupervisorProofCurrent,
  resolveNodeRunnerInventoryIssue,
  resolveNodeWorkerSupervisorProof,
  type NodeRunnerInventoryRecord,
  type NodeRunnerRegistrySession,
  type NodeRunnerStateChange,
  type NodeRunnerStatePublisher,
  type NodeWorkerBundleStatusObservation,
  type NodeWorkerSupervisorNodeProof,
} from "./node-runner-inventory-runtime.js";
import type { NodeSession } from "./node-session.types.js";
import { MAX_PAYLOAD_BYTES } from "./payload-limits.js";

export type {
  NodeRunnerStateChange,
  NodeWorkerSupervisorNodeProof,
} from "./node-runner-inventory-runtime.js";

type PairingBoundNodeSession = NodeRunnerRegistrySession & { pairingIdentity: string };
type NodeWorkerPrivateCommand = (typeof NODE_WORKER_PRIVATE_COMMANDS)[number];
type NodeWorkerPrivateInvoke = {
  node: NodeWorkerSupervisorNodeProof;
  command: NodeWorkerPrivateCommand;
  params?: unknown;
  timeoutMs?: number;
  workTimeoutMs?: number;
  signal?: AbortSignal;
  idempotencyKey?: string;
  authorizeDispatch?: () => Promise<boolean>;
  isDispatchAuthorized: () => boolean;
  isCompletionAuthorized?: () => boolean;
  onDispatchReady?: (invokeId: string) => void;
  onProgress?: (chunk: string) => void;
  idleTimeoutMs?: number;
};
export type NodeWorkerDuplexChannel = Awaited<ReturnType<typeof openOwnedGatewayNodeDuplex>>;

export type NodeWorkerSupervisorTransport = {
  getCurrentNode(
    nodeId: string,
    reconnect?: { afterConnId?: string; signal: AbortSignal; assertCurrent: () => void },
  ): Promise<NodeWorkerSupervisorNodeProof | undefined>;
  listCurrentNodes(): Promise<readonly NodeWorkerSupervisorNodeProof[]>;
  hasCurrentRunner(nodeId: string): boolean;
  isConnected?(nodeId: string): boolean;
  isHostingDisabled?(nodeId: string): boolean;
  getIssue?(nodeId: string): NodeRunnerInventoryIssue | undefined;
  getBundleStatus?(nodeId: string): NodeWorkerBundleStatusObservation | undefined;
  acceptBundleStatus?(
    node: NodeWorkerSupervisorNodeProof,
    observation: NodeWorkerBundleStatusObservation | undefined,
  ): boolean;
  bindEnvironmentOwnership?(isEnvironmentOwnedNode: (nodeId: string) => boolean): void;
  isCurrent(
    node: NodeWorkerSupervisorNodeProof,
    requireLaunchEligibility?: boolean,
    requiredCommands?: readonly string[],
    requireCapturedExecPolicy?: boolean,
  ): boolean;
  invoke(params: NodeWorkerPrivateInvoke): Promise<NodeInvokeResult>;
  openDuplex?(
    params: Pick<
      NodeWorkerPrivateInvoke,
      "node" | "command" | "params" | "isDispatchAuthorized" | "isCompletionAuthorized"
    > & { signal: AbortSignal; maxMessageBytes: number },
  ): Promise<NodeWorkerDuplexChannel>;
};

type NodeRegistryPrivateContext = {
  getNode: (nodeId: string) => PairingBoundNodeSession | undefined;
  isCommandAllowed: (nodeId: string, command: string) => boolean;
  listCurrentConnected: () => Promise<NodeRunnerRegistrySession[]>;
  getCurrentConnected: (nodeId: string) => Promise<NodeRunnerRegistrySession | undefined>;
  hasCurrentPairingStateResolver: boolean;
  resolvePairingLease: (
    node: PairingBoundNodeSession,
  ) => Promise<NodePairingLeaseResolution<PairingBoundNodeSession>>;
  pendingInvokes: Map<string, PendingInvoke>;
  invokeStreams: NodeInvokeStreamController;
  sendEventToSession: (node: NodeRunnerRegistrySession, event: string, payload: unknown) => boolean;
  setLocalMcpAvailable: (node: NodeRunnerRegistrySession, available: boolean) => void;
  rememberAuthorizedSystemRunEvent: NodeSystemRunEvents["remember"];
  publishActiveNodeContext: () => void;
  closeHostStats: () => Promise<void>;
};

type NodeRegistryPrivateState = {
  context: NodeRegistryPrivateContext;
  catalogRevision: number;
  runnerInventoryByConn: Map<string, NodeRunnerInventoryRecord>;
  bundleStatusByConn: Map<string, NodeWorkerBundleStatusObservation>;
  updateStatusByNode: Map<string, NodeUpdateStatus>;
  isEnvironmentOwnedNode?: (nodeId: string) => boolean;
  runnerState: NodeRunnerStatePublisher;
  generationBoundInvokes: WeakMap<
    PendingInvoke,
    { expectedGeneration: string; controller: AbortController }
  >;
  workerSupervisorTransport: NodeWorkerSupervisorTransport;
};

const NODE_REGISTRY_PRIVATE_STATES = new WeakMap<object, NodeRegistryPrivateState>();

function requireNodeRegistryPrivateState(nodeRegistry: object): NodeRegistryPrivateState {
  const state = NODE_REGISTRY_PRIVATE_STATES.get(nodeRegistry);
  if (!state) {
    throw new Error("node registry private runtime was not initialized");
  }
  return state;
}

function nodeInvokeError(code: string, message: string): NodeInvokeResult {
  return { ok: false, error: { code, message } };
}

async function invokeNodeRegistryCore(
  state: NodeRegistryPrivateState,
  params: NodeInvokeParams,
  allowPrivateCommand: boolean,
  isCompletionAuthorized?: () => boolean,
  workTimeoutMs?: number,
): Promise<NodeInvokeResult> {
  const turnSource = params.turnSource ? { ...params.turnSource } : undefined;
  let timeoutMs = resolveTimerTimeoutMs(
    params.timeoutMs,
    resolveTimeoutMs("gateway.node-registry-private.invoke-node-registry-core", 30_000),
    0,
  );
  const deadlineAtMs =
    params.deadlineAtMs ??
    (Number.isFinite(params.timeoutMs) && timeoutMs > 0
      ? performance.now() + timeoutMs
      : undefined);
  if (isPrivateNodeInvokeCommand(params.command) && !allowPrivateCommand) {
    return nodeInvokeError("INVALID_REQUEST", "private node command is not invocable");
  }
  if (params.signal?.aborted) {
    return nodeInvokeError("ABORTED", "node invoke cancelled");
  }
  let node = state.context.getNode(params.nodeId);
  if (!node) {
    return nodeInvokeError("NOT_CONNECTED", "node not connected");
  }
  if (node.client.invalidated === true) {
    return nodeInvokeError("PAIRING_CHANGED", "node pairing changed before dispatch");
  }
  const expectedPairingGeneration = params.expectedPairingGeneration ?? node.pairingGeneration;
  if (state.context.hasCurrentPairingStateResolver && !expectedPairingGeneration) {
    return nodeInvokeError("PAIRING_CHANGED", "node pairing generation unavailable");
  }
  if (expectedPairingGeneration && node.pairingGeneration !== expectedPairingGeneration) {
    return nodeInvokeError("PAIRING_CHANGED", "node pairing changed before dispatch");
  }
  if (params.expectedConnId && node.connId !== params.expectedConnId) {
    return nodeInvokeError("ROUTE_CHANGED", "node connection changed before dispatch");
  }
  if (expectedPairingGeneration && state.context.hasCurrentPairingStateResolver) {
    const pairingNode = node;
    let resolution:
      | NodePairingLeaseResolution<PairingBoundNodeSession>
      | typeof ABSOLUTE_DEADLINE_EXPIRED;
    try {
      resolution = await awaitWithinDeadline(
        () =>
          racePromiseWithAbortSignal(state.context.resolvePairingLease(pairingNode), params.signal),
        deadlineAtMs,
        () => performance.now(),
      );
    } catch (error) {
      if (params.signal?.aborted) {
        return nodeInvokeError("ABORTED", "node invoke cancelled");
      }
      throw error;
    }
    if (resolution === ABSOLUTE_DEADLINE_EXPIRED) {
      return nodeInvokeError("TIMEOUT", "node invoke timed out");
    }
    if (resolution.status === "unavailable") {
      return nodeInvokeError("UNAVAILABLE", "node pairing state unavailable before dispatch");
    }
    if (resolution.status !== "current") {
      return nodeInvokeError("PAIRING_CHANGED", "node pairing changed before dispatch");
    }
    node = resolution.session;
    if (params.expectedConnId && node.connId !== params.expectedConnId) {
      return nodeInvokeError("ROUTE_CHANGED", "node connection changed before dispatch");
    }
  }
  const requestId = randomUUID();
  const invokeParams = normalizeSystemRunInvokeParams({
    command: params.command,
    params: params.params,
  });
  const { payload, workTimeoutLimit } = prepareNodeInvokeRequest({
    id: requestId,
    nodeId: params.nodeId,
    command: params.command,
    params: "params" in params ? invokeParams : undefined,
    timeoutMs,
    idempotencyKey: params.idempotencyKey,
    sessionKey: params.sessionKey,
  });
  if (
    params.command === NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND &&
    Buffer.byteLength(serializeNodeEvent("node.invoke.request", payload), "utf8") >
      MAX_PAYLOAD_BYTES
  ) {
    return nodeInvokeError("INVALID_REQUEST", "worker launch exceeds the node payload limit");
  }
  const systemRunEvent = resolvePendingSystemRunEvent({
    command: params.command,
    params: invokeParams,
    turnSource,
  });
  const authorizeDispatch = params.authorizeDispatch;
  const closedAuthority = () =>
    nodeInvokeError("APPROVAL_AUTHORITY_CLOSED", "runtime authority closed before node dispatch");
  const checkAuthority = async (
    authorize: () => Promise<boolean>,
    deadline: number | undefined,
  ) => {
    let authorized: boolean | typeof ABSOLUTE_DEADLINE_EXPIRED;
    try {
      authorized = await awaitWithinDeadline(
        () => racePromiseWithAbortSignal(authorize(), params.signal),
        deadline,
        () => performance.now(),
      );
    } catch (error) {
      if (params.signal?.aborted) {
        return nodeInvokeError("ABORTED", "node invoke cancelled");
      }
      throw error;
    }
    if (authorized === ABSOLUTE_DEADLINE_EXPIRED) {
      return nodeInvokeError("TIMEOUT", "node invoke timed out");
    }
    return authorized ? undefined : closedAuthority();
  };
  if (authorizeDispatch) {
    const refusal = await checkAuthority(authorizeDispatch, deadlineAtMs);
    if (refusal) {
      return refusal;
    }
  }
  const dispatchNode = node;
  let source =
    systemRunEvent && params.prepareSystemRunEventSource
      ? await params.prepareSystemRunEventSource(systemRunEvent.sessionKey ?? "node")
      : undefined;
  if (systemRunEvent && source) {
    systemRunEvent.source = source;
  }
  let revalidate: (() => Promise<boolean>) | undefined;
  const dispatch = () =>
    runWithSessionSourceScope(
      params.isDispatchAuthorized,
      async () => {
        systemRunEvent?.source?.expectedTarget.assertCurrent?.();
        if (
          params.isDispatchAuthorized?.((retry) => {
            revalidate = retry;
          }) === false
        ) {
          if (revalidate) {
            return undefined;
          }
          return { result: closedAuthority() };
        }
        if (params.signal?.aborted) {
          return { result: nodeInvokeError("ABORTED", "node invoke cancelled") };
        }
        if (state.context.getNode(params.nodeId) !== dispatchNode) {
          return {
            result: nodeInvokeError("ROUTE_CHANGED", "node connection changed before dispatch"),
          };
        }
        if (
          dispatchNode.client.invalidated === true ||
          (expectedPairingGeneration &&
            dispatchNode.pairingGeneration !== expectedPairingGeneration)
        ) {
          return {
            result: nodeInvokeError("PAIRING_CHANGED", "node pairing changed before dispatch"),
          };
        }
        if (!state.context.isCommandAllowed(params.nodeId, params.command)) {
          return {
            result: nodeInvokeError("POLICY_CHANGED", "node command is no longer allowed"),
          };
        }
        if (deadlineAtMs !== undefined) {
          timeoutMs = Math.max(0, deadlineAtMs - performance.now());
          if (timeoutMs === 0) {
            return { result: nodeInvokeError("TIMEOUT", "node invoke timed out") };
          }
          payload.timeoutMs = Math.min(
            Math.ceil(timeoutMs),
            workTimeoutLimit,
            workTimeoutMs ?? Infinity,
          );
        }
        const result = new Promise<NodeInvokeResult>((resolve, reject) => {
          const pending: PendingInvoke = {
            nodeId: params.nodeId,
            connId: dispatchNode.connId,
            command: params.command,
            systemRunEvent,
            resolve,
            reject,
            nextProgressSeq: 0,
            progressChunks: new Map(),
            nextInputSeq: 0,
            ...(params.onProgress ? { onProgress: params.onProgress } : {}),
            ...(isCompletionAuthorized ? { isCompletionAuthorized } : {}),
          };
          const generationController = params.expectedPairingGeneration
            ? new AbortController()
            : undefined;
          if (params.expectedPairingGeneration && generationController) {
            state.generationBoundInvokes.set(pending, {
              expectedGeneration: params.expectedPairingGeneration,
              controller: generationController,
            });
          }
          const signal = generationController
            ? params.signal
              ? AbortSignal.any([params.signal, generationController.signal])
              : generationController.signal
            : params.signal;
          const idleTimeoutMs = resolveTimerTimeoutMs(params.idleTimeoutMs, 0, 0);
          state.context.invokeStreams.armPending({
            requestId,
            pending,
            timeoutMs,
            deadlineAtMs,
            idleTimeoutMs,
            ...(signal ? { signal } : {}),
          });
        });
        const pendingAtDispatch = state.context.pendingInvokes.get(requestId);
        if (!pendingAtDispatch) {
          return { result };
        }
        const dispatchDeadlineAtMs = pendingAtDispatch.deadlineAtMs;
        const ok = state.context.sendEventToSession(dispatchNode, "node.invoke.request", payload);
        if (!ok) {
          const pending = state.context.pendingInvokes.get(requestId);
          if (pending) {
            state.context.invokeStreams.clearTimers(pending);
            state.context.pendingInvokes.delete(requestId);
            pending.resolve(nodeInvokeError("UNAVAILABLE", "failed to send invoke to node"));
          }
          return { result };
        }
        if (systemRunEvent) {
          state.context.rememberAuthorizedSystemRunEvent({
            nodeId: params.nodeId,
            connId: dispatchNode.connId,
            ...systemRunEvent,
          });
          source = undefined;
        }
        params.onDispatchReady?.(requestId, dispatchDeadlineAtMs);
        return { result };
      },
      { checkAfter: false },
    );
  try {
    let dispatched = await dispatch();
    if (!dispatched && revalidate) {
      const refusal = await checkAuthority(
        revalidate,
        Math.min(
          deadlineAtMs ?? Infinity,
          performance.now() + resolveTimeoutMs("gateway.node-registry-private", 1_000),
        ),
      );
      if (refusal) {
        return refusal;
      }
      revalidate = undefined;
      dispatched = await dispatch();
    }
    return dispatched ? await dispatched.result : closedAuthority();
  } finally {
    source?.release();
  }
}

export function registerNodeRegistryPrivateRuntime(
  nodeRegistry: object,
  context: NodeRegistryPrivateContext,
): void {
  const runnerInventoryByConn = new Map<string, NodeRunnerInventoryRecord>();
  const runnerState = createNodeRunnerStatePublisher(context.getNode, runnerInventoryByConn);
  const state: NodeRegistryPrivateState = {
    context,
    catalogRevision: 0,
    runnerInventoryByConn,
    bundleStatusByConn: new Map(),
    updateStatusByNode: new Map(),
    runnerState,
    generationBoundInvokes: new WeakMap(),
    workerSupervisorTransport: {
      getCurrentNode: async (nodeId, reconnect) => {
        if (reconnect) {
          await waitForNodeRunnerAvailability(
            runnerState,
            state.workerSupervisorTransport,
            nodeId,
            reconnect,
          );
        }
        const node = await context.getCurrentConnected(nodeId);
        return node
          ? resolveNodeWorkerSupervisorProof(node, state.runnerInventoryByConn)
          : undefined;
      },
      listCurrentNodes: async () => {
        const current = await context.listCurrentConnected();
        return current.flatMap((node) => {
          const proof = resolveNodeWorkerSupervisorProof(node, state.runnerInventoryByConn);
          return proof ? [proof] : [];
        });
      },
      hasCurrentRunner: runnerState.hasCurrent,
      isConnected: (nodeId) => {
        const node = context.getNode(nodeId);
        return Boolean(node && node.client.invalidated !== true);
      },
      isHostingDisabled: (nodeId) => {
        const node = context.getNode(nodeId);
        return Boolean(
          node &&
          node.client.invalidated !== true &&
          state.runnerInventoryByConn.get(node.connId)?.workerHost?.enabled === false,
        );
      },
      getIssue: (nodeId) => {
        const node = context.getNode(nodeId);
        return node
          ? resolveNodeRunnerInventoryIssue(node, state.runnerInventoryByConn)
          : undefined;
      },
      getBundleStatus: (nodeId) => {
        const node = context.getNode(nodeId);
        const observation = node ? state.bundleStatusByConn.get(node.connId) : undefined;
        return observation ? structuredClone(observation) : undefined;
      },
      bindEnvironmentOwnership: (isEnvironmentOwnedNode) => {
        state.isEnvironmentOwnedNode = isEnvironmentOwnedNode;
      },
      acceptBundleStatus: (node, observation) => {
        if (
          !isNodeWorkerSupervisorProofCurrent(
            context.getNode(node.nodeId),
            state.runnerInventoryByConn,
            node,
          )
        ) {
          return false;
        }
        const currentNode = state.context.getNode(node.nodeId);
        const currentProof = currentNode
          ? resolveNodeWorkerSupervisorProof(currentNode, state.runnerInventoryByConn)
          : undefined;
        if (
          currentProof?.workerHost.bundleRetention !== NODE_WORKER_BUNDLE_RETENTION_VERSION ||
          currentProof.workerHost.bundleStatus !== NODE_WORKER_BUNDLE_STATUS_VERSION
        ) {
          return false;
        }
        const previous = state.bundleStatusByConn.get(node.connId);
        if (observation) {
          state.bundleStatusByConn.set(node.connId, structuredClone(observation));
        } else {
          state.bundleStatusByConn.delete(node.connId);
        }
        if (!isDeepStrictEqual(previous, observation)) {
          state.catalogRevision++;
          state.runnerState.reconcile(node.nodeId, true);
        }
        return true;
      },
      isCurrent: (
        node,
        requireLaunchEligibility = false,
        requiredCommands = [],
        requireCapturedExecPolicy = false,
      ) =>
        isNodeWorkerSupervisorProofCurrent(
          context.getNode(node.nodeId),
          state.runnerInventoryByConn,
          node,
          {
            launchEligibility: requireLaunchEligibility,
            commands: requiredCommands,
            capturedExecPolicy: requireCapturedExecPolicy,
          },
        ),
      invoke: async (params) => {
        if (!NODE_WORKER_PRIVATE_COMMANDS.includes(params.command)) {
          return nodeInvokeError("INVALID_REQUEST", "private node command is not allowed");
        }
        const rawParams = params.params;
        const isLaunch = params.command === NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND;
        if (isLaunch && isRecord(rawParams) && Object.hasOwn(rawParams, "connectionTimeouts")) {
          return nodeInvokeError("INVALID_REQUEST", "worker connection timeouts are Gateway-owned");
        }
        const withTimeouts =
          isLaunch && params.node.workerHost.connectionTimeouts === true && isRecord(rawParams);
        const invokeParams = withTimeouts
          ? { ...rawParams, connectionTimeouts: readWorkerConnectionTimeouts() }
          : rawParams;
        const isNodeCurrent = () =>
          isNodeWorkerSupervisorProofCurrent(
            context.getNode(params.node.nodeId),
            state.runnerInventoryByConn,
            params.node,
            {
              environmentSession:
                params.command === NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND ||
                params.command === NODE_WORKER_ENVIRONMENT_STOP_COMMAND,
              connectionTimeouts: withTimeouts,
              preparedWorkspace: params.command === NODE_WORKER_WORKSPACE_PREPARE_COMMAND,
              capturedExecPolicy: params.command === NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND,
              sandboxExec: params.command === NODE_WORKER_SANDBOX_EXEC_COMMAND,
              workspaceQuiescence:
                params.command === NODE_WORKER_WORKSPACE_EXEC_COMMAND &&
                isRecord(params.params) &&
                (params.params.quiescence !== undefined ||
                  params.params.nativeProcessOwner === true),
              workspaceGitInspection:
                params.command === NODE_WORKER_WORKSPACE_EXEC_COMMAND &&
                isRecord(params.params) &&
                Array.isArray(params.params.argv) &&
                params.params.argv[0] === NODE_WORKSPACE_GIT_INSPECTION_COMMAND,
              statusWait:
                params.command === NODE_WORKER_SUPERVISOR_STATUS_COMMAND &&
                typeof params.params === "object" &&
                params.params !== null &&
                "waitMs" in params.params,
            },
          );
        const isProofCurrent = Object.assign(
          () => params.isDispatchAuthorized() && isNodeCurrent(),
          params.isDispatchAuthorized,
        );
        const completionAuthority = params.isCompletionAuthorized;
        const isCompletionCurrent = completionAuthority
          ? () => completionAuthority() && isNodeCurrent()
          : isProofCurrent;
        if (!isNodeCurrent()) {
          return nodeInvokeError(
            "PRIVATE_DIALECT_UNAVAILABLE",
            "node worker supervisor dialect is unavailable",
          );
        }
        return await invokeNodeRegistryCore(
          state,
          {
            nodeId: params.node.nodeId,
            expectedConnId: params.node.connId,
            expectedPairingGeneration: params.node.pairingGeneration,
            command: params.command,
            ...(invokeParams !== undefined ? { params: invokeParams } : {}),
            ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
            ...(params.signal ? { signal: params.signal } : {}),
            ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
            ...(params.authorizeDispatch ? { authorizeDispatch: params.authorizeDispatch } : {}),
            isDispatchAuthorized: isProofCurrent,
            ...(params.onDispatchReady ? { onDispatchReady: params.onDispatchReady } : {}),
            ...(params.onProgress ? { onProgress: params.onProgress } : {}),
            ...(params.idleTimeoutMs ? { idleTimeoutMs: params.idleTimeoutMs } : {}),
          },
          true,
          isCompletionCurrent,
          params.workTimeoutMs,
        );
      },
      openDuplex: async ({ signal, maxMessageBytes, ...params }) =>
        await openOwnedGatewayNodeDuplex({
          params: { nodeId: params.node.nodeId, command: params.command, maxMessageBytes },
          signal,
          assertCurrent: () => {
            if (!params.isDispatchAuthorized()) {
              throw new Error("Node worker duplex authority closed. Open a new channel.");
            }
          },
          sendInvokeInput: (invokeId, frame) => context.invokeStreams.sendInput(invokeId, frame),
          invokeNode: async (_request, stream, invokeSignal) => {
            const result = await state.workerSupervisorTransport.invoke({
              ...params,
              timeoutMs: 0,
              ...(invokeSignal ? { signal: invokeSignal } : {}),
              ...(stream
                ? {
                    onProgress: stream.onProgress,
                    onDispatchReady: stream.onDispatchReady,
                    idleTimeoutMs: stream.idleTimeoutMs,
                  }
                : {}),
            });
            if (!result.ok) {
              throw new Error(
                `node command failed (${result.error?.code ?? "UNAVAILABLE"}): ${result.error?.message ?? "no detail"}`,
              );
            }
            return result;
          },
        }),
    },
  };
  NODE_REGISTRY_PRIVATE_STATES.set(nodeRegistry, state);
}

export function createNodeRegistryRuntime<TRegistry extends object>(create: () => TRegistry) {
  const nodeRegistry = create();
  const state = requireNodeRegistryPrivateState(nodeRegistry);
  return {
    nodeRegistry,
    nodeWorkerSupervisorTransport: state.workerSupervisorTransport,
    closeHostStats: state.context.closeHostStats,
  };
}

export function getNodeWorkerSupervisorTransport(
  nodeRegistry: object,
): NodeWorkerSupervisorTransport {
  return requireNodeRegistryPrivateState(nodeRegistry).workerSupervisorTransport;
}

export function setNodeRunnerStateChangedListener(
  nodeRegistry: object,
  listener: (nodeId: string, change: NodeRunnerStateChange) => void,
): void {
  requireNodeRegistryPrivateState(nodeRegistry).runnerState.setListener(listener);
}

export function invalidateNodeCatalog(registry: object): void {
  requireNodeRegistryPrivateState(registry).catalogRevision++;
}

export function readNodeCatalogRevision(registry: object): number {
  return requireNodeRegistryPrivateState(registry).catalogRevision;
}

export function waitForNodeWorkerSupervisor(
  nodeRegistry: object,
  nodeId: string,
  options: Parameters<typeof waitForNodeRunnerAvailability>[3],
): Promise<void> {
  const state = requireNodeRegistryPrivateState(nodeRegistry);
  return waitForNodeRunnerAvailability(
    state.runnerState,
    state.workerSupervisorTransport,
    nodeId,
    options,
  );
}

export function reconcileNodeRunnerAvailability(nodeRegistry: object, nodeId: string): void {
  requireNodeRegistryPrivateState(nodeRegistry).runnerState.reconcile(nodeId, false);
}

export function invokePublicNodeRegistry(nodeRegistry: object, params: NodeInvokeParams) {
  return invokeNodeRegistryCore(requireNodeRegistryPrivateState(nodeRegistry), params, false);
}

/** The node must offer updates itself, and `gateway.nodes.commands.deny` must not block them. */
export function canRequestNodeUpdate(
  nodeRegistry: object,
  node: Pick<NodeSession, "nodeId" | "sessionCommandsCeiling">,
): boolean {
  return (
    node.sessionCommandsCeiling?.includes(NODE_UPDATE_COMMAND) === true &&
    requireNodeRegistryPrivateState(nodeRegistry).context.isCommandAllowed(
      node.nodeId,
      NODE_UPDATE_COMMAND,
    )
  );
}

/** The caller owns authority and support checks; every other route refuses this command. */
export function invokeNodeUpdate(
  nodeRegistry: object,
  params: Pick<NodeInvokeParams, "nodeId" | "expectedConnId" | "params" | "timeoutMs">,
) {
  return invokeNodeRegistryCore(
    requireNodeRegistryPrivateState(nodeRegistry),
    { ...params, command: NODE_UPDATE_COMMAND },
    true,
  );
}

export function readNodeUpdateStatus(
  nodeRegistry: object,
  nodeId: string,
): NodeUpdateStatus | undefined {
  return NODE_REGISTRY_PRIVATE_STATES.get(nodeRegistry)?.updateStatusByNode.get(nodeId);
}

export function setNodeUpdateStatus(
  nodeRegistry: object,
  nodeId: string,
  status: NodeUpdateStatus | undefined,
): void {
  const state = NODE_REGISTRY_PRIVATE_STATES.get(nodeRegistry);
  if (!state) {
    return;
  }
  if (status) {
    state.updateStatusByNode.set(nodeId, status);
  } else {
    state.updateStatusByNode.delete(nodeId);
  }
  state.catalogRevision++;
}

/**
 * A node process with an unfinished request reports it again after connecting. A restart is
 * judged by version here because an older launcher cannot tell the new process its result.
 */
export function settleNodeUpdateOnConnect(
  nodeRegistry: object,
  nodeId: string,
  version: string | undefined,
): void {
  const status = readNodeUpdateStatus(nodeRegistry, nodeId);
  if (!status) {
    return;
  }
  const { requestId, phase, targetVersion } = status;
  const reached = (compareOpenClawVersions(version, targetVersion) ?? -1) >= 0;
  if (phase === "restarting") {
    setNodeUpdateStatus(nodeRegistry, nodeId, {
      requestId,
      targetVersion,
      ...(reached
        ? { phase: "done" as const }
        : {
            phase: "failed" as const,
            reason: `The node reconnected on ${version ?? "an unknown version"} instead of ${targetVersion ?? "the new version"}.`,
          }),
    });
  } else if (phase === "failed" ? reached : phase !== "done" || version !== targetVersion) {
    setNodeUpdateStatus(nodeRegistry, nodeId, undefined);
  }
}

export function invokeLifecycleNodeRegistry(
  nodeRegistry: object,
  params: NodeInvokeParams & { isDispatchAuthorized: () => boolean },
): Promise<NodeInvokeResult> {
  return invokeNodeRegistryCore(
    requireNodeRegistryPrivateState(nodeRegistry),
    params,
    false,
    params.isDispatchAuthorized,
  );
}

export function updateNodeRunnerInventory(params: {
  registry: object;
  nodeId: string;
  connId: string | undefined;
  declaration: NodeRunnerInventoryDeclaration;
}): { changed: boolean } | null {
  const state = NODE_REGISTRY_PRIVATE_STATES.get(params.registry);
  if (!state) {
    return null;
  }
  const node = state.context.getNode(params.nodeId);
  const publishesRunnerDialect = params.declaration.protocolFeatures.length === 1;
  if (
    !node ||
    node.client.invalidated === true ||
    node.connId !== params.connId ||
    !isNodeWorkerHostClientId(node.clientId) ||
    node.clientMode !== "node"
  ) {
    return null;
  }
  const previous = state.runnerInventoryByConn.get(node.connId);
  if (!publishesRunnerDialect) {
    state.context.setLocalMcpAvailable(node, false);
    const inventoryChanged = state.runnerInventoryByConn.delete(node.connId);
    const statusChanged = state.bundleStatusByConn.delete(node.connId);
    const changed = inventoryChanged || statusChanged;
    if (changed) {
      state.catalogRevision++;
      state.context.publishActiveNodeContext();
      state.runnerState.reconcile(node.nodeId, true);
    }
    return { changed };
  }
  const next = createNodeRunnerInventoryRecord(node, node.clientId, params.declaration);
  const statusCleared =
    next.workerHost?.enabled !== true ||
    next.workerHost.bundleRetention === undefined ||
    next.workerHost.bundleStatus === undefined
      ? state.bundleStatusByConn.delete(node.connId)
      : false;
  const changed =
    !previous ||
    previous.pairingGeneration !== next.pairingGeneration ||
    !sameWorkerProtocolFeatures(previous.protocolFeatures, next.protocolFeatures) ||
    !isDeepStrictEqual(previous.workerHost, next.workerHost) ||
    statusCleared;
  if (changed) {
    state.catalogRevision++;
    state.runnerInventoryByConn.set(node.connId, next);
    state.context.setLocalMcpAvailable(
      node,
      Boolean(node.pairingGeneration && next.workerHost?.enabled && next.workerHost.localMcp),
    );
    state.context.publishActiveNodeContext();
    state.runnerState.reconcile(node.nodeId, true);
  }
  return { changed };
}

export function forgetNodeRunnerInventory(nodeRegistry: object, connId: string): void {
  const state = NODE_REGISTRY_PRIVATE_STATES.get(nodeRegistry);
  const declaration = state?.runnerInventoryByConn.get(connId);
  if (!state || !declaration || !state.runnerInventoryByConn.delete(connId)) {
    return;
  }
  state.bundleStatusByConn.delete(connId);
  state.catalogRevision++;
  state.runnerState.reconcile(declaration.nodeId, true);
}

export function collectNodeCatalogRuntimeState(
  registry: object,
  connectedNodes: ReadonlyArray<
    Pick<NodeRunnerRegistrySession, "nodeId" | "connId" | "pairingGeneration">
  >,
  requireWorkerExecution = false,
) {
  const state = NODE_REGISTRY_PRIVATE_STATES.get(registry);
  return collectNodeRunnerCatalogState({
    connectedNodes,
    requireWorkerExecution,
    state: state && {
      getNode: state.context.getNode,
      runnerInventoryByConn: state.runnerInventoryByConn,
      bundleStatusByConn: state.bundleStatusByConn,
      isEnvironmentOwnedNode: state.isEnvironmentOwnedNode,
    },
  });
}

export function isNodeRegistryPendingInvokeConnectionActive(params: {
  registry: object;
  pending: PendingInvoke;
  currentNode: NodeRunnerRegistrySession | undefined;
}): boolean {
  const state = NODE_REGISTRY_PRIVATE_STATES.get(params.registry);
  const binding = state?.generationBoundInvokes.get(params.pending);
  return (
    params.currentNode?.connId === params.pending.connId &&
    (!binding || params.currentNode.pairingGeneration === binding.expectedGeneration)
  );
}

export function settleNodeRegistryPairingGenerationChange(params: {
  registry: object;
  nodeId: string;
  connId: string;
  nextPairingGeneration: string;
}): void {
  const state = NODE_REGISTRY_PRIVATE_STATES.get(params.registry);
  if (!state) {
    return;
  }
  const inventoryChanged = state.runnerInventoryByConn.delete(params.connId);
  const statusChanged = state.bundleStatusByConn.delete(params.connId);
  if (inventoryChanged || statusChanged) {
    state.catalogRevision++;
    state.runnerState.reconcile(params.nodeId, true);
  }
  for (const pending of state.context.pendingInvokes.values()) {
    const binding = state.generationBoundInvokes.get(pending);
    if (
      pending.nodeId !== params.nodeId ||
      pending.connId !== params.connId ||
      !binding ||
      binding.expectedGeneration === params.nextPairingGeneration
    ) {
      continue;
    }
    binding.controller.abort(NODE_INVOKE_PAIRING_CHANGED_ABORT);
  }
}
