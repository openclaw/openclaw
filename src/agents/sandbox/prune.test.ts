import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  nextEventLoopTurn,
  withinTest,
} from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import type { SandboxRegistryEntry } from "./registry.js";
import { acquireSandboxGatewayOwner } from "./registry.test-support.js";
import { captureSandboxStateOwner } from "./state-owner.js";

let maybePruneSandboxes: typeof import("./prune.js").maybePruneSandboxes;
let BROWSER_BRIDGES: typeof import("./browser-bridges.js").BROWSER_BRIDGES;
let management: typeof import("./manage.js");
const processMocks = vi.hoisted(() => ({ listExecSessionsForCancellation: vi.fn() }));
vi.mock("../bash-process-registry.js", async (original) => ({
  ...(await original<typeof import("../bash-process-registry.js")>()),
  ...processMocks,
}));
const roots = useAutoCleanupTempDirTracker(afterEach);
const browserDocker = vi.hoisted(() => ({
  clearDockerIdleStop: vi.fn(),
  pendingDockerIdleStop: vi.fn(),
  containerState: vi.fn(),
  execContainer: vi.fn(),
  DOCKER_SANDBOX_ENGINE: { id: "docker" },
}));
vi.mock("./docker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./docker.js")>()),
  ...browserDocker,
}));

const { configMocks, backendMocks, registryMocks, runtimeMocks, bridgeMocks, persistentExecMocks } =
  vi.hoisted(() => ({
    configMocks: { getRuntimeConfig: vi.fn() },
    backendMocks: {
      removeRuntime: vi.fn(),
      describeRuntime: vi.fn(),
      stopRuntime: vi.fn(),
    },
    registryMocks: {
      assertSandboxBrowserRegistryEntryCurrent: vi.fn(),
      readBrowserRegistry: vi.fn(),
      readRegistry: vi.fn(),
      readRegistryEntry: vi.fn(),
      updateRegistry: vi.fn(),
      removeBrowserRegistryEntry: vi.fn(),
      removeRegistryEntry: vi.fn(),
    },
    runtimeMocks: { error: vi.fn() },
    bridgeMocks: { stopBrowserBridgeServer: vi.fn() },
    persistentExecMocks: {
      hasSandboxPersistentExecCustody: vi.fn(),
      recoverSandboxPersistentExecOrphans:
        vi.fn<typeof import("./persistent-exec.js").recoverSandboxPersistentExecOrphans>(),
    },
  }));

vi.mock("../../config/config.js", () => ({
  getRuntimeConfig: configMocks.getRuntimeConfig,
}));

vi.mock("../../runtime.js", () => ({
  defaultRuntime: runtimeMocks,
}));

// mock-isolation: Pruning uses synthetic managers without loading native Docker/Podman backends.
vi.mock("./docker-backend.js", () => ({
  createDockerSandboxBackend: vi.fn(),
  createPodmanSandboxBackend: vi.fn(),
  dockerSandboxBackendManager: backendMocks,
  podmanSandboxBackendManager: { describeRuntime: vi.fn(), removeRuntime: vi.fn() },
}));

// mock-isolation: Persistent-exec tests own recovery; this fixture proves pruning continues after failure.
vi.mock("./persistent-exec.js", () => persistentExecMocks);

// mock-isolation: Prune selection uses synthetic rows; worker predicate behavior lives in registry tests.
vi.mock("./registry.js", () => ({
  assertSandboxRegistryRetirementCurrent: (_kind: string, current: unknown) =>
    registryMocks.assertSandboxBrowserRegistryEntryCurrent(current),
  ...registryMocks,
  removeSandboxRegistryGeneration: (
    _kind: string,
    current: SandboxRegistryEntry,
    assertCurrent?: () => void,
  ) => {
    assertCurrent?.();
    return registryMocks.removeBrowserRegistryEntry(current.containerName);
  },
  removeSandboxRegistryRuntime: async (
    current: SandboxRegistryEntry,
    removeRuntime: (current: SandboxRegistryEntry) => Promise<void>,
  ) => {
    await removeRuntime(current);
    await registryMocks.removeRegistryEntry(current.containerName);
  },
  withSandboxRegistryEntryLock: async (
    _entry: SandboxRegistryEntry,
    operation: () => Promise<unknown>,
  ) => operation(),
}));

vi.mock("../../plugin-sdk/browser-bridge.js", () => ({
  stopBrowserBridgeServer: bridgeMocks.stopBrowserBridgeServer,
}));

const prunePolicy = { idleHours: 1, maxAgeDays: 0 };
const pruneConfig: OpenClawConfig = {
  agents: { defaults: { sandbox: { mode: "all", prune: prunePolicy } } },
};
const browserEntry = (image = "openclaw-sandbox-browser:trixie-slim") => ({
  ...entry("browser-1", "coder", { image }),
  cdpPort: 9222,
});
function cacheBrowser(key: string | DisposableStack = "agent:coder:main") {
  const cached = {
    scopeKey: typeof key === "string" ? key : "agent:coder:main",
    containerName: "browser-1",
    bridge: { server: {} } as never,
  };
  BROWSER_BRIDGES.set(key, cached);
  return cached;
}
function expectBrowserRetained(cached: ReturnType<typeof cacheBrowser>) {
  expect(BROWSER_BRIDGES.get("agent:coder:main")).toBe(cached);
  expect(backendMocks.removeRuntime).not.toHaveBeenCalled();
  expect(registryMocks.removeBrowserRegistryEntry).not.toHaveBeenCalled();
}
function entry(
  containerName: string,
  agentId = "main",
  overrides: Partial<SandboxRegistryEntry> = {},
) {
  return {
    containerName,
    backendId: "docker",
    sessionKey: `agent:${agentId}:main`,
    createdAtMs: Date.now() - 4 * 60 * 60 * 1000,
    lastUsedAtMs: Date.now() - 2 * 60 * 60 * 1000,
    image: "openclaw-sandbox:trixie-slim",
    ...overrides,
  };
}

beforeEach(async () => {
  vi.resetModules();
  browserDocker.clearDockerIdleStop.mockReset();
  browserDocker.pendingDockerIdleStop.mockReset();
  browserDocker.containerState.mockReset();
  browserDocker.execContainer.mockReset();
  for (const mock of [configMocks, registryMocks, runtimeMocks, bridgeMocks]) {
    Object.values(mock).forEach((fn) => fn.mockReset());
  }
  backendMocks.removeRuntime.mockReset().mockResolvedValue(undefined);
  backendMocks.stopRuntime.mockReset().mockResolvedValue(undefined);
  backendMocks.describeRuntime.mockReset().mockResolvedValue({
    running: true,
    actualConfigLabel: "openclaw-sandbox-browser:trixie-slim",
    configLabelMatch: true,
  });
  bridgeMocks.stopBrowserBridgeServer.mockResolvedValue(undefined);
  persistentExecMocks.recoverSandboxPersistentExecOrphans.mockReset().mockResolvedValue(undefined);
  persistentExecMocks.hasSandboxPersistentExecCustody.mockReset().mockResolvedValue(false);
  processMocks.listExecSessionsForCancellation.mockReset().mockReturnValue([]);
  registryMocks.readRegistryEntry.mockImplementation(async (name: string) =>
    (await registryMocks.readRegistry()).entries.find(
      (candidate: SandboxRegistryEntry) => candidate.containerName === name,
    ),
  );

  configMocks.getRuntimeConfig.mockReturnValue({});
  registryMocks.readBrowserRegistry.mockResolvedValue({ entries: [] });
  registryMocks.readRegistry.mockResolvedValue({ entries: [entry("sandbox-1")] });
  ({ BROWSER_BRIDGES } = await import("./browser-bridges.js"));
  BROWSER_BRIDGES.clear();
  ({ maybePruneSandboxes } = await import("./prune.js"));
  management = await import("./manage.js");
});

describe("maybePruneSandboxes", () => {
  it.skipIf(process.platform === "win32")(
    "keeps scheduled pruning bound to its captured state alias",
    async () => {
      const first = roots.make("sandbox-prune-first-");
      const second = roots.make("sandbox-prune-second-");
      const alias = path.join(roots.make("sandbox-prune-alias-"), "selected");
      await fs.symlink(first, alias, "dir");
      await withEnvAsync({ OPENCLAW_STATE_DIR: alias }, async () => {
        using firstOwner = acquireSandboxGatewayOwner(first);
        const captured = await captureSandboxStateOwner();
        await fs.unlink(alias);
        await fs.symlink(second, alias, "dir");
        using _ = acquireSandboxGatewayOwner(second);
        firstOwner.assertCurrent();
        const { runSandboxPrune } = await import("./prune.js");
        await expect(runSandboxPrune(captured.assertCurrent, {}, captured)).rejects.toMatchObject({
          code: "GATEWAY_STATE_OWNER_REQUIRED",
        });
        expect(registryMocks.readRegistry).not.toHaveBeenCalled();
        expect(backendMocks.removeRuntime).not.toHaveBeenCalled();
      });
    },
  );

  it("advances past more than a batch of persistently failing runtimes", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const entries: SandboxRegistryEntry[] = Array.from({ length: 70 }, (_, index) =>
      entry(`idle-${String(index).padStart(2, "0")}`, "main", {
        lastUsedAtMs: now - 20 * 60 * 1000,
      }),
    );
    configMocks.getRuntimeConfig.mockReturnValue({
      agents: { defaults: { sandbox: { prune: { idleHours: 0, maxAgeDays: 0 } } } },
    });
    registryMocks.readRegistry.mockImplementation(async () => ({ entries }));
    registryMocks.updateRegistry.mockImplementation(async (updated: SandboxRegistryEntry) => {
      entries[entries.findIndex((row) => row.containerName === updated.containerName)] = updated;
    });
    backendMocks.stopRuntime.mockImplementation(async (row: SandboxRegistryEntry) => {
      if (row.containerName < "idle-40") {
        throw new Error("recorded engine unavailable");
      }
    });
    for (let pass = 0; pass < 3; pass++) {
      const before = backendMocks.stopRuntime.mock.calls.length;
      await maybePruneSandboxes();
      expect(backendMocks.stopRuntime.mock.calls.length - before).toBe(32);
      now += 5 * 60 * 1000;
    }
    expect(entries.slice(40).every((row) => row.idleStoppedAtLastUsedMs === row.lastUsedAtMs)).toBe(
      true,
    );
    expect(entries.slice(0, 40).every((row) => row.idleStoppedAtLastUsedMs === undefined)).toBe(
      true,
    );
  });

  it("drains idle backlogs in bounded passes without charging protected work or skipping failures", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const entries: SandboxRegistryEntry[] = Array.from({ length: 36 }, (_, index) =>
      entry(`idle-${index}`, "main", { lastUsedAtMs: now - 20 * 60 * 1000 }),
    );
    configMocks.getRuntimeConfig.mockReturnValue({
      agents: { defaults: { sandbox: { prune: { idleHours: 0, maxAgeDays: 0 } } } },
    });
    processMocks.listExecSessionsForCancellation.mockReturnValue([
      { sandboxContainerName: "idle-0", exited: false },
    ]);
    registryMocks.readRegistry.mockImplementation(async () => ({ entries }));
    registryMocks.updateRegistry.mockImplementation(async (updated: SandboxRegistryEntry) => {
      entries[entries.findIndex((row) => row.containerName === updated.containerName)] = updated;
    });
    backendMocks.stopRuntime.mockRejectedValueOnce(new Error("engine busy"));
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).toHaveBeenCalledTimes(32);
    expect(entries.filter((row) => row.idleStoppedAtLastUsedMs === row.lastUsedAtMs)).toHaveLength(
      31,
    );
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).toHaveBeenCalledTimes(32);
    now += 5 * 60 * 1000;
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).toHaveBeenCalledTimes(36);
    expect(entries.filter((row) => row.idleStoppedAtLastUsedMs === row.lastUsedAtMs)).toHaveLength(
      35,
    );
    expect(entries[0]!.idleStoppedAtLastUsedMs).toBeUndefined();
  });

  it("reconsiders a refused Docker start after persistent custody ends without restamping use", async () => {
    const clock = vi.spyOn(Date, "now");
    let now = Date.now();
    clock.mockImplementation(() => now);
    const stamp = now - 16 * 60 * 1000;
    const runtime = entry("restarted", "main", {
      lastUsedAtMs: stamp,
      idleStoppedAtLastUsedMs: stamp,
    });
    registryMocks.readRegistry.mockResolvedValue({ entries: [runtime] });
    const pending = { entry: runtime, id: "a".repeat(64), startedAt: new Date().toISOString() };
    browserDocker.pendingDockerIdleStop.mockReturnValue(pending);
    persistentExecMocks.hasSandboxPersistentExecCustody.mockResolvedValueOnce(true);
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).not.toHaveBeenCalled();
    now += 6 * 60 * 1000;
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).toHaveBeenCalledOnce();
    expect(backendMocks.stopRuntime.mock.calls[0]?.[3]).toBe(pending);
    expect(browserDocker.clearDockerIdleStop).toHaveBeenCalledWith(runtime);
    expect(registryMocks.updateRegistry).not.toHaveBeenCalled();
  });

  it("stops idle containers once, retaining their workspace and active runtime custody", async () => {
    const { acquireSandboxRuntimeUse } = await import("./registry-lifecycle.js");
    const clock = vi.spyOn(Date, "now");
    let now = Date.now();
    clock.mockImplementation(() => now);
    let runtime: SandboxRegistryEntry = entry("idle-runtime", "main", {
      lastUsedAtMs: now - 14 * 60 * 1000,
      workspaceDir: "/synthetic/persistent-workspace",
    });
    configMocks.getRuntimeConfig.mockReturnValue({
      agents: { defaults: { sandbox: { prune: { idleHours: 0, maxAgeDays: 0 } } } },
    });
    registryMocks.readRegistry.mockImplementation(async () => ({ entries: [runtime] }));
    registryMocks.updateRegistry.mockImplementation(async (updated: SandboxRegistryEntry) => {
      runtime = updated;
    });
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).not.toHaveBeenCalled();
    const held = await acquireSandboxRuntimeUse({ workspaceDir: runtime.workspaceDir! });
    now += 6 * 60 * 1000;
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).not.toHaveBeenCalled();
    held[Symbol.dispose]();
    processMocks.listExecSessionsForCancellation.mockReturnValue([
      { sandboxContainerName: runtime.containerName, agentId: "main", exited: false },
    ]);
    now += 6 * 60 * 1000;
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).not.toHaveBeenCalled();
    processMocks.listExecSessionsForCancellation.mockReturnValue([
      { sandboxContainerName: "another-runtime", agentId: "main", exited: false },
    ]);
    persistentExecMocks.hasSandboxPersistentExecCustody.mockResolvedValueOnce(true);
    now += 6 * 60 * 1000;
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).not.toHaveBeenCalled();
    backendMocks.stopRuntime.mockRejectedValueOnce(new Error("stop timed out"));
    now += 6 * 60 * 1000;
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).toHaveBeenCalledOnce();
    expect(runtime.runtimeState).toBeUndefined();
    expect(runtimeMocks.error).toHaveBeenCalledWith(
      "Sandbox maintenance failed for idle-runtime: stop timed out",
    );
    now += 6 * 60 * 1000;
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).toHaveBeenCalledTimes(2);
    expect(runtime).toMatchObject({
      idleStoppedAtLastUsedMs: runtime.lastUsedAtMs,
      workspaceDir: "/synthetic/persistent-workspace",
    });
    now += 6 * 60 * 1000;
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).toHaveBeenCalledTimes(2);
    runtime = { ...runtime, lastUsedAtMs: now };
    now += 20 * 60 * 1000;
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).toHaveBeenCalledTimes(3);
    expect(backendMocks.removeRuntime).not.toHaveBeenCalled();
    expect(registryMocks.removeRegistryEntry).not.toHaveBeenCalled();
  });

  it.each([
    { idleHours: 1, maxAgeDays: 0 },
    { idleHours: 0, maxAgeDays: 1 },
  ])("rechecks shared runtime expiry without another start (%j)", async (prune) => {
    const { acquireSandboxRuntimeUse, prepareSandboxRegistryClose } =
      await import("./registry-lifecycle.js");
    const { scheduleSandboxPrune } = await import("./prune.js");
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const gateway = prepareSandboxRegistryClose();
    const held = await acquireSandboxRuntimeUse({ scopeKey: "shared" });
    configMocks.getRuntimeConfig.mockReturnValue({
      agents: { defaults: { sandbox: { mode: "all", prune } } },
    });
    registryMocks.readRegistry.mockResolvedValue({
      entries: [
        entry("shared-runtime", "main", {
          sessionKey: "shared",
          createdAtMs: Date.now() - 2 * 86_400_000,
        }),
      ],
    });
    try {
      scheduleSandboxPrune(() => {});
      await maybePruneSandboxes();
      expect(backendMocks.removeRuntime).not.toHaveBeenCalled();
      held[Symbol.dispose]();
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      await expect.poll(() => backendMocks.removeRuntime.mock.calls.length).toBe(1);
      await gateway.drain();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      held[Symbol.dispose]();
      await gateway.drain();
      vi.useRealTimers();
    }
  });

  function idleBrowser(timeoutMs?: number) {
    const browser = { ...browserEntry(), workspaceDir: "/synthetic/legacy-workspace" };
    const pending = {
      id: "a".repeat(64),
      startedAt: "2026-01-01T00:00:00Z",
      entry: browser,
    };
    const observed = { exists: true, running: true, ...pending };
    browserDocker.containerState.mockResolvedValue(observed);
    registryMocks.readRegistry.mockResolvedValue({ entries: [] });
    registryMocks.readBrowserRegistry.mockResolvedValue({ entries: [browser] });
    configMocks.getRuntimeConfig.mockReturnValue({
      timeouts: timeoutMs === undefined ? {} : { "sandbox.browser-idle-stop": timeoutMs },
      agents: { defaults: { sandbox: { mode: "all", prune: { idleHours: 0, maxAgeDays: 0 } } } },
    });
    return { browser, pending, observed };
  }

  it.each([
    ["inspect", undefined, 30_000, []],
    ["exec", 400, 400, ["exec"]],
    ["stop", 60_000, 60_000, ["exec", "stop"]],
  ] as const)(
    "keeps the browser refusal when the idle deadline expires during %s",
    async (step, configured, budget, commands) => {
      const { pending, observed } = idleBrowser(configured);
      browserDocker.pendingDockerIdleStop.mockReturnValue(pending);
      const deadline = new AbortController();
      using timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      if (step === "inspect") {
        browserDocker.containerState.mockImplementationOnce(async () => {
          deadline.abort();
          return observed;
        });
      }
      browserDocker.execContainer.mockImplementation(async (_engine, [command]: string[]) => {
        if (command === step) {
          deadline.abort();
        }
        return { stdout: "idle\n" };
      });
      await maybePruneSandboxes();
      expect(timeout).toHaveBeenCalledExactlyOnceWith(budget);
      expect(deadline.signal.aborted).toBe(true);
      expect(browserDocker.execContainer.mock.calls.map(([, args]) => args[0])).toEqual(commands);
      for (const call of [
        ...browserDocker.containerState.mock.calls,
        ...browserDocker.execContainer.mock.calls,
      ]) {
        expect(call[2].signal).toBe(deadline.signal);
      }
      expect(browserDocker.clearDockerIdleStop).not.toHaveBeenCalled();
    },
  );

  it("releases the workspace before a slow bridge drains and leaves its replacement alone", async ({
    signal,
  }) => {
    const { acquireSandboxRuntimeUse } = await import("./registry-lifecycle.js");
    const { browser, pending } = idleBrowser(0);
    browserDocker.pendingDockerIdleStop.mockReturnValue(pending);
    browserDocker.execContainer.mockResolvedValue({ stdout: "idle\n" });
    const deadline = new AbortController();
    using timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    cacheBrowser();
    const drain = createEnteredGate();
    bridgeMocks.stopBrowserBridgeServer.mockImplementationOnce(drain.hold);
    const pruning = maybePruneSandboxes();
    try {
      await drain.waitForEntry(pruning, "bridge never started draining", signal);
      const waiting = acquireSandboxRuntimeUse({ workspaceDir: browser.workspaceDir });
      deadline.abort();
      using _ = await withinTest(waiting, signal);
      await pruning;
      const replacement = cacheBrowser();
      drain.release();
      await nextEventLoopTurn();
      expectBrowserRetained(replacement);
      expect(bridgeMocks.stopBrowserBridgeServer).toHaveBeenCalledOnce();
      expect(timeout).toHaveBeenCalledExactlyOnceWith(30_000);
      expect(browserDocker.containerState.mock.calls[0]?.[2].signal).toBe(deadline.signal);
      expect(browserDocker.execContainer.mock.calls.map(([, args]) => args[0])).toEqual(["exec"]);
      expect(browserDocker.execContainer.mock.calls[0]?.[2].signal).toBe(deadline.signal);
      expect(browserDocker.clearDockerIdleStop).not.toHaveBeenCalled();
    } finally {
      drain.release();
    }
  });

  it("waits for workspace use, commands and CDP clients before stopping a headless browser", async () => {
    const { acquireSandboxRuntimeUse } = await import("./registry-lifecycle.js");
    const { browser, pending, observed } = idleBrowser();
    let now = Date.now();
    using clock = vi.spyOn(Date, "now");
    const prune = () => {
      now += 5 * 60 * 1000;
      clock.mockReturnValue(now);
      return maybePruneSandboxes();
    };
    await prune();
    browserDocker.pendingDockerIdleStop.mockReturnValue(pending);
    {
      using _ = await acquireSandboxRuntimeUse({ workspaceDir: browser.workspaceDir });
      await prune();
    }
    persistentExecMocks.hasSandboxPersistentExecCustody.mockResolvedValueOnce(true);
    await prune();
    registryMocks.readBrowserRegistry.mockResolvedValue({
      entries: [{ ...browser, lastUsedAtMs: Date.now() }],
    });
    await prune();
    registryMocks.readBrowserRegistry.mockResolvedValue({ entries: [browser] });
    browserDocker.containerState.mockResolvedValueOnce({ ...observed, startedAt: "later" });
    await prune();
    expect(browserDocker.execContainer).not.toHaveBeenCalled();
    browserDocker.execContainer.mockResolvedValueOnce({ stdout: "active\n" });
    await prune();
    expect(browserDocker.execContainer.mock.calls.map(([, args]) => args[0])).toEqual(["exec"]);
    browserDocker.execContainer.mockResolvedValueOnce({ stdout: "idle\n" });
    await prune();
    expect(browserDocker.execContainer).toHaveBeenLastCalledWith(
      browserDocker.DOCKER_SANDBOX_ENGINE,
      ["stop", pending.id],
      expect.objectContaining({ assertCurrent: expect.any(Function) }),
    );
    expect(browserDocker.clearDockerIdleStop).toHaveBeenCalledExactlyOnceWith(browser);
    expect(backendMocks.removeRuntime).not.toHaveBeenCalled();
    expect(registryMocks.removeBrowserRegistryEntry).not.toHaveBeenCalled();
  });

  it("keeps an expired browser while its workspace is in use", async () => {
    const { acquireSandboxRuntimeUse } = await import("./registry-lifecycle.js");
    const browser = { ...browserEntry(), workspaceDir: "/synthetic/managed-workspace" };
    registryMocks.readRegistry.mockResolvedValue({ entries: [] });
    registryMocks.readBrowserRegistry.mockResolvedValue({ entries: [browser] });
    const cached = cacheBrowser();
    const held = await acquireSandboxRuntimeUse({ workspaceDir: browser.workspaceDir });
    try {
      await maybePruneSandboxes(pruneConfig);
      expectBrowserRetained(cached);
    } finally {
      held[Symbol.dispose]();
    }
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60 * 1000);
    await maybePruneSandboxes(pruneConfig);
    expect(backendMocks.removeRuntime).toHaveBeenCalledOnce();
  });

  it("rejects hosted custody released during registry inspection before runtime removal", async () => {
    const root = roots.make("sandbox-prune-custody-");
    await withEnvAsync({ OPENCLAW_STATE_DIR: root }, async () => {
      const owner = acquireSandboxGatewayOwner(root);
      const { assertCurrent } = await captureSandboxStateOwner();
      const registryRead = createEnteredGate();
      const staleRegistry = await registryMocks.readRegistry();
      registryMocks.readRegistry.mockImplementationOnce(async () => {
        await registryRead.wait();
        return staleRegistry;
      });
      const pruning = maybePruneSandboxes(pruneConfig, assertCurrent);
      try {
        await awaitGateBeforeSettlement(
          registryRead.entered,
          pruning,
          "Pruning skipped registry inspection",
        );
        owner.release();
        registryRead.release();
        const result = await pruning.catch((error: unknown) => error);
        expect(backendMocks.removeRuntime).not.toHaveBeenCalled();
        expect(registryMocks.removeRegistryEntry).not.toHaveBeenCalled();
        expect(result).toMatchObject({ code: "GATEWAY_STATE_OWNER_REQUIRED" });
      } finally {
        registryRead.release();
        await pruning.catch(() => {});
        owner.release();
      }
    });
  });

  it.each([false, true])("uses the owning prune policy (shared=%s)", async (shared) => {
    configMocks.getRuntimeConfig.mockReturnValue({
      agents: {
        defaults: {
          sandbox: { mode: "all", prune: { idleHours: shared ? 24 : 1, maxAgeDays: 0 } },
        },
        entries: {
          main: { sandbox: { prune: { idleHours: 1, maxAgeDays: 0 } } },
          work: { sandbox: { prune: { idleHours: 24, maxAgeDays: 0 } } },
        },
      },
    });
    registryMocks.readRegistry.mockResolvedValue({
      entries: shared
        ? [entry("shared-runtime", "main", { sessionKey: "shared" })]
        : [entry("main-container", "main"), entry("work-container", "work")],
    });
    registryMocks.readBrowserRegistry.mockResolvedValue({
      entries: shared
        ? []
        : [
            { ...entry("main-browser", "main"), cdpPort: 9222 },
            { ...entry("work-browser", "work"), cdpPort: 9223 },
          ],
    });
    await maybePruneSandboxes();
    expect(
      backendMocks.removeRuntime.mock.calls.map(([params]) => params.entry.containerName),
    ).toEqual(shared ? [] : ["main-container", "main-browser"]);
    expect(backendMocks.removeRuntime.mock.calls.map(([params]) => params.agentId)).toEqual(
      shared ? [] : ["main", "main"],
    );
    if (!shared) {
      expect(registryMocks.removeRegistryEntry).toHaveBeenCalledExactlyOnceWith("main-container");
      expect(registryMocks.removeBrowserRegistryEntry).toHaveBeenCalledExactlyOnceWith(
        "main-browser",
      );
    }
  });

  it.each(["orphan recovery", "runtime removal", "invalid timestamp"])(
    "settles registry cleanup after %s",
    async (scenario) => {
      const name = scenario === "invalid timestamp" ? "sandbox-out-of-range" : "sandbox-1";
      registryMocks.readRegistry.mockResolvedValue({
        entries: [
          entry(
            name,
            "main",
            scenario === "invalid timestamp"
              ? { createdAtMs: Date.now(), lastUsedAtMs: Number.MAX_SAFE_INTEGER }
              : {},
          ),
        ],
      });
      if (scenario === "orphan recovery") {
        persistentExecMocks.recoverSandboxPersistentExecOrphans.mockRejectedValueOnce(
          new Error("original Docker daemon unavailable"),
        );
      } else if (scenario === "runtime removal") {
        backendMocks.removeRuntime.mockRejectedValueOnce(new Error("docker rm failed"));
      }
      await maybePruneSandboxes(pruneConfig);
      if (scenario === "runtime removal") {
        expect(registryMocks.removeRegistryEntry).not.toHaveBeenCalled();
      } else {
        expect(backendMocks.removeRuntime).toHaveBeenCalledTimes(1);
        expect(registryMocks.removeRegistryEntry).toHaveBeenCalledWith(name);
      }
      const error =
        scenario === "runtime removal"
          ? "Sandbox maintenance failed for sandbox-1: docker rm failed"
          : "Sandbox stream allocation cleanup failed: original Docker daemon unavailable";
      if (scenario !== "invalid timestamp") {
        expect(runtimeMocks.error).toHaveBeenCalledWith(error);
      }
    },
  );
});

it.each(["prune", "management"] as const)(
  "retains browser custody until %s cleanup can retry",
  async (mode) => {
    registryMocks.readRegistry.mockResolvedValue({ entries: [] });
    registryMocks.readBrowserRegistry.mockResolvedValue({
      entries: [{ ...browserEntry("stale-entry-image"), backendId: undefined }],
    });
    const cached = cacheBrowser();
    using lifetime = new DisposableStack();
    const finished = cacheBrowser(lifetime);
    lifetime.dispose();
    const remove = () =>
      mode === "prune"
        ? maybePruneSandboxes(pruneConfig)
        : management.removeSandboxBrowserContainer("browser-1");
    bridgeMocks.stopBrowserBridgeServer.mockRejectedValueOnce(new Error("bridge cleanup failed"));
    if (mode === "prune") {
      await remove();
      expect(runtimeMocks.error).toHaveBeenCalledWith(
        "Sandbox maintenance failed for browser-1: bridge cleanup failed",
      );
    } else {
      await expect(remove()).rejects.toThrow("bridge cleanup failed");
    }
    expectBrowserRetained(cached);
    expect(BROWSER_BRIDGES.get(lifetime)).toBe(finished);
    const order: string[] = [];
    for (const [name, mock] of [
      ["bridge", bridgeMocks.stopBrowserBridgeServer],
      ["runtime", backendMocks.removeRuntime],
      ["registry", registryMocks.removeBrowserRegistryEntry],
    ] as const) {
      mock.mockImplementation(async () => {
        order.push(name);
      });
    }
    using clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(Date.now() + 6 * 60 * 1000);
    await expect(remove()).resolves.toBeUndefined();
    expect(order).toEqual(["bridge", "bridge", "runtime", "registry"]);
    expect(BROWSER_BRIDGES.has("agent:coder:main")).toBe(false);
    expect(BROWSER_BRIDGES.has(lifetime)).toBe(false);
    expect(backendMocks.removeRuntime).toHaveBeenCalledOnce();
    expect(registryMocks.removeBrowserRegistryEntry).toHaveBeenCalledOnce();
    if (mode === "management") {
      expect(backendMocks.removeRuntime.mock.calls[0]?.[0]).toMatchObject({
        entry: {
          containerName: "browser-1",
          configLabelKind: "BrowserImage",
          runtimeLabel: "browser-1",
          backendId: "docker",
        },
      });
      expect(registryMocks.removeBrowserRegistryEntry).toHaveBeenCalledWith("browser-1");
    }
  },
);

it("lists browser image metadata with the BrowserImage label", async () => {
  registryMocks.readBrowserRegistry.mockResolvedValue({
    entries: [browserEntry("stale-entry-image")],
  });
  const results = await management.listSandboxBrowsers();
  expect(backendMocks.describeRuntime.mock.calls[0]?.[0]).toMatchObject({
    agentId: "coder",
    entry: { configLabelKind: "BrowserImage" },
  });
  expect(results).toMatchObject([
    { image: "openclaw-sandbox-browser:trixie-slim", running: true, imageMatch: true },
  ]);
});

it.each(["prune", "management"] as const)(
  "preserves unavailable backend custody during %s",
  async (mode) => {
    registryMocks.readRegistry.mockResolvedValue({
      entries: [
        entry("openshell-1", "coder", {
          backendId: "openshell",
          runtimeLabel: "openshell-1",
          image: "openclaw",
        }),
      ],
    });
    const message =
      'Sandbox backend "openshell" is unavailable; enable its plugin before removing this runtime.';
    if (mode === "prune") {
      await maybePruneSandboxes(pruneConfig);
      expect(runtimeMocks.error).toHaveBeenCalledWith(
        `Sandbox maintenance failed for openshell-1: ${message}`,
      );
    } else {
      await expect(management.removeSandboxContainer("openshell-1")).rejects.toThrow(message);
    }
    expect(registryMocks.removeRegistryEntry).not.toHaveBeenCalled();
  },
);
