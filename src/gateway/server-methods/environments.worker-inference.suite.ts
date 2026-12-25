import { expect, it, vi } from "vitest";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { gatewayHandlerRequest } from "../request-frame.test-support.js";
import { createDeviceWorkerRuntime } from "../worker-environments/device-provider.js";
import { createWorkerEnvironmentService } from "../worker-environments/service.js";
import { createWorkerEnvironmentStore } from "../worker-environments/store.js";
import { environmentsHandlers } from "./environments.js";
import { mockContext, workerService } from "./environments.test-support.js";
export function registerWorkerInferenceEnvironmentTests(
  makeTempDir: (prefix: string) => string,
): void {
  it("projects only validated device inference without leaking settings or hiding other profiles", async () => {
    const profiles = {
      canonical: { provider: "device", settings: { device: "paired-node", inference: "worker" } },
      obsolete: {
        provider: "device",
        settings: { device: "paired-node", inference: "runtime-local" },
      },
      default: { provider: "device", settings: { device: "paired-node" } },
      gateway: { provider: "device", settings: { device: "paired-node", inference: "gateway" } },
      invalid: { provider: "device", settings: { device: "paired-node", inference: "unknown" } },
      "missing-device": { provider: "device", settings: { inference: "worker" } },
      foreign: { provider: "static-ssh", settings: { inference: "worker" } },
    };
    const respond = vi.fn();
    await environmentsHandlers["environments.list"]?.({
      ...gatewayHandlerRequest("environments.list", { projection: "profiles" }),
      respond,
      context: {
        ...mockContext(workerService()),
        getRuntimeConfig: () => ({ cloudWorkers: { profiles } }),
      },
      // SAFETY: this fixture supplies every context member read by environments.list.
    } as never);
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(respond.mock.calls[0]?.[1]).toEqual({
      environments: [],
      dispatchableProfileIds: [],
      profiles: [
        { id: "canonical", providerId: "device", inference: "worker" },
        { id: "default", providerId: "device" },
        { id: "foreign", providerId: "static-ssh" },
        { id: "gateway", providerId: "device" },
        { id: "invalid", providerId: "device" },
        { id: "missing-device", providerId: "device" },
        { id: "obsolete", providerId: "device" },
      ],
    });
  });

  it("advertises a named worker-inference device profile using the core provider without allocating", async () => {
    const root = makeTempDir("openclaw-environments-named-device-");
    const database = openOpenClawStateDatabase({ env: { OPENCLAW_STATE_DIR: root } });
    const store = await createWorkerEnvironmentStore({ database });
    const config = {
      cloudWorkers: {
        profiles: {
          "dedicated-native": {
            provider: "device",
            settings: { device: "paired-node", inference: "worker" },
          },
        },
      },
    };
    const runtime = createDeviceWorkerRuntime({ getPairedDevice: async () => null });
    const provision = vi.spyOn(runtime.provider, "provision");
    const prepareInstallation = vi.fn();
    const bootstrapWorker = vi.fn();
    const service = createWorkerEnvironmentService({
      store,
      scheduler: createTestGatewayScheduler(),
      getConfig: () => config,
      resolveProvider: (id) => (id === "device" ? runtime.provider : undefined),
      prepareInstallation,
      bootstrapWorker,
    });
    try {
      const context = { ...mockContext(service), getRuntimeConfig: () => config };
      const respond = vi.fn();
      await environmentsHandlers["environments.list"]?.({
        ...gatewayHandlerRequest("environments.list", { projection: "profiles" }),
        respond,
        context,
        // SAFETY: this fixture supplies every context member read by environments.list.
      } as never);
      expect(respond).toHaveBeenCalledWith(
        true,
        {
          environments: [],
          dispatchableProfileIds: [],
          profiles: [
            {
              id: "dedicated-native",
              providerId: "device",
              inference: "worker",
              executionMode: "worker-turn",
              executionModes: ["worker-turn", "remote-exec"],
            },
          ],
        },
        undefined,
      );
      expect(provision).not.toHaveBeenCalled();
      expect(prepareInstallation).not.toHaveBeenCalled();
      expect(bootstrapWorker).not.toHaveBeenCalled();
      expect(store.list()).toEqual([]);
    } finally {
      await service.stop();
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  });
}
