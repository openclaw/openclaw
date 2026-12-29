import {
  WORKER_EXECUTION_AUTHORITY_PROTOCOL_FEATURE,
  WORKER_EXECUTION_CONTEXT_PROTOCOL_FEATURE,
  WORKER_REQUESTER_PROCESS_STOP_PROTOCOL_FEATURE,
  type WorkerAdmissionHandshake,
} from "../../../packages/gateway-protocol/src/schema/worker-admission.js";
import { WORKER_EXEC_APPROVAL_PROTOCOL_FEATURE } from "../../../packages/gateway-protocol/src/schema/worker-exec-approval.js";
import { WORKER_GATEWAY_TOOLS_PROTOCOL_FEATURE } from "../../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import type { WorkerProfile, WorkerSshEndpoint } from "../../plugins/types.js";
import type { OpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import type { WorkerDispatchEnvironmentService } from "./placement-dispatch-failure.js";
import type { createWorkerPlacementDispatchService } from "./placement-dispatch.js";
import type {
  createWorkerSessionPlacementStore,
  WorkerSessionPlacementRecord,
} from "./placement-store.js";
import { seedAttachedPlacementEnvironment } from "./placement-test-fixtures.js";
import { deriveEnvironmentIntent } from "./service-contract.js";

type WorkerDispatchRequest = Parameters<
  ReturnType<typeof createWorkerPlacementDispatchService>["dispatch"]
>[0];
export type PlacementStore = ReturnType<typeof createWorkerSessionPlacementStore>;
type DispatchEnvironmentRecord = Awaited<
  ReturnType<WorkerDispatchEnvironmentService["createWithRequest"]>
>;
export type DispatchStage =
  | "barrier"
  | "workspace"
  | "preflight"
  | "create"
  | "sync"
  | "attach"
  | "tunnel:attached"
  | "activation";

export const BUNDLE_HASH = "a".repeat(64);
export const MANIFEST_REF = `sha256:${"b".repeat(64)}`;
export const REQUEST: WorkerDispatchRequest = {
  sessionId: "session-1",
  sessionKey: "agent:main:session-1",
  agentId: "main",
  profileId: "development",
  executionMode: "worker-turn",
};

export async function seedProvisioningPlacement(
  store: PlacementStore,
  environmentId: string,
  executionMode: WorkerDispatchRequest["executionMode"] = REQUEST.executionMode,
): Promise<WorkerSessionPlacementRecord> {
  const requested = await store.startDispatch({ ...REQUEST, executionMode });
  return store.transition({
    sessionId: REQUEST.sessionId,
    from: "requested",
    to: "provisioning",
    expectedGeneration: requested.generation,
    patch: { environmentId },
  });
}

async function seedSyncingPlacement(
  store: PlacementStore,
  environmentId: string,
  executionMode: WorkerDispatchRequest["executionMode"] = REQUEST.executionMode,
): Promise<WorkerSessionPlacementRecord> {
  let current = await seedProvisioningPlacement(store, environmentId, executionMode);
  current = await store.transition({
    sessionId: REQUEST.sessionId,
    from: "provisioning",
    to: "syncing",
    expectedGeneration: current.generation,
    patch: { workerBundleHash: BUNDLE_HASH },
  });
  return current;
}

export async function seedStartingPlacement(
  store: PlacementStore,
  environmentId: string,
  executionMode: WorkerDispatchRequest["executionMode"] = REQUEST.executionMode,
): Promise<WorkerSessionPlacementRecord> {
  let current = await seedSyncingPlacement(store, environmentId, executionMode);
  current = await store.transition({
    sessionId: REQUEST.sessionId,
    from: "syncing",
    to: "starting",
    expectedGeneration: current.generation,
    patch: {
      workspaceBaseManifestRef: MANIFEST_REF,
      remoteWorkspaceDir: "/worker/workspace",
    },
  });
  return current;
}

export async function seedActivePlacement(
  store: PlacementStore,
  params: {
    environmentId: string;
    ownerEpoch: number;
    executionMode?: WorkerDispatchRequest["executionMode"];
  },
): Promise<WorkerSessionPlacementRecord> {
  const current = await seedStartingPlacement(store, params.environmentId, params.executionMode);
  return store.transition({
    sessionId: REQUEST.sessionId,
    from: "starting",
    to: "active",
    expectedGeneration: current.generation,
    patch: { activeOwnerEpoch: params.ownerEpoch },
  });
}

export function seedAttachedActivePlacement(
  database: OpenClawStateDatabase,
  store: PlacementStore,
  params: Parameters<typeof seedActivePlacement>[1],
) {
  const { environmentId, ownerEpoch } = params;
  seedAttachedPlacementEnvironment(database, {
    environmentId,
    sessionId: REQUEST.sessionId,
    ownerEpoch,
  });
  return seedActivePlacement(store, params);
}

export function createDispatchEnvironmentFixtures(generation = 1) {
  const environmentId = deriveEnvironmentIntent(
    `session-dispatch:${REQUEST.sessionId}:${generation}`,
  ).environmentId;
  const profileSnapshot: WorkerProfile = { settings: { region: "test" } };
  const bootstrapReceipt: WorkerAdmissionHandshake = {
    bundleHash: BUNDLE_HASH,
    openclawVersion: "2026.7.2",
    protocolFeatures: [
      WORKER_EXECUTION_CONTEXT_PROTOCOL_FEATURE,
      WORKER_EXECUTION_AUTHORITY_PROTOCOL_FEATURE,
      WORKER_REQUESTER_PROCESS_STOP_PROTOCOL_FEATURE,
      WORKER_GATEWAY_TOOLS_PROTOCOL_FEATURE,
      WORKER_EXEC_APPROVAL_PROTOCOL_FEATURE,
    ],
  };
  const sshEndpoint: WorkerSshEndpoint = {
    host: "worker.example.test",
    port: 22,
    user: "worker",
    hostKey: [["ssh", "ed25519"].join("-"), "AAAA"].join(" "),
    keyRef: { source: "file", provider: "worker-keys", id: "/key" },
  };
  const environmentBase = {
    environmentId,
    providerId: "fake",
    profileId: "development",
    profileSnapshot,
    provisionOperationId: `provision:${environmentId}`,
    resourceReceipt: null,
    retention: null,
    nodeSetupId: null,
    nodeDeviceId: null,
    sharedHost: false,
    bootstrapReceipt,
    teardownTerminalState: null,
    lastError: null,
    createdAtMs: 1,
    updatedAtMs: 1,
    stateChangedAtMs: 1,
    idleSinceAtMs: null,
    lastActivatedAtMs: null,
    preparation: null,
    destroyRequestedAtMs: null,
    leaseId: `lease:${environmentId}`,
    sshEndpoint,
    desktop: null,
    desktopAvailable: false,
    desktopApps: [],
  };
  const ready = {
    ...environmentBase,
    state: "ready",
    ownerEpoch: 1,
    attachedSessionIds: [],
    tunnelStatus: "connected",
  } satisfies DispatchEnvironmentRecord;
  const attached = {
    ...environmentBase,
    state: "attached",
    ownerEpoch: 2,
    attachedSessionIds: [REQUEST.sessionId],
    tunnelStatus: "connected",
  } satisfies DispatchEnvironmentRecord;
  const destroyedEnvironment = (ownerEpoch: number): DispatchEnvironmentRecord => ({
    ...environmentBase,
    state: "destroyed",
    ownerEpoch,
    attachedSessionIds: [],
    tunnelStatus: "stopped",
  });
  return { attached, destroyedEnvironment, environmentId, ready };
}
