import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { applyRemoteModelCatalogUpdate } from "../agents/prepared-model-runtime.js";
import { currentUpdateCheckLifecycle } from "../infra/update-check-lifecycle.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createDeferredGatewayUpdateCheck } from "./server-startup-update-check.js";

const mocks = vi.hoisted(() => ({
  createGatewayUpdateCheck:
    vi.fn<typeof import("../infra/update-startup-scheduler.js").createGatewayUpdateCheck>(),
  startUpdateRunWatcher: vi.fn<typeof import("./update-run-watcher.js").startUpdateRunWatcher>(),
  prepareAhead: vi.fn<typeof import("../update/prepare-ahead.js").prepareAhead>(async () => {}),
}));

vi.mock("../infra/update-startup-scheduler.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/update-startup-scheduler.js")>()),
  createGatewayUpdateCheck: mocks.createGatewayUpdateCheck,
}));

vi.mock("./update-run-watcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./update-run-watcher.js")>()),
  startUpdateRunWatcher: mocks.startUpdateRunWatcher,
}));

vi.mock("../update/prepare-ahead.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../update/prepare-ahead.js")>()),
  prepareAhead: mocks.prepareAhead,
}));

vi.mock("../agents/prepared-model-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/prepared-model-runtime.js")>()),
  applyRemoteModelCatalogUpdate: vi.fn(),
}));

type UpdateCheckStartupParams = Parameters<typeof createDeferredGatewayUpdateCheck>[0];
type UpdateCheck = ReturnType<
  typeof import("../infra/update-startup-scheduler.js").createGatewayUpdateCheck
>;
type Initialization = Awaited<ReturnType<UpdateCheck["initialize"]>>;
const initialized: Initialization = {
  root: null,
  status: { root: null, installKind: "unknown", packageManager: "unknown" },
  installReceipt: null,
};

let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
let defaultUpdateCheck: UpdateCheck;
let scheduler: ReturnType<typeof createTestGatewayScheduler>;
const owners = new Set<ReturnType<typeof createDeferredGatewayUpdateCheck>>();

beforeEach(async () => {
  resetGatewayWorkAdmission();
  scheduler = createTestGatewayScheduler();
  state = await createOpenClawTestState({ label: "gateway-update-check" });
  await import("../infra/update-startup-scheduler.js");
  await import("../update/prepare-ahead.js");
  defaultUpdateCheck = {
    initialize: vi.fn(async () => initialized),
    start: vi.fn(),
    stop: vi.fn(async () => {}),
  };
  mocks.createGatewayUpdateCheck.mockReset().mockReturnValue(defaultUpdateCheck);
  mocks.startUpdateRunWatcher
    .mockReset()
    .mockImplementation(
      (await vi.importActual<typeof import("./update-run-watcher.js")>("./update-run-watcher.js"))
        .startUpdateRunWatcher,
    );
});

afterEach(async () => {
  try {
    await Promise.all([...owners].map((owner) => owner.stop()));
    await scheduler.stop();
  } finally {
    owners.clear();
    resetGatewayWorkAdmission();
    closeOpenClawStateDatabaseForTest();
    await state.cleanup();
    vi.restoreAllMocks();
  }
});

async function startUpdateCheck(overrides: Partial<UpdateCheckStartupParams> = {}, start = true) {
  const owner = createDeferredGatewayUpdateCheck({
    scheduler,
    getConfig: () => ({}),
    getPluginRegistry: () => undefined,
    log: { info: vi.fn(), warn: vi.fn() },
    isNixMode: false,
    broadcastToConnIds: vi.fn(),
    getClientConnIds: () => new Set(),
    ...overrides,
  });
  owners.add(owner);
  if (start) {
    owner.start();
  }
  return owner;
}

async function waitForGatewayTestState(assertion: () => void | Promise<void>) {
  await vi.waitFor(assertion, { interval: 1 });
}

it("owns RPC update work when autonomous checks never start", async () => {
  const owner = await startUpdateCheck({}, false);
  const lifecycle = currentUpdateCheckLifecycle();
  const entered = createDeferred();
  const cleanup = createDeferred();
  const cancelled = createDeferred();
  const work = lifecycle.run(async (signal) => {
    signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
    entered.resolve();
    await cleanup.promise;
  });
  await entered.promise;

  expect(scheduler.nextWakeAtMs).toBeNull();
  const stopped = vi.fn();
  const stopping = owner.stop().then(stopped);
  try {
    await cancelled.promise;
    expect(stopped).not.toHaveBeenCalled();
    expect(mocks.createGatewayUpdateCheck).not.toHaveBeenCalled();
  } finally {
    cleanup.resolve();
    await Promise.all([work, stopping]);
  }
  expect(stopped).toHaveBeenCalledOnce();
  expect(scheduler.nextWakeAtMs).toBeNull();
});

it("prepares a package update as soon as it is announced", async () => {
  await startUpdateCheck({}, false);
  const lifecycle = currentUpdateCheckLifecycle();
  lifecycle.installStatus = { ...initialized, root: "/running" };
  const change = (version: string, phase?: "waiting-for-idle" | "countdown" | "applying") =>
    lifecycle.onUpdateScheduleChange?.({
      channel: "beta",
      autoEnabled: true,
      target: { kind: "package", version },
      ...(phase && {
        campaign: { id: "campaign", state: phase, announcedAtMs: 1, forceAtMs: 2, updatedAtMs: 1 },
      }),
    });
  change("2099.1.1");
  change("2099.1.2", "applying");
  change("2099.1.3", "waiting-for-idle");
  await waitForGatewayTestState(() => expect(mocks.prepareAhead).toHaveBeenCalledTimes(1));
  change("2099.1.4", "countdown");
  await waitForGatewayTestState(() => expect(mocks.prepareAhead).toHaveBeenCalledTimes(2));
  expect(mocks.prepareAhead.mock.calls).toEqual([
    ["2099.1.3", expect.anything()],
    ["2099.1.4", expect.objectContaining({ runningRoot: "/running", signal: lifecycle.signal })],
  ]);
});

it.each(["background", "early manual"])(
  "scopes %s update broadcasts to read-capable operator clients",
  async (source) => {
    const clients = (
      [
        ["pairing", "operator", "operator.pairing"],
        ["node", "node", "node.read"],
        ["operator-read", "operator", "operator.read"],
      ] as const
    ).map(([connId, role, scope]) => ({ connId, connect: { role, scopes: [scope] } }));
    const broadcastToConnIds = vi.fn();
    const getClientConnIds: UpdateCheckStartupParams["getClientConnIds"] = (filter) =>
      new Set(
        clients
          .filter((client) => !filter || filter(client as never))
          .map((client) => client.connId),
      );
    const createGatewayUpdateCheck = mocks.createGatewayUpdateCheck;

    const ready = createDeferred();
    const result = await startUpdateCheck({
      ...(source === "early manual" ? { waitForPostReadyWork: () => ready.promise } : {}),
      broadcastToConnIds,
      getClientConnIds,
    });
    if (source === "background") {
      await waitForGatewayTestState(() => expect(createGatewayUpdateCheck).toHaveBeenCalledOnce());
    } else {
      expect(createGatewayUpdateCheck).not.toHaveBeenCalled();
    }

    const updateCheckParams =
      source === "background"
        ? createGatewayUpdateCheck.mock.calls[0]![0]
        : currentUpdateCheckLifecycle();
    const publicUpdate = {
      currentVersion: "2026.8.7",
      latestVersion: "2026.8.8",
      channel: "dev" as const,
    };
    const gitTarget = {
      currentSha: "1111111111111111111111111111111111111111",
      upstreamRef: "origin/main",
      upstreamSha: "2222222222222222222222222222222222222222",
      commitsBehind: 1,
      commits: [{ sha: "2222222", subject: "Detailed commit subject" }],
    };
    const updateAvailable = { ...publicUpdate, ...gitTarget };
    const schedule = {
      channel: "dev" as const,
      autoEnabled: true,
      install: { kind: "git" as const },
      target: { kind: "git" as const, ...gitTarget },
    };

    updateCheckParams.onUpdateAvailableChange?.(updateAvailable);
    updateCheckParams.onUpdateScheduleChange?.(schedule);

    const broadcast = (payload: unknown, ids: string[]) => [
      "update.available",
      payload,
      new Set(ids),
      { dropIfSlow: true },
    ];
    const publicBroadcast = broadcast({ updateAvailable: publicUpdate }, ["pairing", "node"]);
    expect(broadcastToConnIds.mock.calls).toEqual([
      broadcast({ updateAvailable }, ["operator-read"]),
      publicBroadcast,
      broadcast({ updateAvailable, schedule }, ["operator-read"]),
      publicBroadcast,
    ]);
    await result.stop();
    ready.resolve();
    broadcastToConnIds.mockClear();
    updateCheckParams.onUpdateAvailableChange?.(updateAvailable);
    updateCheckParams.onUpdateScheduleChange?.(schedule);
    expect(broadcastToConnIds).not.toHaveBeenCalled();
  },
);

it("contains a deferred factory failure and reports it without failing startup", async () => {
  const warn = vi.fn();
  mocks.createGatewayUpdateCheck.mockImplementationOnce(() => {
    throw new Error("factory unavailable");
  });
  const owner = await startUpdateCheck({ log: { info: vi.fn(), warn } });
  await waitForGatewayTestState(() => expect(warn).toHaveBeenCalled());
  expect(warn.mock.calls[0]?.[0]).toContain("factory unavailable");
  await expect(owner.stop()).resolves.toBeUndefined();
});

it("fences and joins a pending factory on close", async () => {
  const factory = createDeferred();
  const factoryEntered = createDeferred();
  const updateStartup = await vi.importActual<
    typeof import("../infra/update-startup-scheduler.js")
  >("../infra/update-startup-scheduler.js");
  vi.doMock("../infra/update-startup-scheduler.js", async () => {
    factoryEntered.resolve();
    await factory.promise;
    return { ...updateStartup, createGatewayUpdateCheck: mocks.createGatewayUpdateCheck };
  });
  const cleanup = createDeferred();
  defaultUpdateCheck.stop = vi.fn(() => cleanup.promise);
  const result = await startUpdateCheck();
  const stopped = vi.fn();
  let stopping: Promise<void> | undefined;
  try {
    await factoryEntered.promise;
    expect(mocks.createGatewayUpdateCheck).not.toHaveBeenCalled();
    stopping = result.stop().then(stopped);
    expect(defaultUpdateCheck.stop).not.toHaveBeenCalled();
    factory.resolve();
    await waitForGatewayTestState(() => expect(defaultUpdateCheck.stop).toHaveBeenCalledOnce());
    expect(stopped).not.toHaveBeenCalled();
    expect(defaultUpdateCheck.start).not.toHaveBeenCalled();
    expect(defaultUpdateCheck.initialize).not.toHaveBeenCalled();
  } finally {
    factory.resolve();
    cleanup.resolve();
    await (stopping ?? result.stop());
    vi.doMock("../infra/update-startup-scheduler.js", () => ({
      ...updateStartup,
      createGatewayUpdateCheck: mocks.createGatewayUpdateCheck,
    }));
  }
  await result.stop();
  expect(defaultUpdateCheck.stop).toHaveBeenCalledOnce();
});

it("joins update notices before releasing the update-check shutdown owner", async () => {
  const notices = createDeferred();
  const stopWatcher = vi.fn(() => notices.promise);
  mocks.startUpdateRunWatcher.mockReturnValue({ stop: stopWatcher });
  const result = await startUpdateCheck();
  const stopped = vi.fn();
  const stopping = result.stop().then(stopped);
  try {
    expect(stopWatcher).toHaveBeenCalledOnce();
    await waitForGatewayTestState(() => expect(defaultUpdateCheck.stop).toHaveBeenCalledOnce());
    await nextTurn();
    expect(stopped).not.toHaveBeenCalled();
    notices.resolve();
    await stopping;
    expect(stopped).toHaveBeenCalledOnce();
  } finally {
    notices.resolve();
    await stopping;
  }
});

it("adopts scheduled remote catalogs inside the live Gateway registry scope", async () => {
  const gatewayRegistry = createEmptyPluginRegistry();
  let adoptedIn: unknown;
  vi.mocked(applyRemoteModelCatalogUpdate).mockImplementation(async () => {
    adoptedIn = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
    return "published";
  });
  let applyRemoteCatalogUpdate: ((signal: AbortSignal) => Promise<unknown>) | undefined;
  mocks.createGatewayUpdateCheck.mockImplementation((params) => {
    applyRemoteCatalogUpdate = params.applyRemoteCatalogUpdate;
    return defaultUpdateCheck;
  });
  await startUpdateCheck({ getPluginRegistry: () => gatewayRegistry });
  await waitForGatewayTestState(() => expect(applyRemoteCatalogUpdate).toBeDefined());

  await expect(applyRemoteCatalogUpdate!(new AbortController().signal)).resolves.toBe("published");
  expect(adoptedIn).toBe(gatewayRegistry);
});
