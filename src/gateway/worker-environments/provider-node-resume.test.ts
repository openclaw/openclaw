import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkerProvider } from "../../plugins/types.js";
import { createWorkerRuntimeRefreshWaiter } from "../server-worker-placement-runtime-refresh.js";
import { REQUEST, seedActivePlacement } from "./placement-dispatch-test-fixtures.js";
import { createWorkerSessionPlacementStore } from "./placement-store.js";
import { deriveEnvironmentIntent } from "./service-contract.js";
import * as support from "./service.test-support.js";
import { testState } from "./service.test-support.js";

const switches = vi.hoisted(() => ({ portals: true, nodes: true }));
vi.mock(import("../../infra/gateway-subsystems.js"), async (original) => ({
  ...(await original()),
  gatewaySubsystems: switches,
}));
afterEach(() => {
  switches.nodes = true;
});

describe("same enrolled node admission recovery", () => {
  support.setupWorkerEnvironmentServiceSuite();

  async function setup(
    options: { connected?: boolean; capable?: boolean; prepared?: boolean } = {},
  ) {
    const environmentId = "resume-worker";
    await testState.store.createIntent({
      environmentId,
      providerId: "fake",
      profileId: "development",
      provisionOperationId: "resume-operation",
      profileSnapshot: {
        settings: { region: "test" },
        ...(options.prepared === false
          ? {}
          : {
              runtimePreparation: {
                source: "empty",
                key: "c".repeat(64),
                cacheKey: "d".repeat(64),
                contractVersion: 2,
                target: { machineClass: "test", platform: "linux" },
                artifacts: {
                  nodeBootstrapSha256: "b".repeat(64),
                  enabledPluginIds: [],
                  workerBundleHash: support.BUNDLE_HASH,
                  workerArchiveSha256: "e".repeat(64),
                  openclawVersion: "2026.7.2",
                  protocolFeatures: [],
                },
              },
            }),
      },
    });
    await testState.store.transition({ environmentId, from: "requested", to: "provisioning" });
    await testState.store.transition({
      environmentId,
      from: "provisioning",
      to: "ready",
      patch: {
        ...support.readyPatch(environmentId),
        leaseId: "lease-1",
        nodeDeviceId: "device-1",
        sharedHost: false,
      },
    });
    const environment = await testState.store.transition({
      environmentId,
      from: "ready",
      to: "attached",
      patch: support.attachedPatch(environmentId, REQUEST.sessionId),
    });
    const placements = createWorkerSessionPlacementStore({ database: testState.stateDb });
    const placement = await seedActivePlacement(placements, {
      environmentId,
      ownerEpoch: environment.ownerEpoch,
    });
    if (placement.state !== "active") {
      throw new Error("Expected an active fixture placement");
    }
    const admittedEnvironment = testState.store.get(environmentId);
    if (!admittedEnvironment) {
      throw new Error("Expected the fixture environment");
    }
    let running = options.connected === true;
    const resumeNode = vi.fn<NonNullable<WorkerProvider["resumeNode"]>>(async (request) => {
      request.assertCurrent();
      running = true;
    });
    const provision = vi.fn(support.createProvider().provision);
    const inspect = vi.fn<WorkerProvider["inspect"]>(async () => ({
      status: "active",
      sharedHost: false,
    }));
    const service = support.createService(
      support.createProvider({
        ...(options.capable === false ? {} : { resumeNode }),
        inspect,
        provision,
      }),
    );
    const waiter = createWorkerRuntimeRefreshWaiter({
      environments: service,
      isStopping: () => false,
      hasCurrentRunner: () => running,
    });
    waiter.bind(async () => {
      expect(running, "reconnect wait must have a node process to reconnect").toBe(true);
    });
    return {
      environment: admittedEnvironment,
      placement,
      waiter,
      resumeNode,
      inspect,
      provision,
    };
  }

  it("blocks node-only recovery before inspection even for a provider with optional enrollment", async () => {
    switches.nodes = false;
    const h = await setup();
    await expect(
      h.waiter.wait({
        placement: h.placement,
        signal: new AbortController().signal,
        assertCurrent() {},
      }),
    ).rejects.toThrow("Paired nodes disabled");
    expect(h.inspect).not.toHaveBeenCalled();
    expect(h.resumeNode).not.toHaveBeenCalled();
    expect(testState.store.get(h.environment.environmentId)).toEqual(h.environment);
  });

  describe.each([
    { modes: ["worker-turn", "remote-exec"], executionMode: "worker-turn" },
    { modes: ["worker-turn"], executionMode: undefined },
  ] as const)("node-only placement for $modes", ({ modes, executionMode }) => {
    it.each([false, true])("refuses before allocation (replay=%s)", async (replay) => {
      switches.nodes = false;
      const provision = vi.fn(support.createProvider().provision);
      const service = support.createService(
        support.createProvider({ supportedExecutionModes: [...modes], provision }),
      );
      const request = {
        profileId: "development",
        idempotencyKey: "node-only-placement",
        ...(executionMode ? { executionMode } : {}),
      };
      const pending = replay
        ? await testState.store.createIntent({
            ...deriveEnvironmentIntent(request.idempotencyKey),
            providerId: "fake",
            profileId: request.profileId,
            profileSnapshot: {
              settings: { region: "test" },
              ...(executionMode ? { executionMode } : {}),
            },
          })
        : undefined;
      await expect
        .soft(service.createWithRequest(request))
        .rejects.toThrow("Paired nodes disabled");
      expect(provision).not.toHaveBeenCalled();
      expect(testState.store.list()).toEqual(pending ? [pending] : []);
    });
  });

  it("keeps remote-exec SSH allocation available on a mixed provider with nodes off", async () => {
    switches.nodes = false;
    const provision = vi.fn(support.createProvider().provision);
    const service = support.createService(
      support.createProvider({
        supportedExecutionModes: ["worker-turn", "remote-exec"],
        provision,
      }),
    );
    await expect(
      service.createWithRequest({
        profileId: "development",
        idempotencyKey: "remote-ssh",
        executionMode: "remote-exec",
      }),
    ).resolves.toMatchObject({ state: "ready" });
    expect(provision).toHaveBeenCalledOnce();
  });

  it("leaves pending node allocation replay untouched before bootstrap", async () => {
    switches.nodes = false;
    const pending = await testState.store.createIntent({
      ...deriveEnvironmentIntent("pending-node"),
      providerId: "fake",
      profileId: "development",
      profileSnapshot: { settings: { region: "test" } },
    });
    const prepareNodeBootstrap = vi.fn(async () => "a".repeat(64));
    const provision = vi.fn(support.createProvider().provision);
    const service = support.createService(
      support.createProvider({ requiresNodeEnrollment: true, provision }),
      { prepareNodeBootstrap },
    );
    await expect(service.create("development", "pending-node")).rejects.toThrow(
      "Paired nodes disabled",
    );
    expect(prepareNodeBootstrap).not.toHaveBeenCalled();
    expect(provision).not.toHaveBeenCalled();
    expect(testState.store.get(pending.environmentId)).toEqual(pending);
  });

  it("cleans up an unexpected node lease returned during optional-enrollment replay with nodes off", async () => {
    switches.nodes = false;
    const pending = await testState.store.createIntent({
      ...deriveEnvironmentIntent("optional-node"),
      providerId: "fake",
      profileId: "development",
      profileSnapshot: { settings: { region: "test" } },
    });
    const destroy = vi.fn(async () => {});
    const ensureNodeWorkerBundle = vi.fn(async () => support.BOOTSTRAP_RECEIPT);
    const service = support.createService(
      support.createProvider({
        provision: async () => ({ leaseId: "optional-lease", node: { deviceId: "device-1" } }),
        destroy,
      }),
      { ensureNodeWorkerBundle },
    );
    await service.reconcileEnvironment(pending.environmentId);
    expect(ensureNodeWorkerBundle).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledWith(expect.objectContaining({ leaseId: "optional-lease" }));
    expect(testState.store.getCredential(pending.environmentId)).toBeUndefined();
    expect(testState.store.get(pending.environmentId)).toMatchObject({
      state: "failed",
      lastError: expect.stringContaining("Paired nodes disabled"),
    });
  });

  it("restarts the exact enrolled lease before reconnect without provisioning or changing custody", async () => {
    const h = await setup();
    await h.waiter.wait({
      placement: h.placement,
      signal: new AbortController().signal,
      assertCurrent: () => {},
    });
    expect(h.resumeNode).toHaveBeenCalledOnce();
    expect(h.resumeNode.mock.calls[0]![0]).toMatchObject({
      leaseId: "lease-1",
      deviceId: "device-1",
      nodeBootstrapSha256: "b".repeat(64),
      openclawVersion: "2026.7.2",
      platform: "linux",
    });
    expect(() => h.resumeNode.mock.calls[0]![0].assertCurrent()).toThrow("owner changed");
    expect(h.provision).not.toHaveBeenCalled();
    expect(testState.store.get(h.environment.environmentId)).toEqual(h.environment);
  });

  it.each([{ connected: true }, { capable: false }, { prepared: false }])(
    "retains reconnect without provider work for %j",
    async (options) => {
      const h = await setup(options);
      const reconnected = vi.fn(async () => {});
      h.waiter.bind(reconnected);
      await h.waiter.wait({
        placement: h.placement,
        signal: new AbortController().signal,
        assertCurrent() {},
      });
      expect(reconnected).toHaveBeenCalledOnce();
      expect(h.inspect).not.toHaveBeenCalled();
      expect(h.resumeNode).not.toHaveBeenCalled();
    },
  );

  it.each<Awaited<ReturnType<WorkerProvider["inspect"]>>>([
    { status: "active" },
    { status: "active", sharedHost: true },
    { status: "dormant" },
    { status: "unknown" },
    { status: "destroyed" },
  ])("refuses restart without explicit dedicated active observation: %j", async (inspection) => {
    const h = await setup();
    h.inspect.mockResolvedValue(inspection);
    await expect(
      h.waiter.wait({
        placement: h.placement,
        signal: new AbortController().signal,
        assertCurrent() {},
      }),
    ).rejects.toThrow("active dedicated lease");
    expect(h.resumeNode).not.toHaveBeenCalled();
    expect(testState.store.get(h.environment.environmentId)).toEqual(h.environment);
  });

  it.each(["cancel", "authority", "unavailable"])(
    "holds recovery when %s interrupts inspection",
    async (reason) => {
      const h = await setup();
      const controller = new AbortController();
      let current = true;
      h.inspect.mockImplementation(async () => {
        if (reason === "cancel") {
          controller.abort(new Error("cancelled"));
        }
        if (reason === "authority") {
          current = false;
        }
        if (reason === "unavailable") {
          throw new Error("provider unavailable");
        }
        return { status: "active", sharedHost: false };
      });
      await expect(
        h.waiter.wait({
          placement: h.placement,
          signal: controller.signal,
          assertCurrent() {
            if (!current) {
              throw new Error("authority changed");
            }
          },
        }),
      ).rejects.toThrow();
      expect(h.resumeNode).not.toHaveBeenCalled();
      expect(h.provision).not.toHaveBeenCalled();
      expect(testState.store.get(h.environment.environmentId)).toEqual(h.environment);
    },
  );
});
