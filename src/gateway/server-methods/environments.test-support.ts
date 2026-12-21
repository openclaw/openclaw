import { expectDefined } from "@openclaw/normalization-core";
import { vi } from "vitest";
import { prepareDevicePairingBinding } from "../../infra/device-pairing-binding.js";
import type {
  DevicePairingBinding,
  DevicePairingNodeSnapshot,
} from "../../infra/device-pairing-read.types.js";
import type { PairedDevice, PairedDeviceNodeSurface } from "../../infra/device-pairing.types.js";
import type { collectNodeCatalogRuntimeState } from "../node-registry-private.js";
import { NodeRegistry } from "../node-registry.js";
import { gatewayHandlerRequest } from "../request-frame.test-support.js";
import type {
  WorkerEnvironmentServiceContract,
  WorkerEnvironmentServiceRecord,
} from "../worker-environments/service-contract.js";
import type { WorkerEnvironmentRecord } from "../worker-environments/store.js";
import type { GatewayClient } from "./client-types.js";
import { environmentsHandlers } from "./environments.js";

export type TestWorkerRecord = WorkerEnvironmentServiceRecord & {
  sshEndpoint: WorkerEnvironmentRecord["sshEndpoint"];
};

export function createDevicePairingNodeSnapshot(
  paired: readonly PairedDevice[],
): DevicePairingNodeSnapshot {
  const bindings = new Map<string, DevicePairingBinding>();
  for (const device of paired) {
    const { binding } = prepareDevicePairingBinding(device.deviceId, device);
    if (binding) {
      bindings.set(device.deviceId, binding);
    }
  }
  return { paired, bindings };
}

export function pairedNodeDevice(
  deviceId: string,
  nodeSurface: Partial<PairedDeviceNodeSurface> = {},
  device: Omit<Partial<PairedDevice>, "deviceId" | "nodeSurface"> = {},
): PairedDevice {
  return {
    deviceId,
    publicKey: `public-key-${deviceId}`,
    roles: ["node"],
    tokens: {
      node: { token: "test-node-token", role: "node", scopes: [], createdAtMs: 1 },
    },
    createdAtMs: 1,
    approvedAtMs: 1,
    ...device,
    nodeSurface: { createdAtMs: 1, approvedAtMs: 1, ...nodeSurface },
  };
}

export type TestWorkerService = Omit<
  WorkerEnvironmentServiceContract,
  "startTunnel" | "stopTunnel"
>;

export function nodeCatalogState(): ReturnType<typeof collectNodeCatalogRuntimeState> {
  return {
    sessionHostNodeIds: new Set<string>(),
    deviceFolderNodeIds: new Set<string>(),
    issuesByNodeId: new Map(),
    workerSlotsByNodeId: new Map(),
    workerBundleByNodeId: new Map(),
    requesterProcessStopByNodeId: new Map(),
  };
}

export function pairedInventory() {
  return createDevicePairingNodeSnapshot([
    pairedNodeDevice("node-live", { commands: ["system.run"] }),
    pairedNodeDevice("node-offline", {
      displayName: "Offline Node",
      caps: ["screen"],
      commands: ["camera.snap"],
    }),
  ]);
}

export async function invokeEnvironment(
  method: keyof typeof environmentsHandlers,
  params: unknown,
  context: object,
  client: GatewayClient | { connect: { scopes: string[] } } | null = null,
  hasCurrentClientAuthority?: () => boolean,
) {
  const respond = vi.fn();
  await environmentsHandlers[method]?.({
    ...gatewayHandlerRequest(method, params),
    respond,
    context,
    client,
    hasCurrentClientAuthority,
  } as never);
  return expectDefined(respond.mock.calls.at(0), "expected environments handler to respond");
}

export function mockContext(
  workerEnvironmentService?: TestWorkerService,
  reconcileActive: (environmentId?: string) => Promise<void> = vi.fn(async () => {}),
  forceDestroyEnvironment: (
    environmentId: string,
    onCleanupError?: (error: unknown) => void,
  ) => Promise<TestWorkerRecord> = vi.fn(async () => workerRecord({ state: "destroyed" })),
  connectedNodes: unknown[] = [
    {
      nodeId: "node-live",
      connId: "conn-live",
      client: { invalidated: false },
      displayName: "Live Node",
      platform: "ios",
      caps: ["camera"],
      commands: ["system.run"],
      connectedAtMs: 123,
    },
  ],
) {
  return {
    logGateway: { warn: vi.fn() },
    nodeRegistry: Object.assign(new NodeRegistry(), {
      listConnectedForPairingStates: () => connectedNodes,
    }),
    workerEnvironmentService,
    getRuntimeConfig: () => ({
      cloudWorkers: {
        profiles: {
          zeta: { provider: "static-ssh", settings: {} },
          aws: { provider: "crabbox", settings: {} },
        },
      },
    }),
    ...(workerEnvironmentService
      ? {
          workerPlacementDispatchService: {
            dispatch: vi.fn(),
            forceDestroyEnvironment,
            reconcileActive,
          },
        }
      : {}),
  };
}

export function workerRecord(overrides: Partial<TestWorkerRecord> = {}): TestWorkerRecord {
  return {
    environmentId: "worker-1",
    providerId: "static-ssh",
    profileId: "development",
    ownerEpoch: 1,
    leaseId: "lease-1",
    resourceReceipt: null,
    retention: null,
    sharedHost: false,
    sshEndpoint: {
      host: "worker.example.test",
      port: 22,
      user: "openclaw",
      hostKey: ["ssh-ed25519", "AAAA"].join(" "),
      keyRef: { source: "file", provider: "default", id: "/worker/private-key" },
    },
    state: "ready",
    attachedSessionIds: [],
    createdAtMs: 1_000,
    idleSinceAtMs: null,
    destroyRequestedAtMs: null,
    preparation: null,
    tunnelStatus: "stopped",
    desktopAvailable: false,
    desktopApps: [],
    ...overrides,
  };
}

export const workerService = (overrides: Partial<TestWorkerService> = {}) => ({
  getDedicatedNodeLeaseSignal: vi.fn(() => undefined),
  ensureRetainedRunning: vi.fn(async () => {}),
  captureSessionAttachment: vi.fn(() => {
    throw new Error("No conversation attachment fixture");
  }),
  readProviderDisplayId: vi.fn(() => undefined),
  getSessionAttachment: vi.fn(() => undefined),
  findSessionAttachment: vi.fn(() => undefined),
  getSessionAttachmentStatus: vi.fn(() => undefined),
  assertSessionAttachment: vi.fn(),
  touchSessionAttachment: vi.fn(),
  createSessionAttachment: vi.fn(async () => {
    throw new Error("No conversation attachment fixture");
  }),
  destroySessionAttachment: vi.fn(async () => undefined),
  execSessionAttachment: vi.fn(async () => {
    throw new Error("No attached execution fixture");
  }),
  openNodePortal: vi.fn(async () => {
    throw new Error("No attached portal fixture");
  }),
  list: vi.fn(() => []),
  listForDisplay() {
    return { environments: this.list(), unreadable: [] };
  },
  readPreparedPoolSummary: vi.fn(() => ({ maxTotal: 4, reservedEnvironmentIds: [] })),
  readReadyWorkerTarget: vi.fn(() => 1),
  get: vi.fn(() => undefined),
  inventoryVersion: vi.fn(() => 0),
  readMachineShape: () => undefined,
  readStartStatus: () => undefined,
  machineShapeVersion: () => 0,
  supportsExecutionMode: vi.fn(() => false),
  listMachineOptions: vi.fn(async () => undefined),
  listOperatingSystems: vi.fn(async () => undefined),
  create: vi.fn(async () => workerRecord()),
  createWithRequest: vi.fn(async () => workerRecord()),
  prepare: vi.fn(async () => ({
    environmentId: "worker-1",
    preparationKey: "project-key",
    reused: false,
  })),
  destroy: vi.fn(async () => workerRecord({ state: "destroyed" })),
  reclaim: vi.fn(async () => workerRecord({ state: "destroyed" })),
  destroyUnattached: vi.fn(async () => workerRecord({ state: "destroyed" })),
  observeDesktop: vi.fn(async ({ control }) => ({
    transport: "rfb" as const,
    wsPath: "/desktop/observe?token=abc",
    expiresAtMs: 70_000,
    control,
  })),
  launchDesktopApp: vi.fn(async ({ app }) => ({ app, status: "ready" as const })),
  ...overrides,
});

export async function callEnvironmentMethod(
  method:
    | `environments.${"list" | "status" | "create" | "prepare" | "destroy"}`
    | `worker.desktop.${"observe" | "launch"}`,
  params: unknown,
  options: {
    service?: TestWorkerService;
    reconcileActive?: Parameters<typeof mockContext>[1];
    forceDestroyEnvironment?: Parameters<typeof mockContext>[2];
    connectedNodes?: unknown[];
    scopes?: string[];
  } = {},
) {
  return invokeEnvironment(
    method,
    params,
    mockContext(
      options.service,
      options.reconcileActive,
      options.forceDestroyEnvironment,
      options.connectedNodes,
    ),
    options.scopes ? { connect: { scopes: options.scopes } } : null,
  );
}
