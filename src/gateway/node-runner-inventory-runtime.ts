import { GATEWAY_CLIENT_IDS } from "../../packages/gateway-protocol/src/client-info.js";
import { WORKER_REQUESTER_PROCESS_STOP_PROTOCOL_FEATURE } from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import { availableWorkerSlots } from "../../packages/gateway-protocol/src/worker-capacity.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import {
  createNodeRunnerInventoryIssueError,
  NODE_RUNNER_UPDATE_REQUIRED_ISSUE,
  NODE_WORKER_ENVIRONMENT_SESSION_VERSION,
  NODE_WORKER_STATUS_WAIT_VERSION,
  NODE_WORKER_PREPARED_WORKSPACE_VERSION,
  NODE_WORKER_SANDBOX_EXEC_VERSION,
  NODE_WORKER_WORKSPACE_QUIESCENCE_VERSION,
  NODE_WORKSPACE_GIT_INSPECTION_VERSION,
  NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE,
  resolveNodeSandboxExecIssue,
  resolveNodeWorkerExecutionIssue,
  type NodeRunnerInventoryIssue,
  type NodeRunnerInventoryDeclaration,
  type NodeWorkerHostDeclaration,
  type NodeWorkerCapacitySnapshot,
} from "../infra/node-runner-inventory.js";
import { createDeferredCore } from "../shared/deferred.js";
import type { NodeWorkerBundleStatus } from "../shared/node-list-types.js";

type NodeWorkerHostClientId =
  | typeof GATEWAY_CLIENT_IDS.NODE_HOST
  | typeof GATEWAY_CLIENT_IDS.MACOS_APP;

export function isNodeWorkerHostClientId(
  clientId: string | undefined,
): clientId is NodeWorkerHostClientId {
  return clientId === GATEWAY_CLIENT_IDS.NODE_HOST || clientId === GATEWAY_CLIENT_IDS.MACOS_APP;
}

export type NodeWorkerBundleStatusObservation = {
  bundleHash: string;
  protocolFeatures?: readonly string[];
  status: NodeWorkerBundleStatus;
};

export type NodeRunnerRegistrySession = {
  nodeId: string;
  connId: string;
  pairingIdentity?: string;
  pairingGeneration?: string;
  client: { invalidated?: boolean };
  clientId?: string;
  clientMode?: string;
  commands: string[];
};

export type NodeWorkerSupervisorNodeProof = {
  nodeId: string;
  connId: string;
  pairingIdentity: string;
  pairingGeneration: string;
  clientId: NodeWorkerHostClientId;
  clientMode: "node";
  protocolFeature: typeof NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE;
  workerHost: Extract<NodeWorkerHostDeclaration, { enabled: true }>;
  commands: readonly string[];
};

export type NodeRunnerInventoryRecord = Omit<
  NodeWorkerSupervisorNodeProof,
  "commands" | "pairingGeneration" | "protocolFeature" | "workerHost"
> & {
  pairingGeneration?: string;
  protocolFeatures: readonly string[];
  workerHost?: NodeWorkerHostDeclaration;
};

export function createNodeRunnerInventoryRecord(
  node: NodeRunnerRegistrySession & { pairingIdentity: string },
  clientId: NodeWorkerHostClientId,
  declaration: NodeRunnerInventoryDeclaration,
): NodeRunnerInventoryRecord {
  const workerHost = "workerHost" in declaration ? declaration.workerHost : undefined;
  return {
    nodeId: node.nodeId,
    connId: node.connId,
    pairingIdentity: node.pairingIdentity,
    ...(node.pairingGeneration ? { pairingGeneration: node.pairingGeneration } : {}),
    clientId,
    clientMode: "node",
    protocolFeatures: [...declaration.protocolFeatures],
    ...(workerHost ? { workerHost: structuredClone(workerHost) } : {}),
  };
}

export type NodeRunnerStateChange = {
  inventoryChanged: boolean;
  availabilityChanged: boolean;
};

export function createNodeRunnerStatePublisher(
  getNode: (nodeId: string) => NodeRunnerRegistrySession | undefined,
  runnerInventoryByConn: ReadonlyMap<string, NodeRunnerInventoryRecord>,
) {
  const availableNodeIds = new Set<string>();
  const observers = new Map<string, Set<() => void>>();
  let listener = (_nodeId: string, _change: NodeRunnerStateChange) => {};
  const hasCurrent = (nodeId: string) => {
    const node = getNode(nodeId);
    return Boolean(
      node &&
      node.client.invalidated !== true &&
      resolveNodeWorkerSupervisorState(node, runnerInventoryByConn),
    );
  };
  return {
    hasCurrent,
    reconcile: (nodeId: string, inventoryChanged: boolean) => {
      const available = hasCurrent(nodeId);
      const availabilityChanged = availableNodeIds.has(nodeId) !== available;
      if (available) {
        availableNodeIds.add(nodeId);
      } else {
        availableNodeIds.delete(nodeId);
      }
      if (inventoryChanged || availabilityChanged) {
        for (const notify of observers.get(nodeId) ?? []) {
          notify();
        }
        listener(nodeId, { inventoryChanged, availabilityChanged });
      }
    },
    setListener: (next: typeof listener) => {
      listener = next;
    },
    subscribe: (nodeId: string, notify: () => void) => {
      const listeners = observers.get(nodeId) ?? new Set();
      listeners.add(notify);
      observers.set(nodeId, listeners);
      return () => {
        listeners.delete(notify);
        if (listeners.size === 0) {
          observers.delete(nodeId);
        }
      };
    },
  };
}

export type NodeRunnerStatePublisher = ReturnType<typeof createNodeRunnerStatePublisher>;

export async function waitForNodeRunnerAvailability(
  publisher: NodeRunnerStatePublisher,
  transport: {
    getCurrentNode: (nodeId: string) => Promise<NodeWorkerSupervisorNodeProof | undefined>;
    isCurrent: (node: NodeWorkerSupervisorNodeProof) => boolean;
    getIssue?: (nodeId: string) => NodeRunnerInventoryIssue | undefined;
    isHostingDisabled?: (nodeId: string) => boolean;
  },
  nodeId: string,
  options: {
    signal: AbortSignal;
    assertCurrent: () => void;
    afterConnId?: string;
    endWhenHostingDisabled?: boolean;
  },
): Promise<void> {
  let changed = createDeferredCore();
  const unsubscribe = publisher.subscribe(nodeId, () => changed.resolve());
  const assertCurrent = () => {
    options.signal.throwIfAborted();
    options.assertCurrent();
  };
  try {
    for (;;) {
      assertCurrent();
      const node = await racePromiseWithAbortSignal(
        transport.getCurrentNode(nodeId),
        options.signal,
      );
      assertCurrent();
      if (node && node.connId !== options.afterConnId && transport.isCurrent(node)) {
        return;
      }
      const issue = transport.getIssue?.(nodeId);
      if (issue) {
        throw createNodeRunnerInventoryIssueError(nodeId, issue);
      }
      if (options.endWhenHostingDisabled && transport.isHostingDisabled?.(nodeId)) {
        return;
      }
      await racePromiseWithAbortSignal(changed.promise, options.signal);
      changed = createDeferredCore();
    }
  } finally {
    unsubscribe();
  }
}

export function collectNodeRunnerCatalogState(params: {
  connectedNodes: ReadonlyArray<
    Pick<NodeRunnerRegistrySession, "nodeId" | "connId" | "pairingGeneration">
  >;
  requireWorkerExecution: boolean;
  state?: {
    getNode: (nodeId: string) => NodeRunnerRegistrySession | undefined;
    runnerInventoryByConn: ReadonlyMap<string, NodeRunnerInventoryRecord>;
    bundleStatusByConn: ReadonlyMap<string, NodeWorkerBundleStatusObservation>;
    isEnvironmentOwnedNode?: (nodeId: string) => boolean;
  };
}) {
  const sessionHostNodeIds = new Set<string>();
  const deviceFolderNodeIds = new Set<string>();
  const requesterProcessStopByNodeId = new Map<string, boolean>();
  const issuesByNodeId = new Map<string, NodeRunnerInventoryIssue[]>();
  const workerSlotsByNodeId = new Map<string, NodeWorkerCapacitySnapshot>();
  const workerBundleByNodeId = new Map<string, NodeWorkerBundleStatus>();
  const { state } = params;
  for (const node of params.connectedNodes) {
    const current = state?.getNode(node.nodeId);
    if (!state || !current || current.connId !== node.connId) {
      continue;
    }
    const proof = resolveNodeWorkerSupervisorState(current, state.runnerInventoryByConn);
    if (proof && proof.pairingGeneration === node.pairingGeneration) {
      sessionHostNodeIds.add(node.nodeId);
      const installed = state.bundleStatusByConn.get(node.connId);
      requesterProcessStopByNodeId.set(
        node.nodeId,
        proof.workerHost.requesterProcessStop === 1 &&
          (installed
            ? installed.status.status === "installed" &&
              installed.protocolFeatures?.includes(
                WORKER_REQUESTER_PROCESS_STOP_PROTOCOL_FEATURE,
              ) === true
            : state.isEnvironmentOwnedNode?.(node.nodeId) === false),
      );
      if (proof.workerHost.deviceFolders === true) {
        deviceFolderNodeIds.add(node.nodeId);
      }
    }
    const issue =
      resolveNodeRunnerInventoryIssue(current, state.runnerInventoryByConn) ??
      (params.requireWorkerExecution && proof?.workerHost.enabled
        ? resolveNodeSandboxExecIssue(proof.workerHost)
        : undefined);
    if (issue) {
      issuesByNodeId.set(node.nodeId, [issue]);
    }
    if (proof) {
      workerSlotsByNodeId.set(node.nodeId, proof.workerHost.capacity);
    }
    const observation = state.bundleStatusByConn.get(node.connId);
    if (observation) {
      workerBundleByNodeId.set(node.nodeId, observation.status);
    }
  }
  return {
    sessionHostNodeIds,
    deviceFolderNodeIds,
    requesterProcessStopByNodeId,
    issuesByNodeId,
    workerSlotsByNodeId,
    workerBundleByNodeId,
  };
}

export function resolveNodeWorkerSupervisorProof(
  node: NodeRunnerRegistrySession,
  runnerInventoryByConn: ReadonlyMap<string, NodeRunnerInventoryRecord>,
): NodeWorkerSupervisorNodeProof | undefined {
  const current = resolveNodeWorkerSupervisorState(node, runnerInventoryByConn);
  return current
    ? {
        ...current,
        workerHost: structuredClone(current.workerHost),
        commands: [...current.commands],
      }
    : undefined;
}

function resolveNodeWorkerSupervisorState(
  node: NodeRunnerRegistrySession,
  runnerInventoryByConn: ReadonlyMap<string, NodeRunnerInventoryRecord>,
): NodeWorkerSupervisorNodeProof | undefined {
  const declaration = runnerInventoryByConn.get(node.connId);
  if (
    !declaration ||
    !node.pairingIdentity ||
    !node.pairingGeneration ||
    !isNodeWorkerHostClientId(node.clientId) ||
    node.clientMode !== "node" ||
    declaration.nodeId !== node.nodeId ||
    declaration.pairingIdentity !== node.pairingIdentity ||
    declaration.pairingGeneration !== node.pairingGeneration ||
    declaration.clientId !== node.clientId ||
    declaration.clientMode !== node.clientMode ||
    !declaration.protocolFeatures.includes(NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE) ||
    declaration.workerHost?.enabled !== true
  ) {
    return undefined;
  }
  return {
    nodeId: node.nodeId,
    connId: node.connId,
    pairingIdentity: node.pairingIdentity,
    pairingGeneration: node.pairingGeneration,
    clientId: node.clientId,
    clientMode: "node",
    protocolFeature: NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE,
    workerHost: declaration.workerHost,
    commands: node.commands,
  };
}

export function resolveNodeRunnerInventoryIssue(
  node: NodeRunnerRegistrySession,
  runnerInventoryByConn: ReadonlyMap<string, NodeRunnerInventoryRecord>,
): NodeRunnerInventoryIssue | undefined {
  const declaration = runnerInventoryByConn.get(node.connId);
  if (
    !declaration ||
    node.client.invalidated === true ||
    declaration.nodeId !== node.nodeId ||
    declaration.pairingIdentity !== node.pairingIdentity ||
    declaration.pairingGeneration === undefined ||
    declaration.pairingGeneration !== node.pairingGeneration ||
    !isNodeWorkerHostClientId(node.clientId) ||
    declaration.clientId !== node.clientId ||
    node.clientMode !== "node" ||
    declaration.clientMode !== "node" ||
    declaration.protocolFeatures.length !== 1
  ) {
    return undefined;
  }
  if (declaration.protocolFeatures[0] !== NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE) {
    return NODE_RUNNER_UPDATE_REQUIRED_ISSUE;
  }
  return declaration.workerHost?.enabled === false && declaration.workerHost.reason
    ? { code: "worker-host-unavailable", message: declaration.workerHost.reason }
    : undefined;
}

export function isNodeWorkerSupervisorProofCurrent(
  node: NodeRunnerRegistrySession | undefined,
  runnerInventoryByConn: ReadonlyMap<string, NodeRunnerInventoryRecord>,
  proof: NodeWorkerSupervisorNodeProof,
  requirements: {
    launchEligibility?: boolean;
    commands?: readonly string[];
    environmentSession?: boolean;
    statusWait?: boolean;
    connectionTimeouts?: boolean;
    preparedWorkspace?: boolean;
    capturedExecPolicy?: boolean;
    sandboxExec?: boolean;
    workspaceQuiescence?: boolean;
    workspaceGitInspection?: boolean;
  } = {},
): boolean {
  if (!node || node.client.invalidated === true || node.connId !== proof.connId) {
    return false;
  }
  const current = resolveNodeWorkerSupervisorState(node, runnerInventoryByConn);
  return (
    current?.pairingIdentity === proof.pairingIdentity &&
    current.pairingGeneration === proof.pairingGeneration &&
    current.clientId === proof.clientId &&
    current.clientMode === proof.clientMode &&
    current.protocolFeature === proof.protocolFeature &&
    (!requirements.launchEligibility || availableWorkerSlots(current.workerHost.capacity) > 0) &&
    (!requirements.environmentSession ||
      current.workerHost.environmentSession === NODE_WORKER_ENVIRONMENT_SESSION_VERSION) &&
    (!requirements.connectionTimeouts || current.workerHost.connectionTimeouts === true) &&
    (!requirements.statusWait ||
      current.workerHost.statusWait === NODE_WORKER_STATUS_WAIT_VERSION) &&
    (!requirements.preparedWorkspace ||
      current.workerHost.preparedWorkspace === NODE_WORKER_PREPARED_WORKSPACE_VERSION) &&
    (!requirements.capturedExecPolicy || !resolveNodeWorkerExecutionIssue(current.workerHost)) &&
    (!requirements.sandboxExec ||
      current.workerHost.sandboxExec === NODE_WORKER_SANDBOX_EXEC_VERSION) &&
    (!requirements.workspaceQuiescence ||
      current.workerHost.workspaceQuiescence === NODE_WORKER_WORKSPACE_QUIESCENCE_VERSION) &&
    (!requirements.workspaceGitInspection ||
      current.workerHost.workspaceGitInspection === NODE_WORKSPACE_GIT_INSPECTION_VERSION) &&
    (requirements.commands ?? []).every((command) => current.commands.includes(command))
  );
}
