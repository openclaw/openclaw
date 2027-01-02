import { spawn } from "node:child_process";
import { once } from "node:events";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
} from "../../infra/runtime-worker-url.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import { sqliteWorkerOwnerProbe as probe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { getProcessSupervisor } from "../../process/supervisor/index.js";
import * as stateWorker from "../../state/openclaw-state-worker-store.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { runExecProcess } from "../bash-tools.exec-runtime.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import { agentProcessTestEntrypoints } from "../process-runtime.test-support.js";
import { createSandboxBackend, registerSandboxBackend } from "./backend.js";
import type {
  CreateSandboxBackendParams,
  CreateReservedSandboxBackendParamsV1,
  ReservedSandboxBackendFactoryV1,
  SandboxBackendManager,
} from "./backend.types.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { resolveSandboxContext } from "./context.js";
import { removeSandboxContainer } from "./manage.js";
import { createSandboxPersistentExecStore } from "./persistent-exec-store.js";
import { registryEntry, reservation } from "./persistent-exec.test-helpers.js";
import { SandboxRuntimeRetiredError } from "./provisioning-error.js";
import { maybePruneSandboxes } from "./prune.js";
import * as registry from "./registry.js";
import { readRegistry, readRegistryEntry, updateRegistry } from "./registry.js";
import { acquireSandboxGatewayOwner, useSandboxRegistryState } from "./registry.test-support.js";
import { resolveSandboxWorkspaceLayoutPaths } from "./shared.js";

vi.mock("../../skills/loading/workspace-skill-sync.runtime.js", () => ({
  syncWorkspaceSkills: async () => [],
}));
vi.mock("../../skills/runtime/remote.js", () => ({ getRemoteSkillEligibility: () => undefined }));
// mock-isolation: Runtime-reservation tests keep skill eligibility independent of host approval storage.
vi.mock("../exec-defaults.js", () => ({
  resolveNodeExecEligibilityAsync: () => ({ canExec: false }),
}));

const reservationHolderUrl = resolveRuntimeWorkerUrl(
  agentProcessTestEntrypoints.sandboxReservationHolder,
);

const state = useSandboxRegistryState("sandbox-reservation-", () => {
  disposeBackend?.();
  disposeBackend = undefined;
});
let config: OpenClawConfig;
let workspaceDir: string;
let disposeBackend: (() => void) | undefined;
let nextId: number;
let pruneTimeMs = Date.now();

function pruneImmediately() {
  pruneTimeMs += 4 * 60 * 60 * 1000;
  vi.spyOn(Date, "now").mockReturnValue(pruneTimeMs);
  const result = structuredClone(config);
  result.agents!.defaults!.sandbox!.prune = { idleHours: 1, maxAgeDays: 0 };
  return maybePruneSandboxes(result);
}

beforeEach(() => {
  const stateDir = state.root;
  workspaceDir = path.join(stateDir, "workspace");
  nextId = 0;
  const sandbox = {
    mode: "all",
    backend: "reserved-test",
    scope: "session",
    workspaceAccess: "rw",
    workspaceRoot: path.join(stateDir, "sandboxes"),
    prune: { idleHours: 0, maxAgeDays: 0 },
  } satisfies NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>["sandbox"];
  config = { agents: { defaults: { sandbox } } };
  setRuntimeConfigSnapshot(config);
});

function handle(params: CreateSandboxBackendParams) {
  if (!params.runtimeId || !params.assertRuntimeCurrent) {
    throw new Error("Provider allocation requires a durable runtime reservation.");
  }
  return {
    id: "reserved-test",
    runtimeId: params.runtimeId,
    runtimeLabel: params.runtimeId,
    configLabel: "provider-image",
    configLabelKind: "Provider",
    workdir: "/workspace",
    buildExecSpec: async () => {
      params.assertRuntimeCurrent?.();
      return { argv: ["synthetic"], env: {}, stdinMode: "pipe-closed" as const };
    },
    runShellCommand: async () => ({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 }),
  };
}

function install(
  factory: ReservedSandboxBackendFactoryV1 = async (params) => handle(params),
  removeRuntime = vi.fn<SandboxBackendManager["removeRuntime"]>(async () => {}),
) {
  disposeBackend = registerSandboxBackend("reserved-test", {
    reserveRuntimeId: () => `reserved-${++nextId}`,
    factory,
    manager: {
      describeRuntime: async () => ({ running: false, configLabelMatch: true }),
      removeRuntime,
    },
  });
  return removeRuntime;
}

function resolve(sessionKey = "agent:test:reservation") {
  return resolveSandboxContext({ config, sessionKey, workspaceDir });
}

const disposeContext = (context: Awaited<ReturnType<typeof resolve>>) => ({
  context,
  [Symbol.dispose]: () => context?.[Symbol.dispose]?.(),
});

function heldGate() {
  const gate = createEnteredGate();
  const pending: Promise<unknown>[] = [];
  return {
    ...gate,
    track<T>(operation: Promise<T>) {
      pending.push(operation);
      return operation;
    },
    async [Symbol.asyncDispose]() {
      gate.release();
      await Promise.allSettled(pending);
    },
  };
}

const expectRuntime = (name: string, expected: Partial<registry.SandboxRegistryEntry>) =>
  expect(readRegistryEntry(name)).resolves.toMatchObject(expected);
const expectAbsent = (name: string) => expect(readRegistryEntry(name)).resolves.toBeNull();
const expectResolvedId = (runtimeId: string) =>
  expect(resolve()).resolves.toMatchObject({ runtimeId });

async function resolveBackend() {
  const backend = (await resolve())?.backend;
  if (!backend) {
    throw new Error("Expected the resolved sandbox backend.");
  }
  return backend;
}

function observeRemovalIntent() {
  const accepted = createDeferred();
  probe.command(stateWorker, async (command, executeOptions, scope) => {
    const result = await scope.execute(command, executeOptions);
    if (command.type === "sandboxRegistry.beginRemoval") {
      accepted.resolve();
    }
    return result;
  });
  return accepted.promise;
}

async function seedLegacyRuntime(sessionKey?: string) {
  const cfg = resolveSandboxConfigForAgent(config, "test");
  const { scopeKey } = resolveSandboxWorkspaceLayoutPaths({
    cfg,
    rawSessionKey: "agent:test:reservation",
    agentId: "test",
    workspaceDir,
  });
  await updateRegistry({
    containerName: sessionKey ? "expired-unrelated" : "legacy-runtime",
    backendId: "reserved-test",
    sessionKey: sessionKey ?? scopeKey,
    image: "provider-image",
    createdAtMs: 1,
    lastUsedAtMs: 1,
  });
}

async function holdReservationInChild() {
  const cfg = resolveSandboxConfigForAgent(config, "test");
  const { scopeKey } = resolveSandboxWorkspaceLayoutPaths({
    cfg,
    rawSessionKey: "agent:test:reservation",
    agentId: "test",
    workspaceDir,
  });
  const execPath = process.versions.bun ? "node" : process.execPath;
  const child = spawn(
    execPath,
    [...resolveRuntimeWorkerArgv(reservationHolderUrl, execPath), scopeKey, workspaceDir],
    {
      env: {
        ...process.env,
        NODE_OPTIONS: "",
        OPENCLAW_CONFIG_PATH: path.join(state.root, "config.json"),
      },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    },
  );
  const exited = once(child, "close");
  const nextMessage = () =>
    Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(20_000) }).then(([message]) => message),
      exited.then(([code, signal]) => {
        throw new Error(`Reservation process exited before reporting (${code ?? signal})`);
      }),
    ]);
  try {
    expect(await nextMessage()).toBe("holding");
  } catch (error) {
    child.kill("SIGKILL");
    await exited;
    throw error;
  }
  return {
    child,
    exited,
    nextMessage,
    async [Symbol.asyncDispose]() {
      child.kill("SIGKILL");
      await exited;
    },
  };
}

describe("durable sandbox runtime generations", () => {
  it("keeps prune and explicit removal behind another process's reservation without synchronous sidecar I/O", async () => {
    const remove = install();
    await using holder = await holdReservationInChild();
    const blocked = createDeferred();
    const otherRemoval = createDeferred();
    let removals = 0;
    let deferring = true;
    let refusals = 0;
    probe.command(stateWorker, async (command, executeOptions, scope) => {
      const result = await scope.execute(command, executeOptions);
      if (command.type === "sandboxRegistry.acquireLock" && result === false) {
        if (!deferring) {
          blocked.resolve();
        } else if (++refusals > 1) {
          throw new Error("Optional retirement retried another process's lock");
        }
      }
      if (command.type === "sandboxRegistry.beginRemoval" && ++removals === 2) {
        otherRemoval.resolve();
      }
      return result;
    });
    const fsync = fsSync.fsyncSync;
    const syncLockCalls: string[] = [];
    vi.spyOn(fsSync, "fsyncSync").mockImplementation((fd) => {
      const stack = new Error().stack ?? "";
      if (/fs-safe[/\\]dist[/\\]sidecar-lock[-.]/u.test(stack)) {
        syncLockCalls.push(stack);
      }
      return fsync(fd);
    });
    const held = await readRegistryEntry("held-runtime");
    expect(held).not.toBeNull();
    const status = await registry.withSandboxRegistryEntryLock(held!, async () => "acquired", {
      onBusy: () => "deferred",
    });
    expect(status).toBe("deferred");
    expect(refusals).toBe(1);
    deferring = false;
    const pruning = pruneImmediately();
    let removing: Promise<void> | undefined;
    try {
      await awaitGateBeforeSettlement(blocked.promise, pruning, "Prune bypassed the live holder");
      removing = removeSandboxContainer("held-runtime");
      await awaitGateBeforeSettlement(
        otherRemoval.promise,
        removing,
        "Explicit removal bypassed the live holder",
      );
      expect(remove).not.toHaveBeenCalled();
      expect(syncLockCalls).toEqual([]);
      const outcome = holder.nextMessage();
      holder.child.send(true);
      expect(await outcome).toBe("removal recorded");
      await Promise.all([pruning, removing]);
      expect(await holder.exited).toEqual([0, null]);
      expect(remove).toHaveBeenCalledOnce();
      await expectAbsent("held-runtime");
    } finally {
      holder.child.kill("SIGKILL");
      await Promise.allSettled([pruning, removing]);
    }
  }, 40_000);

  it("reuses the pending generation after its reserving process dies", async () => {
    install();
    await using holder = await holdReservationInChild();
    holder.child.kill("SIGKILL");
    await holder.exited;
    using recovered = disposeContext(await resolve());
    expect(recovered.context?.runtimeId).toBe("held-runtime");
    await expectRuntime("held-runtime", { runtimeState: "ready" });
  }, 30_000);

  it("releases a committed lock when the reservation loses its acquisition reply", async () => {
    const factory = vi.fn<ReservedSandboxBackendFactoryV1>(async (params) => handle(params));
    install(factory);
    let replyLost = false;
    const intercept = probe.command(stateWorker, async (command, executeOptions, scope) => {
      const result = await scope.execute(command, executeOptions);
      if (command.type === "sandboxRegistry.acquireLock" && result === true && !replyLost) {
        replyLost = true;
        throw new SqliteWorkerError("Reservation lock reply lost", "outcome-unknown");
      }
      if (command.type === "sandboxRegistry.acquireLock" && result === false) {
        throw new Error("The previous reservation still holds its lock");
      }
      return result;
    });
    try {
      await expect(resolve()).rejects.toThrow("Reservation lock reply lost");
      expect(factory).not.toHaveBeenCalled();
      using recovered = disposeContext(await resolve());
      expect(recovered.context?.runtimeId).toBe("reserved-1");
      expect(factory).toHaveBeenCalledOnce();
    } finally {
      intercept.mockRestore();
    }
  });

  it("keeps an expired runtime while a turn holds it, then prunes after release", async () => {
    const remove = install();
    {
      using _ = disposeContext(await resolve());
      await pruneImmediately();
      expect(remove).not.toHaveBeenCalled();
      await expectRuntime("reserved-1", { runtimeState: "ready" });
    }
    await pruneImmediately();
    expect(remove).toHaveBeenCalledOnce();
    await expectAbsent("reserved-1");
  });

  it("waits only for the runtime slot whose pruning already started", async () => {
    await seedLegacyRuntime();
    await using removal = heldGate();
    install(undefined, vi.fn(removal.wait));
    const pruning = removal.track(pruneImmediately());
    await awaitGateBeforeSettlement(removal.entered, pruning, "Prune did not remove the runtime");
    let settled = false;
    const waiting = removal.track(
      resolve().then((context) => {
        settled = true;
        return context;
      }),
    );
    using unrelated = disposeContext(await resolve("agent:test:unrelated"));
    expect(unrelated.context?.runtimeId).toBe("reserved-1");
    expect(settled).toBe(false);
    removal.release();
    await pruning;
    using _ = disposeContext(await waiting);
    expect(settled).toBe(true);
    await expectAbsent("legacy-runtime");
  });

  it("returns a prepared context before unrelated background pruning settles", async () => {
    config.agents!.defaults!.sandbox!.prune = { idleHours: 1, maxAgeDays: 0 };
    await seedLegacyRuntime("agent:test:unrelated");
    await using removal = heldGate();
    const remove = install(undefined, vi.fn(removal.wait));
    const preparing = removal.track(resolve());
    using sandbox = disposeContext(
      await awaitGateBeforeSettlement(
        preparing,
        removal.entered,
        "Run start waited for unrelated pruning",
      ),
    );
    expect(sandbox.context?.runtimeId).toBe("reserved-1");
    await removal.entered;
    expect(remove).toHaveBeenCalledOnce();
    removal.release();
    await removal.track(maybePruneSandboxes(config));
    await expectAbsent("expired-unrelated");
  });

  it("rejects hosted custody released during reserved backend discovery before allocation", async () => {
    using owner = acquireSandboxGatewayOwner(workspaceDir);
    await using discovery = heldGate();
    const allocate = vi.fn();
    install(async (params) => {
      await discovery.wait();
      params.assertRuntimeCurrent?.();
      allocate();
      return handle(params);
    });
    const preparation = discovery.track(resolve());
    await awaitGateBeforeSettlement(
      discovery.entered,
      preparation,
      "Backend discovery not reached",
    );
    owner.release();
    discovery.release();
    const error = await preparation.catch((failure: unknown) => failure);
    expect(allocate).not.toHaveBeenCalled();
    expect(error).toMatchObject({ code: "GATEWAY_STATE_OWNER_REQUIRED" });
    expect((await readRegistry()).entries).toEqual([
      expect.objectContaining({ runtimeState: "pending" }),
    ]);
  });

  it.each(["pending", "ready"] as const)(
    "preserves a %s shared reservation with a different source until explicit removal",
    async (runtimeState) => {
      const sandbox = config.agents!.defaults!.sandbox!;
      sandbox.scope = "shared";
      sandbox.workspaceAccess = "none";
      const root = sandbox.workspaceRoot!;
      const factory = vi.fn<ReservedSandboxBackendFactoryV1>(async (params) => handle(params));
      const remove = install(factory);
      await updateRegistry({
        containerName: "previous",
        backendId: "reserved-test",
        sessionKey: "shared",
        workspaceDir: root,
        runtimeState,
        image: "provider-image",
        createdAtMs: 1,
        lastUsedAtMs: 1,
      });
      await expect(resolve()).rejects.toThrow(/previous.*recreate/i);
      expect(factory).not.toHaveBeenCalled();
      await expectRuntime("previous", { runtimeState, workspaceDir: root });
      await removeSandboxContainer("previous");
      expect(remove).toHaveBeenCalledOnce();
      using first = disposeContext(await resolve());
      const child = first.context!.workspaceDir;
      expect(path.dirname(child)).toBe(root);
      const alias = path.join(state.root, "alias");
      await fs.symlink(root, alias, "junction");
      sandbox.workspaceRoot = alias;
      using peer = disposeContext(await resolve("agent:another:peer"));
      expect(peer.context?.runtimeId).toBe(first.context?.runtimeId);
      expect(factory.mock.calls.map(([params]) => params.workspaceDir)).toEqual([child, child]);
    },
  );

  it("keeps an unknown shared provider source unknown before allocation", async () => {
    const sandbox = config.agents!.defaults!.sandbox!;
    sandbox.scope = "shared";
    sandbox.workspaceAccess = "none";
    const factory = vi.fn<ReservedSandboxBackendFactoryV1>(async (params) => handle(params));
    install(factory);
    await updateRegistry({
      containerName: "unknown",
      backendId: "reserved-test",
      sessionKey: "shared",
      image: "provider-image",
      createdAtMs: 1,
      lastUsedAtMs: 1,
    });
    await expect(resolve()).rejects.toThrow(/unknown.*recreate/i);
    expect(factory).not.toHaveBeenCalled();
    expect((await readRegistryEntry("unknown"))?.workspaceDir).toBeUndefined();
  });

  it("preserves a shared generation when a stream claims it after the runtime check", async () => {
    const entry = { ...registryEntry, sessionKey: "shared" };
    await updateRegistry(entry);
    const store = createSandboxPersistentExecStore();
    expect((await store.reserve(reservation, () => {})).ok).toBe(true);
    await expect(registry.removeSandboxRegistryGeneration("container", entry)).rejects.toThrow(
      /stream cleanup/,
    );
    expect(await readRegistryEntry(entry.containerName)).toMatchObject(entry);
  });

  it("pins the first writable source of a legacy shared reservation", async () => {
    config.agents!.defaults!.sandbox!.scope = "shared";
    const original = workspaceDir;
    const factory = vi.fn<ReservedSandboxBackendFactoryV1>(async (params) => handle(params));
    install(factory);
    await updateRegistry({
      containerName: "unbound",
      backendId: "reserved-test",
      sessionKey: "shared",
      image: "provider-image",
      createdAtMs: 1,
      lastUsedAtMs: 1,
    });
    using first = disposeContext(await resolve());
    workspaceDir = path.join(path.dirname(original), "peer");
    using second = disposeContext(await resolve("agent:another:peer"));
    expect(first.context?.runtimeId).toBe(second.context?.runtimeId);
    expect(factory.mock.calls.map(([params]) => params.workspaceDir)).toEqual([original, original]);
    expect((await readRegistryEntry("unbound"))?.workspaceDir).toBe(original);
    const later = path.join(original, "private");
    await fs.mkdir(later, { recursive: true });
    config.agents!.entries = {
      ...config.agents!.entries,
      isolated: { sandbox: { scope: "session", workspaceRoot: later } },
    };
    await expect(resolve("agent:another:peer")).rejects.toThrow(/private workspace roots/);
    expect(factory).toHaveBeenCalledTimes(2);
    expect((await readRegistryEntry("unbound"))?.workspaceDir).toBe(original);
  });

  it("replays a shared reservation from its original provider workspace", async () => {
    config.agents!.defaults!.sandbox!.scope = "shared";
    const originalWorkspace = workspaceDir;
    install(async (params) => {
      if (params.workspaceDir !== originalWorkspace) {
        throw new Error("Provider repository owner changed");
      }
      return handle(params);
    });
    const first = await resolve();
    workspaceDir = path.join(path.dirname(workspaceDir), "another-repository");
    const second = await resolve("agent:another:shared-reservation");
    expect(second).toMatchObject({
      runtimeId: first?.runtimeId,
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
    });
  });

  it("rejects a prepared exec removed during supervisor admission and finalizes its artifacts", async () => {
    const marker = path.join(state.make("sandbox-admission-"), "spawned");
    const finalizeExec = vi.fn(async () => {});
    const token = {};
    install(async (params) => ({
      ...handle(params),
      buildExecSpec: async () => ({
        argv: [
          process.execPath,
          "-e",
          `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`,
        ],
        env: process.env,
        stdinMode: "pipe-closed" as const,
        assertCurrent: params.assertRuntimeCurrent,
        finalizeToken: token,
      }),
      finalizeExec,
    }));
    const backend = await resolveBackend();
    const supervisor = getProcessSupervisor();
    const realSpawn = supervisor.spawn.bind(supervisor);
    vi.spyOn(supervisor, "spawn").mockImplementationOnce(async (input) => {
      await removeSandboxContainer("reserved-1");
      return realSpawn(input);
    });
    await expect(
      runExecProcess({
        command: "synthetic-command",
        workdir: process.cwd(),
        env: {},
        sandbox: {
          containerName: "reserved-1",
          workspaceDir,
          containerWorkdir: "/workspace",
          buildExecSpec: (params) => backend.buildExecSpec(params),
          finalizeExec,
        },
        usePty: false,
        warnings: [],
        maxOutput: 1000,
        pendingMaxOutput: 1000,
        notifyOnExit: false,
        timeoutSec: null,
      }).then(async (run) => await run.promise),
    ).rejects.toThrow("removed or is being removed");
    await expect(fs.access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(finalizeExec).toHaveBeenCalledExactlyOnceWith({
      token,
      status: "failed",
      exitCode: null,
      timedOut: false,
    });
  });

  it("retains pending cleanup origin and workspace so recreate can replay after a pre-submission failure", async () => {
    let configured = false;
    const allocated = new Set<string>();
    const cleaned: string[] = [];
    install(
      async (params) => {
        if (!configured) {
          throw new Error("provider config invalid");
        }
        const backend = handle(params);
        allocated.add(backend.runtimeId);
        return backend;
      },
      vi.fn<SandboxBackendManager["removeRuntime"]>(async ({ entry }) => {
        expect(entry).toMatchObject({ runtimeState: "removing-pending", workspaceDir });
        if (!configured) {
          throw new Error("provider config invalid");
        }
        allocated.add(entry.containerName);
        cleaned.push(entry.containerName);
        allocated.delete(entry.containerName);
      }),
    );
    await expect(resolve()).rejects.toThrow("provider config invalid");
    expect(allocated.size).toBe(0);
    await expect(removeSandboxContainer("reserved-1")).rejects.toThrow("provider config invalid");
    await closeStateDatabaseForTest();
    await expectRuntime("reserved-1", {
      runtimeState: "removing-pending",
      workspaceDir,
    });
    configured = true;
    await removeSandboxContainer("reserved-1");
    expect(cleaned).toEqual(["reserved-1"]);
    expect(allocated.size).toBe(0);
    await expectAbsent("reserved-1");
    await expectResolvedId("reserved-2");
  });

  it.each([
    { operation: "recreate", legacy: true },
    { operation: "prune", legacy: true },
    { operation: "recreate", legacy: false },
    { operation: "prune", legacy: false },
  ])("fences $operation against provisioning (legacy=$legacy)", async ({ operation, legacy }) => {
    if (legacy) {
      await seedLegacyRuntime();
    }
    const started = createDeferred<string>();
    const finish = createDeferred();
    const remove = install(async (params) => {
      const backend = handle(params);
      started.resolve(backend.runtimeId);
      await finish.promise;
      return backend;
    });
    if (legacy) {
      const snapshot = await readRegistry();
      vi.spyOn(registry, "readRegistry").mockImplementationOnce(async () => {
        await started.promise;
        return snapshot;
      });
    }
    const startRemoval = (id: string) =>
      operation === "prune" ? pruneImmediately() : removeSandboxContainer(id);
    const intent = observeRemovalIntent();
    const legacyRemoval = legacy ? startRemoval("legacy-runtime") : undefined;
    const preparation = resolve();
    const creating =
      operation === "prune"
        ? preparation
        : expect(preparation).rejects.toThrow("removed or is being removed");
    const id = await started.promise;
    if (legacy) {
      expect(id).toBe("legacy-runtime");
    }
    const removing = legacyRemoval ?? startRemoval(id);
    if (operation === "prune") {
      try {
        await removing;
        expect(remove).not.toHaveBeenCalled();
      } finally {
        finish.resolve();
        (await preparation)?.[Symbol.dispose]?.();
      }
      await pruneImmediately();
      expect(remove).toHaveBeenCalledOnce();
      await expectAbsent(id);
      return;
    }
    try {
      await awaitGateBeforeSettlement(intent, removing, "Removal intent was not acknowledged");
      await expectRuntime(id, { runtimeState: "removing-pending" });
      expect(remove).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
      await Promise.allSettled([creating, removing]);
    }
    await creating;
    await removing;
    expect(remove).toHaveBeenCalledOnce();
    await expectAbsent(id);
    if (!legacy) {
      await expectResolvedId("reserved-2");
    }
  });

  it("prevents adoption of a legacy runtime while provider removal is pending", async () => {
    await seedLegacyRuntime();
    await using removal = heldGate();
    const factory = vi.fn(async (params: CreateSandboxBackendParams) => handle(params));
    install(factory, vi.fn(removal.wait));
    const removing = removal.track(removeSandboxContainer("legacy-runtime"));
    await removal.entered;
    await expect(resolve()).rejects.toThrow("removed or is being removed");
    expect(factory).not.toHaveBeenCalled();
    removal.release();
    await removing;
  });

  it.each([
    { failure: "an uncertain provider response", error: new Error("provider response lost") },
    {
      failure: "an unrelated terminal signal",
      error: new SandboxRuntimeRetiredError("other-runtime"),
    },
  ])("retains the ID after $failure and database reopen", async ({ error }) => {
    const allocated: string[] = [];
    let fail = true;
    install(async (params) => {
      const backend = handle(params);
      await expectRuntime(backend.runtimeId, { runtimeState: "pending" });
      allocated.push(backend.runtimeId);
      if (fail) {
        throw error;
      }
      return backend;
    });
    await expect(resolve()).rejects.toThrow(error.message);
    await closeStateDatabaseForTest();
    fail = false;
    await expectResolvedId("reserved-1");
    expect(allocated).toEqual(["reserved-1", "reserved-1"]);
    await expectRuntime("reserved-1", {
      runtimeState: "ready",
      image: "provider-image",
      configLabelKind: "Provider",
    });
  });

  it.each([false, true])(
    "shares one first OpenShell seed and lifetime (aged registration: %s)",
    async (aged) => {
      await fs.mkdir(workspaceDir);
      const sandbox = config.agents!.defaults!.sandbox!;
      sandbox.backend = "OpenShell";
      sandbox.scope = "shared";
      sandbox.prune = { idleHours: 0, maxAgeDays: 7 };
      const runtimeId = "oc-test";
      if (aged) {
        await updateRegistry({
          sessionKey: "shared",
          backendId: "openshell",
          containerName: runtimeId,
          image: "provider-image",
          createdAtMs: 1,
          lastUsedAtMs: 1,
        });
      }
      let seeds = 0;
      let replaced = false;
      const removeRuntime = vi.fn();
      disposeBackend = registerSandboxBackend("openshell", {
        manager: { sharedRuntimeIdV1: runtimeId, describeRuntime: vi.fn(), removeRuntime },
        factory: async (params: CreateSandboxBackendParams) => {
          const bound = params.sharedWorkspaceV1?.bind(runtimeId, "verified").registered;
          if (!bound || replaced) {
            seeds++;
            await params.sharedWorkspaceV1?.provision(async () => (replaced ? "next" : "first"));
          }
          return { ...handle({ ...params, runtimeId }), id: "openshell" };
        },
      });
      const create = () =>
        createSandboxBackend({
          scopeKey: "shared",
          sessionKey: "agent:main:one",
          workspaceDir,
          agentWorkspaceDir: workspaceDir,
          cfg: resolveSandboxConfigForAgent(config, "main"),
          registeredRuntimeIds: [],
        });
      await Promise.all([create(), create()]);
      expect(seeds).toBe(1);
      const first = await readRegistryEntry(runtimeId);
      expect(first?.createdAtMs).toBeGreaterThan(1);
      await create();
      await maybePruneSandboxes(config);
      expect(removeRuntime).not.toHaveBeenCalled();
      expect((await readRegistryEntry(runtimeId))?.createdAtMs).toBe(first?.createdAtMs);
      const replace = vi.spyOn(Date, "now").mockReturnValue(first!.createdAtMs + 1000);
      try {
        replaced = true;
        await create();
        replaced = false;
        await create();
        expect((await readRegistryEntry(runtimeId))?.createdAtMs).toBe(first!.createdAtMs + 1000);
      } finally {
        replace.mockRestore();
      }
      expect(seeds).toBe(2);
    },
  );
  it("keeps a newer shared allocation across a stale publication and setup completion", async () => {
    const { completeSandboxRegistryReservation } = await import("./registry.js");
    const pending = {
      containerName: "new-allocation",
      backendId: "docker",
      sessionKey: "shared",
      runtimeState: "pending" as const,
      createdAtMs: 1,
      lastUsedAtMs: 1,
      image: "test",
      dockerDaemonId: "original",
      configHash: "hash",
      workspaceDir,
    };
    await updateRegistry(pending, undefined, null);
    const allocated = { ...pending, instanceId: "a".repeat(64) };
    await updateRegistry(allocated, undefined, pending);
    const stale = { ...pending, instanceId: "b".repeat(64) };
    await expect(updateRegistry(stale, undefined, null)).rejects.toThrow(/generation changed/);
    await expect(updateRegistry(stale, undefined, pending)).rejects.toThrow(/generation changed/);
    await expect(completeSandboxRegistryReservation(stale, false)).rejects.toThrow(
      /generation changed/,
    );
    expect(await readRegistryEntry(allocated.containerName)).toMatchObject(allocated);
    await completeSandboxRegistryReservation(allocated, false);
    expect(await readRegistryEntry(allocated.containerName)).toMatchObject({
      ...allocated,
      runtimeState: "ready",
    });
  });

  it("settles a cancelled first shared SSH upload before retrying", async () => {
    const ssh = await import("./ssh.js");
    const sandbox = config.agents!.defaults!.sandbox!;
    sandbox.backend = "ssh";
    sandbox.scope = "shared";
    sandbox.workspaceAccess = "none";
    sandbox.ssh = { target: "user@fixture.invalid", workspaceRoot: "/remote/team" };
    const abort = new AbortController();
    const reason = new Error("chat stopped");
    await using cleanup = heldGate();
    const session = vi
      .spyOn(ssh, "createSshSandboxSessionFromSettings")
      .mockImplementation(async () => ({
        command: "ssh",
        host: "fixture.invalid",
        configPath: path.join(state.root, "config"),
      }));
    const dispose = vi.spyOn(ssh, "disposeSshSandboxSession").mockResolvedValue();
    let stage: string | undefined;
    vi.spyOn(ssh, "runSshSandboxCommand").mockImplementation(async ({ remoteCommand, signal }) => {
      signal?.throwIfAborted();
      if (stage && remoteCommand.includes(stage)) {
        stage = undefined;
        await cleanup.wait();
      }
      return { code: 0, stdout: Buffer.from("0"), stderr: Buffer.alloc(0) };
    });
    const upload = vi
      .spyOn(ssh, "uploadDirectoryToSshTarget")
      .mockResolvedValue()
      .mockImplementationOnce(async ({ signal, remoteRootDir }) => {
        stage = remoteRootDir;
        abort.abort(reason);
        signal?.throwIfAborted();
      });
    const first = cleanup.track(
      resolveSandboxContext({
        config,
        workspaceDir,
        sessionKey: "agent:test:reservation",
        abortSignal: abort.signal,
      }),
    );
    await awaitGateBeforeSettlement(cleanup.entered, first, "first upload did not reach cleanup");
    const next = cleanup.track(resolve("agent:another:peer"));
    expect(session).toHaveBeenCalledTimes(1);
    expect((await readRegistry()).entries).toEqual([]);
    cleanup.release();
    await expect(first).rejects.toMatchObject({ code: "sandbox_provisioning", cause: reason });
    using peer = disposeContext(await next);
    expect(peer.context?.backendId).toBe("ssh");
    expect(upload).toHaveBeenCalledTimes(2);
    const peerStart = session.mock.invocationCallOrder[1];
    assert.isDefined(peerStart, "the peer should open a new SSH session");
    expect(dispose.mock.invocationCallOrder[0]).toBeLessThan(peerStart);
    expect((await readRegistry()).entries).toHaveLength(1);
  });

  it.runIf(process.platform === "linux" || process.platform === "darwin")(
    "recovers only the shared SSH publication whose reply was lost",
    async () => {
      const root = await fs.realpath(state.root);
      const command = path.join(root, "ssh");
      await fs.writeFile(
        command,
        `#!/bin/sh
for cmd do :; done
/bin/sh -c "$cmd" || exit $?
case "$cmd" in *openclaw-sandbox-publish*) exit 33;; esac
`,
        { mode: 0o700 },
      );
      const sandbox = config.agents!.defaults!.sandbox!;
      sandbox.backend = "ssh";
      sandbox.scope = "shared";
      sandbox.workspaceAccess = "none";
      const workspaceRoot = path.join(root, "remote");
      sandbox.ssh = { target: "user@fixture.invalid", workspaceRoot, command };
      const { resolveSshRuntimePaths } = await import("./ssh-backend.js");
      const { runtimeRootDir, remoteWorkspaceDir, runtimeId } = resolveSshRuntimePaths(
        workspaceRoot,
        "shared",
      );
      await expect(resolve()).rejects.toMatchObject({ code: "sandbox_provisioning" });
      const file = path.join(remoteWorkspaceDir, "saved.txt");
      await fs.writeFile(file, "remote edit");
      await closeStateDatabaseForTest();
      const pending = await readRegistryEntry(runtimeId);
      expect(pending?.runtimeState).toBe("pending");
      const claim = pending?.instanceId;
      assert.isDefined(claim);
      const saved = path.join(root, "saved");
      await fs.rename(runtimeRootDir, saved);
      await fs.mkdir(remoteWorkspaceDir, { recursive: true });
      await fs.symlink(path.join(saved, claim), path.join(runtimeRootDir, claim));
      await expect(resolve()).rejects.toThrow(/Cannot verify the shared SSH workspace/);
      expect(await fs.readdir(remoteWorkspaceDir)).toEqual([]);
      await fs.rename(runtimeRootDir, path.join(root, "other"));
      await fs.rename(saved, runtimeRootDir);
      using peer = disposeContext(await resolve("agent:another:peer"));
      expect(peer.context?.runtimeId).toBe(runtimeId);
      const registered = await readRegistryEntry(runtimeId);
      expect(registered?.instanceId).toBe(claim);
      expect(registered?.runtimeState).not.toBe("pending");
      expect(await fs.readFile(file, "utf8")).toBe("remote edit");
    },
  );

  async function createSharedSshWorkspace() {
    const root = await fs.realpath(state.root);
    const command = path.join(root, "ssh");
    await fs.writeFile(command, '#!/bin/sh\nfor cmd do :; done\nexec /bin/sh -c "$cmd"\n', {
      mode: 0o700,
    });
    const sandbox = config.agents!.defaults!.sandbox!;
    sandbox.backend = "ssh";
    sandbox.scope = "shared";
    sandbox.workspaceAccess = "none";
    const workspaceRoot = path.join(root, "remote");
    sandbox.ssh = { target: "user@fixture.invalid", workspaceRoot, command };
    const { resolveSshRuntimePaths, sshSandboxBackendManager: manager } =
      await import("./ssh-backend.js");
    const { runtimeRootDir, remoteWorkspaceDir, runtimeId } = resolveSshRuntimePaths(
      workspaceRoot,
      "shared",
    );

    {
      using first = disposeContext(await resolve());
      expect(first.context?.runtimeId).toBe(runtimeId);
    }
    return { root, command, workspaceRoot, manager, runtimeRootDir, remoteWorkspaceDir, runtimeId };
  }

  it.runIf(process.platform === "linux" || process.platform === "darwin")(
    "finishes shared SSH removal after interruption at the last marker without adopting a replacement",
    async () => {
      const { command, root, runtimeRootDir, runtimeId, workspaceRoot } =
        await createSharedSshWorkspace();
      const original = (await readRegistryEntry(runtimeId))!;
      const mode = (await fs.stat(runtimeRootDir)).mode & 0o777;
      const transport = await fs.readFile(command, "utf8");
      await fs.writeFile(
        path.join(root, "sitecustomize.py"),
        `import os
rmdir = os.rmdir
def interrupt(path, *args, **kwargs):
    rmdir(path, *args, **kwargs)
    if os.path.basename(path) == ${JSON.stringify(original.instanceId)}:
        os._exit(33)
os.rmdir = interrupt
`,
      );
      await fs.writeFile(
        command,
        transport.replace("exec /bin/sh", 'export PYTHONPATH="$(dirname "$0")"\nexec /bin/sh'),
      );
      await expect(removeSandboxContainer(runtimeId)).rejects.toThrow(/33/);
      await fs.writeFile(command, transport);
      await closeStateDatabaseForTest();
      await expectRuntime(runtimeId, { runtimeState: "removing", instanceId: original.instanceId });
      const [name] = await fs.readdir(workspaceRoot);
      const retired = path.join(workspaceRoot, name!);
      const backup = path.join(root, "original");
      for (const dir of [runtimeRootDir, retired]) {
        if (dir === retired) {
          await fs.rename(retired, backup);
        }
        await fs.mkdir(dir, { mode });
        const replacement = await fs.stat(dir);
        await expect(removeSandboxContainer(runtimeId)).rejects.toThrow(/shared SSH workspace/);
        expect((await fs.stat(dir)).ino).toBe(replacement.ino);
        expect(await fs.readdir(dir)).toEqual([]);
        await fs.rmdir(dir);
        if (dir === retired) {
          await fs.rename(backup, retired);
        }
      }
      await removeSandboxContainer(runtimeId);
      await expectAbsent(runtimeId);
      expect(await fs.readdir(workspaceRoot)).toEqual([]);
      using next = disposeContext(await resolve());
      const result = await next.context!.backend!.runShellCommand({
        script: 'printf fresh > "$1" && cat "$1"',
        args: [path.join(runtimeRootDir, "workspace", "note")],
      });
      expect(result.stdout.toString()).toBe("fresh");
    },
  );

  it.runIf(
    (process.platform === "linux" || process.platform === "darwin") && process.getuid?.() !== 0,
  )("resumes partial shared SSH removal only for the original directory", async () => {
    const { root, runtimeRootDir, runtimeId, remoteWorkspaceDir } =
      await createSharedSshWorkspace();
    const locked = path.join(remoteWorkspaceDir, "locked");
    const file = path.join(locked, "kept.txt");
    const hidden = path.join(runtimeRootDir, ".note");
    await fs.mkdir(locked);
    await fs.writeFile(file, "saved");
    await fs.writeFile(hidden, "hidden");
    const original = (await readRegistryEntry(runtimeId))!;
    await fs.chmod(locked, 0o500);
    try {
      await expect(removeSandboxContainer(runtimeId)).rejects.toThrow(/remove SSH/);
      await closeStateDatabaseForTest();
      await expectRuntime(runtimeId, { runtimeState: "removing", instanceId: original.instanceId });
      expect(await fs.readFile(file, "utf8")).toBe("saved");
    } finally {
      await fs.chmod(locked, 0o700);
    }
    const saved = path.join(root, "saved");
    await fs.rename(runtimeRootDir, saved);
    await fs.mkdir(runtimeRootDir);
    await fs.mkdir(path.join(runtimeRootDir, ".claim-9bbf5421-3132-42b5-ac3c-e4f04de6d3fd"), {
      mode: 0o700,
    });
    await fs.writeFile(hidden, "other");
    await expect(removeSandboxContainer(runtimeId)).rejects.toThrow(/shared SSH workspace/);
    expect(await fs.readFile(hidden, "utf8")).toBe("other");
    await fs.rename(runtimeRootDir, path.join(root, "other"));
    await fs.rename(saved, runtimeRootDir);
    await removeSandboxContainer(runtimeId);
    await expectAbsent(runtimeId);
    await expect(fs.stat(runtimeRootDir)).rejects.toMatchObject({ code: "ENOENT" });
    using next = disposeContext(await resolve());
    const result = await next.context!.backend!.runShellCommand({ script: "printf fresh" });
    expect(result.stdout.toString()).toBe("fresh");
    expect((await readRegistryEntry(runtimeId))?.instanceId).not.toBe(original.instanceId);
  });

  it.runIf(process.platform === "linux" || process.platform === "darwin")(
    "keeps shared SSH commands and cleanup bound to the established directory",
    async () => {
      const {
        root,
        command,
        workspaceRoot,
        manager,
        runtimeRootDir,
        remoteWorkspaceDir,
        runtimeId,
      } = await createSharedSshWorkspace();
      const file = path.join(remoteWorkspaceDir, "team.txt");
      const saved = path.join(root, "saved");
      await fs.writeFile(file, "owner");
      await closeStateDatabaseForTest();
      {
        using peer = disposeContext(await resolve("agent:another:peer"));
        const backend = peer.context!.backend!;
        const read = () => backend.runShellCommand({ script: 'cat "$1"', args: [file] });
        expect((await read()).stdout.toString()).toBe("owner");
        await fs.rename(runtimeRootDir, saved);
        await fs.mkdir(remoteWorkspaceDir, { recursive: true });
        await fs.writeFile(file, "other");
        await expect(read()).rejects.toThrow(/shared SSH workspace/);
      }
      const entry = (await readRegistryEntry(runtimeId))!;
      await expect(resolve()).rejects.toThrow(/shared SSH workspace/);
      await expect(manager.describeRuntime({ config, entry })).rejects.toThrow(
        /shared SSH workspace/,
      );
      await expect(manager.removeRuntime({ config, entry })).rejects.toThrow(
        /shared SSH workspace/,
      );
      await pruneImmediately();
      expect(await readRegistryEntry(runtimeId)).toEqual(entry);
      expect(await fs.readFile(file, "utf8")).toBe("other");
      await fs.rename(runtimeRootDir, path.join(root, "other"));
      await closeStateDatabaseForTest();
      await expect(resolve()).rejects.toThrow(/shared SSH workspace/);
      expect(await readRegistryEntry(runtimeId)).toEqual(entry);
      await expect(fs.stat(runtimeRootDir)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(removeSandboxContainer(runtimeId)).rejects.toThrow(/shared SSH workspace/);
      expect(await readRegistryEntry(runtimeId)).toEqual(entry);
      await fs.rename(saved, runtimeRootDir);
      {
        using restored = disposeContext(await resolve());
        const result = await restored.context!.backend!.runShellCommand({
          script: 'cat "$1"',
          args: [file],
        });
        expect(result.stdout.toString()).toBe("owner");
      }
      await expect(manager.describeRuntime({ config, entry })).resolves.toMatchObject({
        running: true,
      });
      expect(await fs.readFile(file, "utf8")).toBe("owner");
      const transport = await fs.readFile(command, "utf8");
      await fs.writeFile(
        command,
        `#!/bin/sh
for cmd do :; done
/bin/sh -c "$cmd" || exit $?
test -d "$(dirname "$0")/remote/${runtimeId}" || exit 33
`,
      );
      await expect(removeSandboxContainer(runtimeId)).rejects.toThrow(/33/);
      await expect(fs.stat(runtimeRootDir)).rejects.toMatchObject({ code: "ENOENT" });
      await closeStateDatabaseForTest();
      await expectRuntime(runtimeId, { runtimeState: "removing", instanceId: entry.instanceId });
      await fs.writeFile(command, transport);
      const offline = path.join(root, "offline");
      await fs.rename(workspaceRoot, offline);
      await expect(removeSandboxContainer(runtimeId)).rejects.toThrow(/shared SSH workspace/);
      expect((await readRegistryEntry(runtimeId))?.instanceId).toBe(entry.instanceId);
      await fs.rename(offline, workspaceRoot);
      const replacement = path.join(root, "other");
      await fs.rename(replacement, runtimeRootDir);
      await fs.mkdir(path.join(runtimeRootDir, ".claim-9bbf5421-3132-42b5-ac3c-e4f04de6d3fd"), {
        mode: 0o700,
      });
      await expect(removeSandboxContainer(runtimeId)).rejects.toThrow(/shared SSH workspace/);
      await expect(resolve()).rejects.toThrow(/shared SSH workspace|being removed/);
      expect(await fs.readFile(file, "utf8")).toBe("other");
      expect((await readRegistryEntry(runtimeId))?.instanceId).toBe(entry.instanceId);
      await fs.rename(runtimeRootDir, replacement);
      await removeSandboxContainer(runtimeId);
      await expectAbsent(runtimeId);
      {
        using reopened = disposeContext(await resolve());
        expect(reopened.context?.runtimeId).toBe(runtimeId);
        const result = await reopened.context!.backend!.runShellCommand({
          script: 'printf new > "$1"',
          args: [file],
        });
        expect(result.code).toBe(0);
        expect(await fs.readFile(file, "utf8")).toBe("new");
        expect((await readRegistryEntry(runtimeId))?.instanceId).not.toBe(entry.instanceId);
      }
      await pruneImmediately();
      await expectAbsent(runtimeId);
      await expect(fs.stat(runtimeRootDir)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("recovers a verified OpenShell instance after the first upload is interrupted", async () => {
    await fs.mkdir(workspaceDir);
    const sandbox = config.agents!.defaults!.sandbox!;
    sandbox.backend = "openshell";
    sandbox.scope = "shared";
    const runtimeId = "oc-interrupted";
    let id = "verified";
    const provision = vi.fn(async () => id);
    disposeBackend = registerSandboxBackend("openshell", {
      manager: { sharedRuntimeIdV1: runtimeId, describeRuntime: vi.fn(), removeRuntime: vi.fn() },
      factory: async (params: CreateSandboxBackendParams) => {
        const binding = params.sharedWorkspaceV1!.bind(runtimeId, "destination");
        if (!binding.instanceId) {
          await params.sharedWorkspaceV1!.provision(provision);
          throw new Error("First upload interrupted");
        }
        if (binding.instanceId !== id) {
          throw new Error("Instance changed");
        }
        return { ...handle({ ...params, runtimeId }), id: "openshell" };
      },
    });
    const create = () =>
      createSandboxBackend({
        scopeKey: "shared",
        sessionKey: "agent:main:one",
        workspaceDir,
        agentWorkspaceDir: workspaceDir,
        cfg: resolveSandboxConfigForAgent(config, "main"),
      });
    await expect(create()).rejects.toThrow("First upload interrupted");
    await closeStateDatabaseForTest();
    const pending = await readRegistryEntry(runtimeId);
    expect(pending).toMatchObject({
      instanceId: "verified",
      configHash: "destination",
      sessionKey: "shared",
      backendId: "openshell",
      workspaceDir,
    });
    id = "other";
    await expect(create()).rejects.toThrow("Instance changed");
    expect(await readRegistryEntry(runtimeId)).toEqual(pending);
    id = "verified";
    await create();
    expect(provision).toHaveBeenCalledOnce();
    expect((await readRegistryEntry(runtimeId))?.createdAtMs).toBe(pending!.createdAtMs);
  });

  it("rejects stale remote publication and keeps an interrupted replacement pending across restart", async () => {
    await fs.mkdir(workspaceDir);
    const sandbox = config.agents!.defaults!.sandbox!;
    sandbox.backend = "openshell";
    sandbox.scope = "shared";
    const runtimeId = "oc-team";
    let workspace: CreateSandboxBackendParams["sharedWorkspaceV1"];
    disposeBackend = registerSandboxBackend("openshell", {
      manager: { sharedRuntimeIdV1: runtimeId, describeRuntime: vi.fn(), removeRuntime: vi.fn() },
      factory: async (params: CreateSandboxBackendParams) => {
        workspace = params.sharedWorkspaceV1;
        const binding = workspace!.bind(runtimeId, "destination");
        if (!binding.registered) {
          throw new Error("Preserve unverified remote instance");
        }
        return { ...handle({ ...params, runtimeId }), id: "openshell" };
      },
    });
    const create = () =>
      createSandboxBackend({
        scopeKey: "shared",
        sessionKey: "agent:main:one",
        workspaceDir,
        agentWorkspaceDir: workspaceDir,
        cfg: resolveSandboxConfigForAgent(config, "main"),
      });
    await updateRegistry({
      sessionKey: "shared",
      backendId: "openshell",
      containerName: runtimeId,
      workspaceDir,
      configHash: "destination",
      instanceId: "before",
      createdAtMs: 1,
      lastUsedAtMs: 1,
      image: "provider-image",
    });
    await create();
    const stale = workspace!;
    await create();
    await workspace!.provision(async () => "new");
    const seed = vi.fn(async () => "stale");
    await expect(stale.provision(seed)).rejects.toThrow(/generation changed/);
    expect(seed).not.toHaveBeenCalled();
    await create();
    const fresh = (await readRegistryEntry(runtimeId))!;
    expect(fresh.instanceId).toBe("new");
    const update = registry.updateRegistry;
    {
      using fail = vi
        .spyOn(registry, "updateRegistry")
        .mockImplementation(async (entry, guard, replaced) => {
          if (entry.instanceId === "newer") {
            throw new Error("interrupted settlement");
          }
          return update(entry, guard, replaced);
        });
      await expect(workspace!.provision(async () => "newer")).rejects.toThrow(
        /interrupted settlement/,
      );
      expect(fail).toHaveBeenCalledTimes(2);
    }
    await closeStateDatabaseForTest();
    expect(await readRegistryEntry(runtimeId)).toMatchObject({
      runtimeState: "pending",
      createdAtMs: fresh.createdAtMs,
      instanceId: "new",
    });
    const remove = vi.fn();
    const pending = (await readRegistryEntry(runtimeId))!;
    await registry.removeSandboxRegistryRuntime(pending, remove, {
      prune: { now: Date.now() + 864000000, idleHours: 0, maxAgeDays: 7 },
    });
    await expect(registry.removeSandboxRegistryRuntime(pending, remove)).rejects.toThrow(
      /incomplete/,
    );
    expect(remove).not.toHaveBeenCalled();
    await expect(create()).rejects.toThrow(/Preserve unverified/);
  });

  it("serializes concurrent creators onto one durable generation", async () => {
    await using allocation = heldGate();
    const secondReservation = createDeferred();
    const runtimeIds: string[] = [];
    let active = 0;
    let maximumActive = 0;
    disposeBackend = registerSandboxBackend("reserved-test", {
      reserveRuntimeId: () => {
        const id = `reserved-${++nextId}`;
        if (nextId === 2) {
          secondReservation.resolve();
        }
        return id;
      },
      factory: async (params: CreateReservedSandboxBackendParamsV1) => {
        const backend = handle(params);
        active++;
        maximumActive = Math.max(maximumActive, active);
        runtimeIds.push(backend.runtimeId);
        await allocation.wait();
        active--;
        return backend;
      },
    });
    const first = allocation.track(resolve());
    await awaitGateBeforeSettlement(allocation.entered, first, "First creator did not start");
    const second = allocation.track(resolve());
    await awaitGateBeforeSettlement(
      secondReservation.promise,
      second,
      "Second creator did not reserve a runtime",
    );
    expect(nextId).toBe(2);
    allocation.release();
    const contexts = await Promise.all([first, second]);
    expect(contexts.map((context) => context?.runtimeId)).toEqual(["reserved-1", "reserved-1"]);
    expect(runtimeIds).toEqual(["reserved-1", "reserved-1"]);
    expect(maximumActive).toBe(1);
    expect((await readRegistry()).entries).toHaveLength(1);
  });

  it("revokes retained handles and preserves failed cleanup across restart", async () => {
    const remove = install();
    const backend = await resolveBackend();
    remove.mockRejectedValueOnce(new Error("cleanup response lost"));
    await expect(removeSandboxContainer("reserved-1")).rejects.toThrow("cleanup response lost");
    await closeStateDatabaseForTest();
    await expect(resolve()).rejects.toThrow("removed or is being removed");
    await expect(
      backend.buildExecSpec({ command: "true", env: {}, usePty: false }),
    ).rejects.toThrow("removed or is being removed");
    await expectRuntime("reserved-1", { runtimeState: "removing" });
    await removeSandboxContainer("reserved-1");
    await expectResolvedId("reserved-3");
  });

  it("replaces only an exact provider-confirmed terminal ID and retries at most once", async () => {
    const ids: string[] = [];
    install(async (params) => {
      const backend = handle(params);
      ids.push(backend.runtimeId);
      throw new SandboxRuntimeRetiredError(backend.runtimeId);
    });
    await expect(resolve()).rejects.toThrow("permanently released");
    expect(ids).toEqual(["reserved-1", "reserved-2"]);
    expect((await readRegistry()).entries).toEqual([]);
  });
});
