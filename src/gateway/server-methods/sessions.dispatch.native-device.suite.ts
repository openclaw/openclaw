import { expect, it, vi } from "vitest";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import type { PairedDevice } from "../../infra/device-pairing.types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import {
  getActivePluginRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import type { NodeWorkerSupervisorNodeProof } from "../node-registry-private.js";
import { handleGatewayRequest } from "../server-methods.js";
import { createDeviceWorkerRuntime } from "../worker-environments/device-provider.js";
import type { WorkerPlacementDispatchService } from "../worker-environments/placement-dispatch.js";
import type { WorkerSessionPlacementRecord } from "../worker-environments/placement-store.js";
import { createWorkerEnvironmentService } from "../worker-environments/service.js";
import { BUNDLE_ARTIFACT, BOOTSTRAP_RECEIPT } from "../worker-environments/service.test-support.js";
import { createWorkerEnvironmentStore } from "../worker-environments/store.js";
import {
  dispatchTestSessionId,
  dispatchTestSessionKey,
  getDispatchTestMocks,
  getSessionDispatchHandler,
  invokeSessionDispatch,
  makeDispatchTestContext,
} from "./sessions-dispatch.test-support.js";

type DeviceFixture = {
  connectedNode: (deviceId: string, available: number) => NodeWorkerSupervisorNodeProof;
  pairedNode: (deviceId: string) => PairedDevice;
  useDeviceSession: () => void;
  activeDevicePlacement: (
    deviceId: string,
  ) => Extract<WorkerSessionPlacementRecord, { state: "active" }>;
};
export function registerNativeDeviceDispatchTests({
  connectedNode,
  pairedNode,
  useDeviceSession,
  activeDevicePlacement,
}: DeviceFixture): void {
  it("admits a named native device profile with admin authority and preserves its provider snapshot", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const database = openOpenClawStateDatabase();
      const store = await createWorkerEnvironmentStore({ database });
      const config = {
        session: { store: state.statePath("sessions.json") },
        cloudWorkers: {
          profiles: {
            "dedicated-native": {
              provider: "device",
              settings: { device: "scenario2-paired-node", inference: "worker" },
            },
          },
        },
      };
      setRuntimeConfigSnapshot(config, config);
      const node = connectedNode("scenario2-paired-node", 2);
      const runtime = createDeviceWorkerRuntime({
        getPairedDevice: async (id) => (id === node.nodeId ? pairedNode(id) : null),
      });
      runtime.bindNodeTransport({
        getCurrentNode: async (id) => (id === node.nodeId ? node : undefined),
        listCurrentNodes: async () => [node],
        hasCurrentRunner: () => true,
        isCurrent: (candidate) => candidate === node,
        invoke: async () => ({ ok: false }),
      });
      const provision = vi.spyOn(runtime.provider, "provision");
      const bootstrapWorker = vi.fn();
      const ensureNodeWorkerBundle = vi.fn(async () => BOOTSTRAP_RECEIPT);
      const service = createWorkerEnvironmentService({
        store,
        scheduler: createTestGatewayScheduler(),
        getConfig: () => config,
        resolveProvider: (id) => (id === "device" ? runtime.provider : undefined),
        prepareInstallation: async () => BUNDLE_ARTIFACT,
        bootstrapWorker,
        ensureNodeWorkerBundle,
      });
      const previousRegistry = getActivePluginRegistry();
      // Core device placement must not require a fabricated plugin owner/manifest.
      setActivePluginRegistry(createEmptyPluginRegistry(), "named-native-device", "default");
      try {
        useDeviceSession();
        replaceSessionEntrySync(
          { agentId: "main", sessionKey: dispatchTestSessionKey, storePath: config.session.store },
          {
            sessionId: dispatchTestSessionId,
            updatedAt: 1,
            providerOverride: "anthropic",
            modelOverride: "claude-test",
            worktree: { id: "worktree-1", branch: "openclaw/device-test", repoRoot: "/repo" },
          },
        );
        const { resolveGatewaySessionStoreTargetInWorker } = await vi.importActual<
          typeof import("../session-utils-store-worker.js")
        >("../session-utils-store-worker.js");
        getDispatchTestMocks().resolveTarget.mockImplementation(
          resolveGatewaySessionStoreTargetInWorker,
        );
        // Exercise RPC admission and the real profile/provider lifecycle; workspace sync
        // and placement activation remain the existing dispatch fixture boundary.
        const dispatch = vi.fn<WorkerPlacementDispatchService["dispatch"]>(
          async (request, _onTransition, authorize) => {
            authorize?.();
            const intent = await service.prepareProjectIntent(request.profileId, {
              executionMode: request.executionMode,
              runSetupScript: request.runSetupScript,
            });
            expect(intent).toMatchObject({
              providerId: "device",
              profileSnapshot: {
                executionMode: "worker-turn",
                settings: { device: node.nodeId, inference: "worker" },
              },
            });
            expect(intent.profileSnapshot.settings).not.toBe(
              config.cloudWorkers.profiles["dedicated-native"].settings,
            );
            authorize?.();
            const environment = await service.createWithRequest({
              profileId: request.profileId,
              idempotencyKey: "scenario2-named-device",
              executionMode: request.executionMode,
              runSetupScript: request.runSetupScript,
              admittedIntent: intent,
            });
            expect(environment).toMatchObject({
              providerId: "device",
              profileId: "dedicated-native",
              nodeDeviceId: node.nodeId,
              sharedHost: true,
              sshEndpoint: null,
              profileSnapshot: { settings: { device: node.nodeId, inference: "worker" } },
            });
            return {
              ...activeDevicePlacement(node.nodeId),
              environmentId: environment.environmentId,
            };
          },
        );
        const context = makeDispatchTestContext({
          getRuntimeConfig: () => config,
          logGateway: createSubsystemLogger("gateway/native-device-dispatch-test"),
          workerEnvironmentService: service,
          workerPlacementDispatchService: { dispatch },
          workerSessionPlacementService: { getMany: () => new Map() },
        });
        const request = async (scope: "operator.write" | "operator.admin") => {
          const respond = vi.fn();
          await handleGatewayRequest({
            req: {
              type: "req",
              id: `scenario2-${scope}`,
              method: "sessions.dispatch",
              params: { key: dispatchTestSessionKey, profileId: "dedicated-native" },
            },
            respond,
            context,
            isWebchatConnect: () => false,
            client: {
              connId: `scenario2-${scope}`,
              connect: {
                role: "operator",
                scopes: [scope],
                client: { id: "test", version: "1", platform: "test", mode: "test" },
                minProtocol: 1,
                maxProtocol: 1,
              },
            },
            extraHandlers: { "sessions.dispatch": getSessionDispatchHandler() },
          });
          return respond;
        };
        const denied = await request("operator.write");
        expect(denied).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({
            code: ErrorCodes.FORBIDDEN,
            message:
              "Your operator role cannot dispatch to this cloud profile; choose your own session and an allowed profile, or ask a gateway administrator to update your role.",
          }),
        );
        expect(dispatch).not.toHaveBeenCalled();
        expect(provision).not.toHaveBeenCalled();
        expect(store.list()).toEqual([]);

        const accepted = await request("operator.admin");
        expect(accepted).toHaveBeenCalledWith(
          true,
          expect.objectContaining({ ok: true }),
          undefined,
        );
        expect(dispatch).toHaveBeenCalledOnce();
        expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
          profileId: "dedicated-native",
          executionMode: "worker-turn",
          runSetupScript: true,
        });
        expect(provision).toHaveBeenCalledExactlyOnceWith(
          { device: node.nodeId, inference: "worker" },
          expect.any(String),
          expect.objectContaining({ assertCurrent: expect.any(Function) }),
        );
        expect(ensureNodeWorkerBundle).toHaveBeenCalledOnce();
        expect(bootstrapWorker).not.toHaveBeenCalled();
        config.cloudWorkers.profiles["dedicated-native"].settings.inference = "gateway";
        expect(store.list()[0]?.profileSnapshot.settings).toEqual({
          device: node.nodeId,
          inference: "worker",
        });
      } finally {
        await service.stop();
        if (previousRegistry) {
          setActivePluginRegistry(previousRegistry, "named-native-device-restore", "default");
        } else {
          resetPluginRuntimeStateForTest();
        }
        vi.restoreAllMocks();
      }
    });
  });

  it("synthesizes the core device-provider target for a connected session-capable node", async () => {
    openOpenClawStateDatabase();
    useDeviceSession();
    const dispatch = vi.fn().mockResolvedValue(activeDevicePlacement("device-1"));
    const respond = await invokeSessionDispatch(
      makeDispatchTestContext({
        workerPlacementDispatchService: { dispatch },
        workerSessionPlacementService: { getMany: () => new Map() },
      }),
      { deviceId: "device-1" },
    );

    expect(dispatch, JSON.stringify(vi.mocked(respond).mock.calls)).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: "device:device-1",
        deviceId: "device-1",
        inheritedProfile: {
          providerId: "device",
          profileSnapshot: { install: "bundle", settings: { device: "device-1" } },
        },
      }),
      expect.any(Function),
      expect.any(Function),
      undefined,
    );
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        ok: true,
        placement: expect.objectContaining({ state: "active" }),
      }),
      undefined,
    );
  });
}
