import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/config.js";
import { NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND } from "../infra/node-commands.js";
import { setLoggerOverride } from "../logging/logger.js";
import { createDiagnosticLogRecordCapture } from "../logging/test-helpers/diagnostic-log-capture.js";
import { restoreTimersAndMocks } from "../test-utils/mock-cleanup.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import type { NodeHostClient } from "./client.js";
import { NodeWorkerContainerContextMismatchError } from "./node-worker-container-lifecycle.js";
import { createNodeWorkerSupervisor } from "./node-worker-supervisor.js";
import { prepareNodeHostRuntime } from "./runtime.js";

const mocks = vi.hoisted(() => ({
  checkWorkspaceAdmission: vi.fn(async () => undefined),
  closeWorkerSupervisor: vi.fn<() => Promise<void>>(async () => undefined),
  initializeWorkerSupervisor: vi.fn(async () => undefined),
  handleInvoke: vi.fn<typeof import("./invoke.js").handleInvoke>(async () => undefined),
  resolveContainerEngine: vi.fn(async (_options?: { env?: NodeJS.ProcessEnv }) => ({
    id: "docker" as const,
    command: "docker",
    target: "e".repeat(64),
  })),
}));

vi.mock("../infra/path-env.js", () => ({ ensureOpenClawCliOnPath: vi.fn() }));
vi.mock("./invoke.js", () => ({ handleInvoke: mocks.handleInvoke }));
vi.mock("./mcp.js", () => ({
  startNodeHostMcpManager: vi.fn(async () => ({
    descriptors: [],
    close: vi.fn(async () => undefined),
  })),
}));
vi.mock("./node-worker-container-engine.js", () => ({
  resolveNodeWorkerContainerEngine: mocks.resolveContainerEngine,
}));
vi.mock("./node-worker-supervisor.js", () => ({
  createNodeWorkerSupervisor: vi.fn(() => ({
    initialize: mocks.initializeWorkerSupervisor,
    retireIdle: vi.fn(async () => undefined),
    close: mocks.closeWorkerSupervisor,
  })),
}));
vi.mock("./node-worker-workspace.js", () => ({
  NodeWorkerWorkspaceRuntime: class {
    readonly exec = vi.fn();
    readonly checkAdmission = mocks.checkWorkspaceAdmission;
  },
}));
vi.mock("./plugin-node-host.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./plugin-node-host.js")>()),
  ensureNodeHostPluginRegistry: vi.fn(async () => undefined),
  hasRegisteredNodeHostCommandActiveWork: vi.fn(() => false),
  isRegisteredNodeHostCommandDuplex: vi.fn(() => false),
  notifyRegisteredNodeHostCommandDisconnect: vi.fn(async () => undefined),
  listRegisteredNodeHostCapsAndCommands: vi.fn(() => ({
    caps: [],
    commands: [],
    nodePluginTools: [],
  })),
}));
vi.mock("./skills.js", () => ({ scanNodeHostedSkills: vi.fn(() => []) }));

const client = { request: vi.fn(async () => ({})) } as unknown as NodeHostClient;
const tempDirs = useAutoCleanupTempDirTracker((cleanup) => afterEach(cleanup));

beforeEach(() => {
  vi.clearAllMocks();
  mockProcessPlatform("linux");
  mocks.checkWorkspaceAdmission.mockReset().mockResolvedValue(undefined);
  mocks.closeWorkerSupervisor.mockReset().mockResolvedValue(undefined);
  mocks.initializeWorkerSupervisor.mockReset().mockResolvedValue(undefined);
});

afterEach(restoreTimersAndMocks);

function prepareWorkerRuntime(
  isolation?: "container",
  options: {
    enabled?: boolean;
    forceWorkerRuns?: boolean;
    containerImage?: string;
  } = {},
) {
  const { enabled = true, containerImage, ...runtimeOptions } = options;
  const workerRuns = { enabled, isolation, containerImage };
  return prepareNodeHostRuntime({
    config:
      !enabled || isolation === "container"
        ? configThatRejectsModelAccess(workerRuns)
        : { nodeHost: { skills: { enabled: false }, workerRuns } },
    env: { PATH: "/usr/bin" },
    ...runtimeOptions,
  });
}

function configThatRejectsModelAccess(workerRuns: {
  enabled: boolean;
  isolation?: "container";
  containerImage?: string;
}): OpenClawConfig {
  const config: OpenClawConfig = {
    nodeHost: { skills: { enabled: false }, workerRuns },
  };
  Object.defineProperty(config, "models", {
    get() {
      throw new Error("native inference inspected models outside its launch boundary");
    },
  });
  return config;
}

describe("node-host worker manifest", () => {
  it.each([
    ["linux", undefined, undefined, true],
    ["darwin", undefined, undefined, true],
    ["win32", undefined, undefined, false],
    ["win32", true, undefined, true],
    ["linux", false, undefined, false],
    ["linux", undefined, ["system.which"], false],
  ] as const)("hosts sessions on %s with enabled=%s and commands=%s: %s", async (...row) => {
    const [platform, enabled, commands, hosts] = row;
    mockProcessPlatform(platform);
    const prepared = await prepareNodeHostRuntime({
      config: { nodeHost: { skills: { enabled: false }, workerRuns: { enabled } } },
      env: { PATH: "/usr/bin" },
      ...(commands ? { commands: [...commands] } : {}),
    });
    expect(prepared.workerHostingEnabled).toBe(hosts);
  });

  it("captures MCP permission when a launch arrives before queued command dispatch", async () => {
    const capture = createDiagnosticLogRecordCapture();
    setLoggerOverride({
      level: "debug",
      consoleLevel: "silent",
      file: path.join(tempDirs.make("worker-launch-ingress-"), "node.log"),
    });
    onTestFinished(() => {
      capture.cleanup();
      setLoggerOverride(null);
    });
    const prepared = await prepareNodeHostRuntime({
      config: {
        nodeHost: {
          workerRuns: { enabled: true },
          mcp: { servers: { fixture: { command: "fixture-mcp" } } },
        },
      },
      env: { PATH: "/usr/bin" },
      receivesLocalMcpPolicy: true,
    });
    expect(prepared.localMcpEnabled).toBe(true);
    const ready = createDeferred();
    const runtime = prepared.start({ client, onInventoryChanged: () => ready.resolve() });
    try {
      await ready.promise;
      const launch = {
        id: "queued",
        nodeId: "worker",
        command: NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND,
        idempotencyKey: "launch-queued",
      };
      runtime.setLocalMcpAllowed(true);
      const pending = runtime.invoke(launch);
      expect(mocks.handleInvoke).not.toHaveBeenCalled();
      runtime.setLocalMcpAllowed(false);
      runtime.setLocalMcpAllowed(true);
      await pending;
      await runtime.invoke({ ...launch, id: "fresh" });
      const contexts = mocks.handleInvoke.mock.calls.map((call) => call[4]);
      expect(contexts.map((ctx) => ctx?.localMcp?.signal.aborted)).toEqual([true, false]);
      expect(contexts.map((ctx) => ctx?.signal?.aborted)).toEqual([false, false]);
      await capture.flush();
      expect(
        capture.records
          .filter((record) => record.message === "Worker launch phase")
          .map((record) => record.attributes),
      ).toEqual(
        ["queued", "fresh"].map((invokeId) => ({
          subsystem: "node/worker",
          phase: "rpc-received",
          invokeId,
          launchId: "launch-queued",
        })),
      );
    } finally {
      await runtime.close();
    }
  });

  it.each([
    { enabled: false, isolation: "none" as const },
    { enabled: true, isolation: "container" as const },
  ])("does not capture dedicated transport for %j", async (workerRuns) => {
    const prepared = await prepareNodeHostRuntime({
      config: { nodeHost: { skills: { enabled: false }, workerRuns } },
      ephemeral: true,
      env: { PATH: "/usr/bin", IDENTITY_HEADER: "synthetic-unadmitted-header" },
    });
    const runtime = prepared.start({ client });
    try {
      expect(prepared.workerHostingEnabled).toBe(workerRuns.enabled);
      for (const [options] of vi.mocked(createNodeWorkerSupervisor).mock.calls) {
        expect(options?.managedIdentityTransport).toBeUndefined();
        expect(options?.platformTrust).toBeUndefined();
      }
    } finally {
      await runtime.close();
    }
  });
  it("advertises native inference after unisolated worker hosting is admitted", async () => {
    const prepared = await prepareNodeHostRuntime({
      config: {
        nodeHost: {
          skills: { enabled: false },
          workerRuns: { enabled: true, isolation: "none" },
        },
        models: {
          providers: {
            local: {
              apiKey: "synthetic-native-key",
              api: "openai-completions",
              baseUrl: "https://model.example.test/v1",
              models: [
                {
                  id: "model-1",
                  name: "Model 1",
                  contextWindow: 8192,
                  maxTokens: 1024,
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                },
              ],
            },
          },
        },
      },
      env: { PATH: "/usr/bin" },
    });
    expect(prepared.nativeInferenceEnabled).toBe(true);

    const runtime = prepared.start({ client });
    await runtime.close();
  });

  it("keeps container hosting opted out without probing an engine or reporting a failure", async () => {
    const prepared = await prepareWorkerRuntime("container", { enabled: false });
    const onWorkerHostingDisabled = vi.fn();
    const runtime = prepared.start({ client, onWorkerHostingDisabled });
    try {
      expect(prepared.workerHostingEnabled).toBe(false);
      expect(prepared.nativeInferenceEnabled).toBe(false);
      expect(prepared.workerHostingDisabledReason).toBeUndefined();
      expect(mocks.resolveContainerEngine).not.toHaveBeenCalled();
      expect(createNodeWorkerSupervisor).not.toHaveBeenCalled();
      expect(onWorkerHostingDisabled).not.toHaveBeenCalled();
    } finally {
      await runtime.close();
    }
  });

  it("disables hosting before engine discovery when workspace admission fails", async () => {
    const reason =
      "State directory /srv/node-state is group-writable; run chmod go-w /srv/node-state";
    mocks.checkWorkspaceAdmission.mockRejectedValueOnce(new Error(reason));
    const prepared = await prepareWorkerRuntime("container");
    expect(prepared.workerHostingEnabled).toBe(false);
    expect(prepared.nativeInferenceEnabled).toBe(false);
    expect(prepared.workerHostingDisabledReason).toBe(reason);
    expect(mocks.resolveContainerEngine).not.toHaveBeenCalled();
    const runtime = prepared.start({ client });
    expect(createNodeWorkerSupervisor).not.toHaveBeenCalled();
    await runtime.close();
  });

  it("disables container-isolated hosting on Windows before probing or advertising an engine", async () => {
    mockProcessPlatform("win32");
    const prepared = await prepareWorkerRuntime("container");

    expect(prepared.workerHostingEnabled).toBe(false);
    expect(prepared.workerHostingDisabledReason).toMatch(/windows.*(?:linux|macos)/iu);
    expect(mocks.resolveContainerEngine).not.toHaveBeenCalled();
    expect(createNodeWorkerSupervisor).not.toHaveBeenCalled();
    const runtime = prepared.start({ client });
    expect(createNodeWorkerSupervisor).not.toHaveBeenCalled();
    await runtime.close();
  });

  it("resolves the container engine once and passes its exact identity to the supervisor", async () => {
    mocks.initializeWorkerSupervisor.mockImplementationOnce(async () => {
      const options = vi.mocked(createNodeWorkerSupervisor).mock.calls[0]?.[0];
      options?.onCapacityChanged?.({ total: 3, available: 0 });
      options?.onCapacityChanged?.({ total: 3, available: 3 });
    });
    const prepared = await prepareWorkerRuntime("container", {
      containerImage: "registry.example/openclaw-worker:22",
    });

    expect(prepared.workerHostingEnabled).toBe(true);
    expect(prepared.nativeInferenceEnabled).toBe(false);
    expect(mocks.resolveContainerEngine).toHaveBeenCalledOnce();
    expect(mocks.initializeWorkerSupervisor).toHaveBeenCalledOnce();
    const onRunnerCapacityChanged = vi.fn();
    const runtime = prepared.start({ client, onRunnerCapacityChanged });

    expect(createNodeWorkerSupervisor).toHaveBeenCalledWith(
      expect.objectContaining({
        containerEngine: { id: "docker", command: "docker", target: "e".repeat(64) },
        containerImage: "registry.example/openclaw-worker:22",
      }),
    );
    expect(mocks.resolveContainerEngine).toHaveBeenCalledOnce();
    expect(mocks.initializeWorkerSupervisor).toHaveBeenCalledOnce();
    expect(onRunnerCapacityChanged).toHaveBeenCalledExactlyOnceWith({ total: 3, available: 3 });
    await runtime.close();
  });

  it("retains container hosting after failed reconciliation and recovers its capacity on start", async () => {
    mocks.initializeWorkerSupervisor
      .mockRejectedValueOnce(new Error("orphan sweep failed"))
      .mockImplementationOnce(async () => {
        const options = vi.mocked(createNodeWorkerSupervisor).mock.calls[0]?.[0];
        options?.onCapacityChanged?.({ total: 2, available: 0 });
        options?.onCapacityChanged?.({ total: 2, available: 2 });
      });

    const prepared = await prepareWorkerRuntime("container");

    expect(prepared.workerHostingEnabled).toBe(true);
    expect(prepared.workerHostingDisabledReason).toBeUndefined();
    expect(mocks.closeWorkerSupervisor).not.toHaveBeenCalled();
    expect(mocks.initializeWorkerSupervisor).toHaveBeenCalledOnce();
    const onRunnerCapacityChanged = vi.fn();
    const runtime = prepared.start({ client, onRunnerCapacityChanged });

    await vi.waitFor(() =>
      expect(onRunnerCapacityChanged).toHaveBeenLastCalledWith({ total: 2, available: 2 }),
    );
    expect(onRunnerCapacityChanged.mock.calls).toEqual([
      [{ total: 2, available: 0 }],
      [{ total: 2, available: 2 }],
    ]);
    expect(mocks.initializeWorkerSupervisor).toHaveBeenCalledTimes(2);
    expect(createNodeWorkerSupervisor).toHaveBeenCalledOnce();
    await runtime.close();
    expect(mocks.closeWorkerSupervisor).toHaveBeenCalledOnce();
  });

  it("keeps a container engine-context mismatch permanently and actionably disabled", async () => {
    const mismatch = new NodeWorkerContainerContextMismatchError(
      "node worker launch launch-1 belongs to a different docker engine or daemon; restore its original engine context before enabling worker hosting",
    );
    mocks.initializeWorkerSupervisor.mockRejectedValueOnce(mismatch);

    const prepared = await prepareWorkerRuntime("container");

    expect(prepared.workerHostingEnabled).toBe(false);
    expect(prepared.workerHostingDisabledReason).toBe(mismatch.message);
    expect(mocks.initializeWorkerSupervisor).toHaveBeenCalledOnce();
    expect(mocks.closeWorkerSupervisor).toHaveBeenCalledOnce();
    const onRunnerCapacityChanged = vi.fn();
    const runtime = prepared.start({ client, onRunnerCapacityChanged });

    expect(createNodeWorkerSupervisor).toHaveBeenCalledOnce();
    expect(onRunnerCapacityChanged).not.toHaveBeenCalled();
    await runtime.invoke({ id: "after-mismatch", nodeId: "node-1", command: "system.which" });
    expect(await runtime.tryPauseForUpdate()).toBe(false);
    await runtime.close();
    expect(mocks.closeWorkerSupervisor).toHaveBeenCalledOnce();
  });

  it("keeps foreign container ownership busy after cleanup fails", async () => {
    const mismatch = new NodeWorkerContainerContextMismatchError(
      "node worker launch launch-1 belongs to a different docker engine or daemon; restore its original engine context before enabling worker hosting",
    );
    mocks.initializeWorkerSupervisor
      .mockRejectedValueOnce(new Error("launch journal temporarily unavailable"))
      .mockRejectedValueOnce(mismatch);
    const retired = createDeferred();
    mocks.closeWorkerSupervisor.mockImplementationOnce(async () => await retired.promise);

    const prepared = await prepareWorkerRuntime("container");

    expect(prepared.workerHostingEnabled).toBe(true);
    const onWorkerHostingDisabled = vi.fn();
    const runtime = prepared.start({ client, onWorkerHostingDisabled });

    await vi.waitFor(() =>
      expect(onWorkerHostingDisabled).toHaveBeenCalledExactlyOnceWith(mismatch.message),
    );
    expect(mocks.initializeWorkerSupervisor).toHaveBeenCalledTimes(2);
    expect(mocks.closeWorkerSupervisor).toHaveBeenCalledOnce();
    expect(await runtime.tryPauseForUpdate()).toBe(false);
    retired.reject(new Error("container cleanup failed"));
    await runtime.invoke({ id: "after-retirement", nodeId: "node-1", command: "system.which" });
    expect(mocks.handleInvoke).toHaveBeenCalledOnce();
    expect(await runtime.tryPauseForUpdate()).toBe(false);
    await runtime.close();
    expect(mocks.closeWorkerSupervisor).toHaveBeenCalledOnce();
  });

  it("retries non-container reconciliation after a bounded delay before publishing capacity", async () => {
    vi.useFakeTimers();
    mocks.initializeWorkerSupervisor
      .mockRejectedValueOnce(new Error("launch journal temporarily unavailable"))
      .mockImplementationOnce(async () => {
        const options = vi.mocked(createNodeWorkerSupervisor).mock.calls[0]?.[0];
        options?.onCapacityChanged?.({ total: 2, available: 2 });
      });
    const prepared = await prepareWorkerRuntime();
    const onRunnerCapacityChanged = vi.fn();
    const runtime = prepared.start({ client, onRunnerCapacityChanged });

    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.initializeWorkerSupervisor).toHaveBeenCalledOnce();
    expect(onRunnerCapacityChanged).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(mocks.initializeWorkerSupervisor).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);

    expect(mocks.initializeWorkerSupervisor).toHaveBeenCalledTimes(2);
    expect(onRunnerCapacityChanged).toHaveBeenCalledExactlyOnceWith({ total: 2, available: 2 });
    await runtime.close();
  });

  it("cancels pending reconciliation retries and closes its supervisor exactly once", async () => {
    vi.useFakeTimers();
    mocks.initializeWorkerSupervisor.mockRejectedValueOnce(new Error("launch journal unavailable"));
    const prepared = await prepareWorkerRuntime();
    const runtime = prepared.start({ client });
    await vi.advanceTimersByTimeAsync(0);

    const closing = runtime.close();
    expect(runtime.close()).toBe(closing);
    await closing;
    await vi.advanceTimersByTimeAsync(10_000);

    expect(mocks.initializeWorkerSupervisor).toHaveBeenCalledOnce();
    expect(mocks.closeWorkerSupervisor).toHaveBeenCalledOnce();
  });
});

it.each([undefined, [], ["~/projects"]])(
  "advertises device-folder capability only when node-local consent permits it (%j)",
  async (folders) => {
    const prepared = await prepareNodeHostRuntime({
      config: { nodeHost: { skills: { enabled: false }, workerRuns: { enabled: true, folders } } },
      env: { PATH: "/usr/bin" },
    });
    expect(prepared.deviceFoldersEnabled).toBe(folders?.length !== 0 ? true : undefined);
  },
);
