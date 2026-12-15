import { expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import type { WorkerProvider } from "../plugins/types.js";
import { createDeferredCore } from "../shared/deferred.js";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import { gatewayKernelLogs } from "./server-kernel.js";
import { createStartupTestState, gatewayStartupOptions } from "./server-startup.test-support.js";
import * as workers from "./server-worker-environment-startup.js";
import {
  createReadyStartupWorker,
  workerStartupCredential,
} from "./server-worker-environment-startup.runtime.test-support.js";
import { connectGatewayClient } from "./test-helpers.e2e.js";
import { startClaimedGateway } from "./test-helpers.listener.js";
import {
  createPreparationArtifacts,
  PREPARATION_KEY,
  PREPARATION_TARGET,
  PROJECT_KEY,
} from "./worker-environments/prepared-pool.test-support.js";
import * as services from "./worker-environments/service.js";

it("creates and reads a session while startup reserve cleanup waits for its provider", async ({
  signal,
}) => {
  await using state = await createStartupTestState("worker-maintenance", {
    OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
  });
  const token = "worker-maintenance-test-token";
  await state.writeConfig({
    gateway: { mode: "local", auth: { mode: "token", token } },
    plugins: { enabled: false },
    cron: { enabled: false, triggers: { enabled: false } },
    discovery: { mdns: { mode: "off" } },
    cloudWorkers: { profiles: { development: { provider: "slow-provider", settings: {} } } },
    logging: { file: state.path("gateway.log") },
  });
  const entered = createDeferredCore();
  const release = createDeferredCore();
  const ready = createDeferredCore();
  let providerFinished = false;
  const provider: WorkerProvider = {
    id: "slow-provider",
    resolvePreparedIdleTimeoutMs: () => 1_000,
    resolveAllocation: async () => ({ leaseId: "unused", sharedHost: false }),
    provision: async () => {
      throw new Error("No new worker should be provisioned");
    },
    inspect: async () => ({ status: "active" }),
    destroy: async () => {
      entered.resolve();
      await release.promise;
      providerFinished = true;
    },
  };
  const createService = services.createWorkerEnvironmentService;
  using service = vi.spyOn(services, "createWorkerEnvironmentService");
  service.mockImplementation((options) =>
    createService({ ...options, resolveProvider: () => provider }),
  );
  const environmentId = "expired-startup-reserve";
  const load = workers.loadGatewayWorkerEnvironmentStartupState;
  let store: Awaited<ReturnType<typeof load>>["store"] | undefined;
  using loader = vi.spyOn(workers, "loadGatewayWorkerEnvironmentStartupState");
  loader.mockImplementation(async () => {
    const startup = await load();
    store = startup.store;
    await createReadyStartupWorker(startup, {
      environmentId,
      providerId: provider.id,
      profileId: "development",
      profileSnapshot: {
        settings: {},
        executionMode: "worker-turn",
        project: {
          key: PROJECT_KEY,
          root: state.path("project"),
          baseCommit: "d".repeat(40),
          preparation: {
            key: PREPARATION_KEY,
            cacheKey: "9".repeat(64),
            contractVersion: 1,
            target: PREPARATION_TARGET,
            artifacts: createPreparationArtifacts(),
          },
        },
      },
      preparation: {
        purpose: "reserve",
        key: PREPARATION_KEY,
        demandAtMs: Date.now() - 10_000,
        expiresAtMs: Date.now() - 1_000,
      },
      ready: {
        leaseId: "expired-lease",
        sharedHost: false,
        nodeDeviceId: "expired-node",
        credential: workerStartupCredential("expired-credential"),
      },
    });
    return startup;
  });
  const info = gatewayKernelLogs.log.info.bind(gatewayKernelLogs.log);
  using log = vi.spyOn(gatewayKernelLogs.log, "info");
  log.mockImplementation((message, meta) => {
    info(message, meta);
    if (message === "gateway ready") {
      ready.resolve();
    }
  });
  const claim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
  const { startGatewayServer } = await import("./server.js");
  const server = await startClaimedGateway(claim, () =>
    startGatewayServer(claim.port, gatewayStartupOptions(token)),
  );
  let client: Awaited<ReturnType<typeof connectGatewayClient>> | undefined;
  try {
    await withinTest(entered.promise, signal);
    client = await connectGatewayClient({
      url: `ws://127.0.0.1:${claim.port}`,
      token,
      scopes: ["operator.admin"],
      signal,
    });
    const key = "agent:main:startup-maintenance";
    const createStarted = performance.now();
    const created = await client.request<{ key: string; sessionId: string }>("sessions.create", {
      key,
      agentId: "main",
    });
    console.log(
      JSON.stringify({
        scenario: "session-create-during-startup-maintenance",
        createMs: Math.round(performance.now() - createStarted),
        providerFinished,
      }),
    );
    expect(providerFinished).toBe(false);
    expect(created).toMatchObject({ key, sessionId: expect.any(String) });
    expect((await fetch(`http://127.0.0.1:${claim.port}/readyz`)).status).toBe(200);
    await withinTest(ready.promise, signal);
    await expect(client.request("sessions.resolve", { key })).resolves.toMatchObject({ key });
  } finally {
    release.resolve();
    try {
      await client?.stopAndWait();
      // Tunnel shutdown reads this record; provider return precedes the terminal store commit.
      await expect.poll(() => store?.get(environmentId)?.state).toBe("destroyed");
    } finally {
      await server.close({ reason: "startup maintenance proof complete" });
    }
  }
});
