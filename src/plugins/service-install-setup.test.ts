import { randomUUID } from "node:crypto";
import { expect, vi } from "vitest";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { stateTest } from "../plugin-state/plugin-state-fixtures.test-support.js";
import { createCorePluginStateKeyedStoreV2 } from "../plugin-state/plugin-state-store.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { hashStableJson } from "./installed-plugin-index-hash.js";
import { createPluginRecord } from "./loader-records.js";
import {
  cancelPluginInstallSetup,
  cancelDisabledPluginInstallSetup,
  createPluginServiceInstallSetup,
  readPluginInstallSetupStatuses,
  type PluginInstallSetupContext,
} from "./service-install-setup.js";
import { createPluginServiceScheduler } from "./service-scheduler.js";

const inventory = vi.hoisted(() => ({
  records: {} as Record<string, PluginInstallRecord>,
  codeIdentity: "a".repeat(64),
}));
vi.mock("./plugin-code-identity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./plugin-code-identity.js")>()),
  getPluginInstanceCodeIdentity: () => inventory.codeIdentity,
}));
vi.mock("./installed-plugin-index-records.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./installed-plugin-index-records.js")>()),
  loadInstalledPluginIndexInstallRecords: async () => inventory.records,
}));
const it = stateTest("plugin-install-setup");

it("claims an accepted installation once and never revives cancelled pending work", async ({
  state,
}) => {
  const declaration = {
    serviceId: "prepare",
    description: "Prepare the fixture",
    downloads: [],
    resources: [],
    configChanges: [],
  };
  const request = {
    pluginId: "fixture",
    requestId: randomUUID(),
    integrity: "sha512-fixture",
    declarationHash: hashStableJson(declaration),
    sourceDigest: "a".repeat(64),
  };
  inventory.records = {
    fixture: {
      source: "npm",
      installPath: state.path("plugin"),
      integrity: request.integrity,
      installSetupRequests: [request],
    },
  };
  const record = createPluginRecord({
    id: "fixture",
    source: state.path("plugin/index.js"),
    rootDir: state.path("plugin"),
    origin: "global",
    enabled: true,
    configSchema: true,
    installSetup: declaration,
  });
  const clock = createGatewaySchedulerClock(1000);
  const gateway = createTestGatewayScheduler(clock.clock);
  const first = createPluginServiceScheduler(gateway).scheduler;
  const second = createPluginServiceScheduler(gateway).scheduler;
  const warn = vi.fn();
  const broadcast = vi.fn();
  const bind = (scheduler: typeof first) =>
    createPluginServiceInstallSetup({
      record,
      serviceId: "prepare",
      scheduler,
      assertActive: () => {},
      getConfig: () => ({
        plugins: { allow: ["fixture"], entries: { fixture: { enabled: true } } },
      }),
      warn,
      broadcast,
      env: state.env,
    })!;
  const callback = vi.fn(async (context: PluginInstallSetupContext) => {
    context.report("Ready");
  });
  try {
    bind(first).run(callback);
    bind(second).run(callback);
    await clock.wake();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(
      (await readPluginInstallSetupStatuses(inventory.records, state.env)).get("fixture"),
    ).toMatchObject({ requestId: request.requestId, status: "completed" });
    bind(second).run(callback);
    await clock.wake();
    expect(callback).toHaveBeenCalledTimes(1);
    const pending = { ...request, requestId: randomUUID() };
    inventory.records.fixture!.installSetupRequests = [pending];
    await cancelDisabledPluginInstallSetup(
      inventory.records,
      { plugins: { entries: { fixture: { enabled: false } } } },
      () => {},
      state.env,
    );
    bind(first).run(callback);
    await clock.wake();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(
      (await readPluginInstallSetupStatuses(inventory.records, state.env)).get("fixture"),
    ).toEqual({ requestId: pending.requestId, status: "cancelled" });
    const stale = { ...request, requestId: randomUUID(), integrity: "sha512-another-artifact" };
    inventory.records.fixture!.installSetupRequests = [stale];
    bind(first).run(callback);
    await clock.wake();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith(
      "plugin.install-setup",
      { pluginId: "fixture", setup: { requestId: stale.requestId, status: "cancelled" } },
      "operator.admin",
    );
    inventory.codeIdentity = "b".repeat(64);
    const replacedCode = { ...request, requestId: randomUUID() };
    inventory.records.fixture!.installSetupRequests = [replacedCode];
    bind(first).run(callback);
    await clock.wake();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(
      (await readPluginInstallSetupStatuses(inventory.records, state.env)).get("fixture")?.status,
    ).toBe("cancelled");
    inventory.codeIdentity = request.sourceDigest;
    expect(warn).not.toHaveBeenCalled();
    expect(callback.mock.calls[0]![0].signal.aborted).toBe(true);
    expect(() => callback.mock.calls[0]![0].assertActive()).toThrow();
    inventory.records.fixture!.installSetupRequests = [{ ...request, requestId: randomUUID() }];
    const started = createDeferredCore<PluginInstallSetupContext>();
    const finish = createDeferredCore();
    bind(second).run(async (context) => {
      started.resolve(context);
      await finish.promise;
      context.assertActive();
    });
    const work = clock.wake();
    const active = await started.promise;
    active.report("Admin-only live progress");
    expect(broadcast).toHaveBeenCalledWith(
      "plugin.install-setup",
      expect.objectContaining({
        setup: expect.objectContaining({ message: "Admin-only live progress" }),
      }),
      "operator.admin",
    );
    expect(
      (await readPluginInstallSetupStatuses(inventory.records, state.env)).get("fixture"),
    ).not.toHaveProperty("message");
    try {
      await cancelPluginInstallSetup(inventory.records, ["fixture"], state.env, () => {});
      expect(active.signal.aborted).toBe(true);
      expect(() => active.assertActive()).toThrow();
    } finally {
      finish.resolve();
      await work;
    }
    expect(
      (await readPluginInstallSetupStatuses(inventory.records, state.env)).get("fixture")?.status,
    ).toBe("cancelled");
    expect(broadcast).toHaveBeenCalledWith(
      "plugin.install-setup",
      expect.objectContaining({ setup: expect.objectContaining({ status: "cancelled" }) }),
      "operator.admin",
    );
    inventory.records.fixture!.installSetupRequests = [{ ...request, requestId: randomUUID() }];
    broadcast.mockImplementationOnce(() => {
      throw new Error("Transport unavailable");
    });
    bind(first).run(callback);
    await clock.wake();
    expect(callback).toHaveBeenCalledTimes(2);
    expect(
      (await readPluginInstallSetupStatuses(inventory.records, state.env)).get("fixture")?.status,
    ).toBe("completed");
    const interrupted = { ...request, requestId: randomUUID() };
    inventory.records.fixture!.installSetupRequests = [interrupted];
    await createCorePluginStateKeyedStoreV2(
      {
        ownerId: "core:plugin-install-setup",
        namespace: "requests",
        retention: "retained",
        env: state.env,
      },
      { assertCurrent: () => {} },
    ).registerIfAbsent(interrupted.requestId, {
      requestId: interrupted.requestId,
      status: "running",
      processToken: "previous-process",
    });
    await cancelPluginInstallSetup(inventory.records, ["fixture"], state.env, () => {});
    expect(
      (await readPluginInstallSetupStatuses(inventory.records, state.env)).get("fixture")?.status,
    ).toBe("interrupted");
  } finally {
    await Promise.all([first.stop(), second.stop(), gateway.stop()]);
  }
});
