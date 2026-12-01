import "../test-utils/prepare-compiled-subprocesses.js";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import type { MemorySyncParams } from "../../packages/memory-host-sdk/src/host/types.js";
import type { MemoryWorkspaceFiles } from "../../packages/memory-host-sdk/src/host/workspace-files.js";
import { withinTest } from "../../test/helpers/promise.js";
import {
  clearRuntimeConfigSnapshot as clearFixtureRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot as setFixtureRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  createLazyPluginRuntime,
  createPluginModuleLoader,
  runPluginRegisterSyncInRegistry,
} from "./loader-module-runtime.js";
import { tryNativeRequireModule } from "./native-module-require.js";
import { bindPluginInstanceModuleLoader } from "./plugin-instance-module-loader.js";
import { getPluginInstance, getPluginOriginalValue } from "./plugin-instance-scope.js";
import type { PluginInstance } from "./plugin-instance.js";
import type { RegisteredMemorySearchManager } from "./registry-contribution-types.js";
import { adoptPluginRegistryRecords } from "./registry-lifecycle.js";
import { createPluginRegistry } from "./registry.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "./runtime/gateway-request-scope.js";
import { preparePluginLoaderAliases } from "./sdk-alias.js";
import { PLUGIN_SERVICE_REPLACEMENT_STOP_TIMEOUT_MS } from "./services.js";
import { startPluginServices, type PluginServicesHandle } from "./services.test-support.js";
import { createPluginRecord } from "./status.test-helpers.js";
import type { OpenClawPluginDefinition } from "./types.js";

const repository = fileURLToPath(new URL("../..", import.meta.url));
const loaderOptions = { devSourceRoot: repository, pluginSdkResolution: "src" as const };
const loadHost = createPluginModuleLoader(loaderOptions);
const memorySource = path.join(repository, "extensions/memory-core/index.ts");
const pluginSource = {
  origin: "bundled" as const,
  source: memorySource,
  rootDir: path.dirname(memorySource),
};
const openingTurn = new AsyncLocalStorage<string>();
const logger = { info() {}, warn() {}, error() {}, debug() {} };
const providerId = "background-reload-fixture";
const { createOpenClawTestState } = loadHost(
  path.join(repository, "src/test-utils/openclaw-test-state.ts"),
) as typeof import("../test-utils/openclaw-test-state.js");
// Native SDK and config reads must share their module-local host bindings.
function loadNativeHost(source: string): unknown {
  const loaded = tryNativeRequireModule(path.join(repository, source), {
    aliasMap: preparePluginLoaderAliases({
      modulePath: memorySource,
      ...loaderOptions,
    }).resolveAlias,
  });
  assert(loaded.ok, `Expected native host module ${source}`);
  return loaded.moduleExport;
}
const { registerAgentWorkspaceAccess } = loadNativeHost(
  "src/plugin-sdk/agent-workspace-runtime.ts",
) as typeof import("../plugin-sdk/agent-workspace-runtime.js");
const { resolveSessionTranscriptsDirForAgent } = loadHost(
  path.join(repository, "src/config/sessions/paths.ts"),
) as typeof import("../config/sessions/paths.js");
const { buildFileEntry, buildMultimodalChunkForIndexing, listMemoryFiles } = loadHost(
  path.join(repository, "packages/memory-host-sdk/src/host/internal.ts"),
) as typeof import("../../packages/memory-host-sdk/src/host/internal.js");
const { readMemoryFile } = loadHost(
  path.join(repository, "packages/memory-host-sdk/src/host/read-file.ts"),
) as typeof import("../../packages/memory-host-sdk/src/host/read-file.js");
const { upsertSessionEntry } = loadHost(
  path.join(repository, "src/plugin-sdk/session-store-runtime.ts"),
) as typeof import("../plugin-sdk/session-store-runtime.js");
const { appendSessionTranscriptMessageByIdentity, publishSessionTranscriptUpdateByIdentity } =
  loadHost(
    path.join(repository, "src/plugin-sdk/session-transcript-runtime.ts"),
  ) as typeof import("../plugin-sdk/session-transcript-runtime.js");

const { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } = loadNativeHost(
  "src/config/runtime-snapshot.ts",
) as typeof import("../config/runtime-snapshot.js");

type RegistryHost = ReturnType<typeof createPluginRegistry>;
type SyncReason = "watch" | "session-delta" | "session-startup-catchup";
type MemorySearchSettings = NonNullable<NonNullable<OpenClawConfig["memory"]>["search"]>;
type MemoryManagerInternals = RegisteredMemorySearchManager & {
  syncBackground(params: MemorySyncParams): Promise<void>;
  listSessionCorpusEntries(): Promise<unknown[]>;
  awaitManagerIdle(): Promise<void>;
  runSessionStartupCatchup(): Promise<string[]>;
};

function memoryConfig(
  workspace: string,
  search: MemorySearchSettings = { sources: ["memory"], rememberAcrossConversations: false },
  agentId = "main",
): OpenClawConfig {
  return {
    agents: { entries: { [agentId]: { workspace } } },
    memory: { search: { provider: "none", store: { vector: { enabled: false } }, ...search } },
  };
}

function publishConfig(config: OpenClawConfig) {
  setRuntimeConfigSnapshot(config, config);
  setFixtureRuntimeConfigSnapshot(config, config);
}

async function cleanupState(state: Awaited<ReturnType<typeof createOpenClawTestState>>) {
  await state.cleanup().finally(() => {
    clearRuntimeConfigSnapshot();
    clearFixtureRuntimeConfigSnapshot();
  });
}

async function openManager(
  memory: ReturnType<typeof loadMemory>,
  cfg: OpenClawConfig,
  agentId = "main",
  purpose?: "cli",
) {
  const opened = await memory.runtime.getMemorySearchManager({ cfg, agentId, purpose });
  assert(opened.manager, opened.error ?? "Expected memory manager");
  const manager = opened.manager;
  const raw = getPluginOriginalValue(manager, memory.instance) ?? manager;
  return { manager, raw, prototype: Object.getPrototypeOf(raw) as MemoryManagerInternals };
}

function registryHost() {
  return createPluginRegistry({
    logger,
    runtime: createLazyPluginRuntime(loaderOptions),
    activateGlobalSideEffects: false,
  });
}

function loadMemory(host: RegistryHost, config: OpenClawConfig) {
  const record = createPluginRecord({
    id: "memory-core",
    ...pluginSource,
    kind: "memory",
    memorySlotSelected: true,
  });
  host.registry.plugins.push(record);
  const api = host.createApi(record, { config });
  const instance = getPluginInstance(record) as PluginInstance;
  bindPluginInstanceModuleLoader({ instance, ...pluginSource, ...loaderOptions });
  const module = instance.loadModule(memorySource) as { default: OpenClawPluginDefinition };
  assert(module.default.register);
  runPluginRegisterSyncInRegistry(module.default.register, api, host.registry, record.id);
  const runtime = host.registry.memoryCapabilities[0]?.capability.runtime;
  assert(runtime);
  return { record, instance, runtime };
}

// Watch notifications, startup catch-up and session deltas enter Memory Core's
// background sync owner, not the public sync() used by search and CLI.
function observeBackgroundSync(
  prototype: MemoryManagerInternals,
  onSync: (
    manager: RegisteredMemorySearchManager,
    params: MemorySyncParams,
    work: Promise<void>,
  ) => void,
) {
  // oxlint-disable-next-line typescript/unbound-method -- The spy forwards the manager receiver with call().
  const syncBackground = prototype.syncBackground;
  return vi.spyOn(prototype, "syncBackground").mockImplementation(function (
    this: RegisteredMemorySearchManager,
    params,
  ) {
    const work = syncBackground.call(this, params);
    onSync(this, params, work);
    return work;
  });
}

function registerMemoryWorkspaceWatch(workspace: string, beforeRead?: () => Promise<void>) {
  const subscriptions: Array<{ notify: () => void; signal: AbortSignal }> = [];
  let nextSubscription = createDeferredCore();
  const files: MemoryWorkspaceFiles = {
    assertCurrent() {},
    listFiles: listMemoryFiles,
    inspectFile: buildFileEntry,
    readFile: readMemoryFile,
    readForIndexing: async (file) => {
      await beforeRead?.();
      return {
        content: await fs.readFile(file, "utf8"),
        canonicalRelativePath: path.relative(workspace, file),
      };
    },
    buildMultimodalChunk: buildMultimodalChunkForIndexing,
    watch: async (_request, onChange, watchSignal) => {
      subscriptions.push({
        notify: AsyncLocalStorage.bind(() => onChange("change")),
        signal: watchSignal,
      });
      nextSubscription.resolve();
      nextSubscription = createDeferredCore();
      await new Promise<void>((resolve) => {
        watchSignal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  };
  const unused = async (): Promise<never> => {
    throw new Error("Unexpected document bridge operation");
  };
  const release = registerAgentWorkspaceAccess(workspace, {
    memoryFiles: files,
    bridge: { readFile: unused, writeFile: unused, stat: unused },
  });
  return { subscriptions, release, nextSubscription: () => nextSubscription.promise };
}

async function writeMemory(workspace: string, relativePath: string, text: string) {
  const file = path.join(workspace, relativePath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

it("retires live watchers and starts successor indexing without a search or turn", async ({
  signal,
}) => {
  const state = await createOpenClawTestState({ label: "memory-watcher-retirement" });
  const config = memoryConfig(state.workspaceDir);
  const { subscriptions, release, nextSubscription } = registerMemoryWorkspaceWatch(
    state.workspaceDir,
  );
  const instances: PluginInstance[] = [];
  let closeInitial: (() => Promise<void>) | undefined;
  try {
    const initial = registryHost();
    const memory = loadMemory(initial, config);
    instances.push(memory.instance);
    const { manager, raw, prototype } = await openManager(memory, config);
    // Drain cold indexing before measuring watcher retirement's fixed budget.
    await manager.sync?.({ reason: "startup-settled" });
    closeInitial = async () => {
      await prototype.close?.call(raw);
    };
    const indexedChunks = createDeferredCore<number | undefined>();
    const observed = observeBackgroundSync(prototype, (owner, params, work) => {
      if (params.reason === "watch") {
        indexedChunks.resolve(work.then(() => owner.status().chunks));
      }
    });
    expect(subscriptions).toHaveLength(1);
    await expect(memory.instance.dispose()).resolves.toEqual({ errors: [] });
    expect.soft(subscriptions[0]!.signal.aborted, "retired watch subscription").toBe(true);

    const successor = registryHost();
    const current = loadMemory(successor, config);
    instances.push(current.instance);
    const registration = successor.registry.services.find(
      ({ service }) => service.id === "memory-core-index",
    );
    assert(registration, "Memory Core must start its index through the Gateway service lifecycle");
    const service = registration.service;
    assert(service.apiVersion !== 2 && service.apiVersion !== 3);
    const context = { config, stateDir: state.stateDir, logger };
    const successorWatching = nextSubscription();
    await service.start(context);
    await withinTest(successorWatching, signal);
    expect(subscriptions.map((entry) => entry.signal.aborted)).toEqual([true, false]);
    await writeMemory(
      state.workspaceDir,
      "memory/after-reload.md",
      "Violet cranes nest beside the lagoon.",
    );
    subscriptions[0]!.notify();
    expect(observed).not.toHaveBeenCalled();
    subscriptions[1]!.notify();
    expect(await withinTest(indexedChunks.promise, signal)).toBeGreaterThan(0);
    await service.stop?.(context);
    expect(subscriptions[1]!.signal.aborted).toBe(true);
    const restartedWatching = nextSubscription();
    await service.start(context);
    await withinTest(restartedWatching, signal);
    expect(subscriptions).toHaveLength(3);
    await expect(current.instance.dispose()).resolves.toEqual({ errors: [] });
    expect(subscriptions.every((subscription) => subscription.signal.aborted)).toBe(true);
  } finally {
    // Also release the original manager when the pre-fix retirement assertion fails.
    await closeInitial?.();
    for (const instance of instances.toReversed()) {
      await instance.dispose();
    }
    release();
    vi.restoreAllMocks();
    await state.cleanup();
  }
});

it("restarts memory watchers after reload waits for active indexing past its stop deadline", async ({
  signal,
}) => {
  const state = await createOpenClawTestState({ label: "memory-indexing-reload-timeout" });
  const config = memoryConfig(state.workspaceDir);
  const entered = createDeferredCore();
  const releaseIndexing = createDeferredCore();
  let holdIndexing = false;
  const watch = registerMemoryWorkspaceWatch(state.workspaceDir, async () => {
    if (holdIndexing) {
      entered.resolve();
      await releaseIndexing.promise;
    }
  });
  const host = registryHost();
  const memory = loadMemory(host, config);
  const index = host.registry.services.find(({ id }) => id === "memory-core-index");
  assert(index);
  // The service lifecycle fixture exercises Memory Core's index, without unrelated sidecars.
  host.registry.services = [index];
  let services: PluginServicesHandle | undefined;
  try {
    const initiallyWatching = watch.nextSubscription();
    services = await startPluginServices({ registry: host.registry, config });
    // A cold service start leaves untouched indexes closed. First use opens and
    // watches this one, which makes the reload below responsible for restoring it.
    const { manager } = await openManager(memory, config);
    await withinTest(initiallyWatching, signal);
    await manager.sync?.({ reason: "startup-settled" });
    await writeMemory(
      state.workspaceDir,
      "memory/held-indexing.md",
      "Violet cranes nest beside the lagoon.",
    );
    holdIndexing = true;
    watch.subscriptions[0]!.notify();
    await withinTest(entered.promise, signal);
    const replacementWatching = watch.nextSubscription();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const reloading = services.reload(config, new Set([index.id]));
    await vi.advanceTimersByTimeAsync(PLUGIN_SERVICE_REPLACEMENT_STOP_TIMEOUT_MS);
    await reloading;
    expect(watch.subscriptions.map((entry) => entry.signal.aborted)).toEqual([false]);
    vi.useRealTimers();
    holdIndexing = false;
    releaseIndexing.resolve();
    await withinTest(replacementWatching, signal);
    expect(watch.subscriptions.map((entry) => entry.signal.aborted)).toEqual([true, false]);
  } finally {
    holdIndexing = false;
    releaseIndexing.resolve();
    vi.useRealTimers();
    await services?.stop();
    await memory.instance.dispose();
    watch.release();
    await cleanupState(state);
  }
});

it("retires Memory Core while session startup discovery is in flight", async ({ signal }) => {
  const state = await createOpenClawTestState({ label: "memory-startup-retirement" });
  const config = memoryConfig(state.workspaceDir, { sources: ["sessions"] });
  publishConfig(config);
  const memory = loadMemory(registryHost(), config);
  try {
    // A transient manager exposes the shared prototype without scheduling startup work.
    const probe = await openManager(memory, config, "main", "cli");
    const discovery = probe.prototype;
    await probe.manager.close?.();
    const listed = createDeferredCore();
    const closing = createDeferredCore();
    // oxlint-disable-next-line typescript/unbound-method -- The spy forwards the manager receiver with call().
    const list = discovery.listSessionCorpusEntries;
    vi.spyOn(discovery, "listSessionCorpusEntries").mockImplementationOnce(async function (
      this: object,
    ) {
      const entries = await list.call(this);
      listed.resolve();
      await closing.promise;
      return entries;
    });
    // oxlint-disable-next-line typescript/unbound-method -- The spy forwards the manager receiver with call().
    const awaitIdle = discovery.awaitManagerIdle;
    vi.spyOn(discovery, "awaitManagerIdle").mockImplementation(function (this: object) {
      closing.resolve();
      return awaitIdle.call(this);
    });
    const opened = await openManager(memory, config);
    await withinTest(listed.promise, signal);
    const { database } = opened.raw as unknown as { database: object };
    const sourceState = vi.spyOn(
      Object.getPrototypeOf(database) as { readSourceState(): unknown },
      "readSourceState",
    );

    await expect(memory.instance.dispose()).resolves.toEqual({ errors: [] });
    expect(sourceState).not.toHaveBeenCalled();
  } finally {
    await memory.instance.dispose();
    vi.restoreAllMocks();
    await cleanupState(state);
  }
});

it.for([false, true])(
  "syncs detached background work after reload (replace Memory Core: %s)",
  async (replaceMemory, { signal }) => {
    const state = await createOpenClawTestState({ label: "memory-background-reload" });
    const managers = new Set<RegisteredMemorySearchManager>();
    const instances: PluginInstance[] = [];
    const releases: Array<() => void> = [];
    const embedded: Array<{ generation: number; turn?: string; request?: AbortSignal }> = [];
    const request = new AbortController();
    const inTurn = <T>(run: () => T) =>
      openingTurn.run("opening-turn", () =>
        withPluginRuntimeGatewayRequestScope(
          { isWebchatConnect: () => false, signal: request.signal },
          run,
        ),
      );
    const config = (agentId: string, reason?: SyncReason): OpenClawConfig => ({
      ...memoryConfig(
        path.join(state.workspaceDir, agentId),
        {
          provider: providerId,
          model: "synthetic",
          fallback: "none",
          sources: reason?.startsWith("session") ? ["sessions"] : ["memory"],
          rememberAcrossConversations: true,
          cache: { enabled: false },
        },
        agentId,
      ),
      plugins: { enabled: false },
    });
    const addProvider = (host: RegistryHost, generation: number) => {
      const record = createPluginRecord({
        id: providerId,
        contracts: { embeddingProviders: [providerId] },
      });
      host.registry.plugins.push(record);
      const api = host.createApi(record, { config: config("bootstrap") });
      api.registerEmbeddingProvider({
        id: providerId,
        create: async () => ({
          provider: {
            id: providerId,
            model: "synthetic",
            embed: async () => [1, 0],
            embedBatch: async (texts) => {
              embedded.push({
                generation,
                turn: openingTurn.getStore(),
                request: getPluginRuntimeGatewayRequestScope()?.signal,
              });
              return texts.map(() => [1, 0]);
            },
          },
        }),
      });
      const instance = getPluginInstance(record) as PluginInstance;
      instances.push(instance);
      return instance;
    };
    const seedSession = async (agentId: string) => {
      const storePath = path.join(resolveSessionTranscriptsDirForAgent(agentId), "sessions.json");
      const sessionId = "background-session";
      const sessionKey = `agent:${agentId}:memory:${sessionId}`;
      const identity = { agentId, sessionId, sessionKey, storePath };
      await upsertSessionEntry({
        agentId,
        sessionKey,
        storePath,
        entry: { sessionId, updatedAt: Date.now() },
      });
      await appendSessionTranscriptMessageByIdentity({
        ...identity,
        message: {
          role: "user",
          timestamp: Date.now(),
          content: [{ type: "text", text: `Remember the violet ${agentId} background fact.` }],
        },
      });
      return identity;
    };
    const errors: unknown[] = [];
    try {
      const initial = registryHost();
      const oldProvider = addProvider(initial, 1);
      const memory = inTurn(() => loadMemory(initial, config("bootstrap")));
      instances.push(memory.instance);
      const boot = await inTurn(() => openManager(memory, config("bootstrap"), "bootstrap", "cli"));
      managers.add(boot.manager);
      const { prototype } = boot;
      const completions = new Map<string, ReturnType<typeof createDeferredCore<Promise<void>>>>();
      observeBackgroundSync(prototype, (_owner, params, work) => {
        if (params.reason) {
          completions.get(params.reason)?.resolve(work);
        }
      });
      const startupCompletions = new WeakMap<object, Promise<string[]>>();
      // oxlint-disable-next-line typescript/unbound-method -- The observer forwards the actual manager receiver with call().
      const startup = prototype.runSessionStartupCatchup;
      vi.spyOn(prototype, "runSessionStartupCatchup").mockImplementation(function (this: object) {
        const work = startup.call(this);
        startupCompletions.set(this, work);
        return work;
      });
      await boot.manager.close?.();
      managers.delete(boot.manager);

      const successor = registryHost();
      addProvider(successor, 2);
      const prepared = memory.runtime.prepareReload?.({
        retireRuntime: replaceMemory,
        retiringEmbeddingProviders: initial.registry.embeddingProviders.map(
          ({ provider }) => provider,
        ),
      });
      await expect(prepared?.drain()).resolves.toEqual({ errors: [] });
      let current = memory;
      if (replaceMemory) {
        await expect(memory.instance.dispose()).resolves.toEqual({ errors: [] });
        current = inTurn(() => loadMemory(successor, config("bootstrap")));
        instances.push(current.instance);
      } else {
        successor.registry.plugins.push(memory.record);
        successor.registry.memoryCapabilities.push(...initial.registry.memoryCapabilities);
      }
      adoptPluginRegistryRecords(successor.registry);
      await expect(oldProvider.dispose()).resolves.toEqual({ errors: [] });
      if (!replaceMemory) {
        prepared?.resume();
      }
      expect(current.instance === memory.instance).toBe(!replaceMemory);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      // Fake timers do not carry Node's async-resource context on their own.
      const timeout = globalThis.setTimeout;
      vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) =>
        timeout(AsyncLocalStorage.bind(callback), delay, ...args),
      );
      for (const reason of ["session-startup-catchup", "session-delta", "watch"] as const) {
        const agentId = reason;
        const cfg = config(agentId, reason);
        publishConfig(cfg);
        const workspace = path.join(state.workspaceDir, agentId);
        await writeMemory(workspace, "MEMORY.md", `Remember the violet ${reason} fact.`);
        let watchedWorkspace: ReturnType<typeof registerMemoryWorkspaceWatch> | undefined;
        if (reason === "watch") {
          watchedWorkspace = registerMemoryWorkspaceWatch(workspace);
          releases.push(watchedWorkspace.release);
        }
        if (reason === "session-startup-catchup") {
          await seedSession(agentId);
        }
        const completed = createDeferredCore<Promise<void>>();
        completions.set(reason, completed);
        const before = embedded.length;
        const opened = await inTurn(() => openManager(current, cfg, agentId));
        managers.add(opened.manager);
        if (reason === "session-startup-catchup" || reason === "session-delta") {
          const startupWork = startupCompletions.get(opened.raw);
          assert(startupWork, "Constructor must own startup discovery");
          await withinTest(startupWork, signal);
          if (reason === "session-delta") {
            await inTurn(async () => {
              const target = await seedSession(agentId);
              await publishSessionTranscriptUpdateByIdentity(target);
            });
          }
          await vi.advanceTimersByTimeAsync(30_000);
        } else if (reason === "watch") {
          const subscription = watchedWorkspace?.subscriptions.at(-1);
          assert(subscription, "Memory manager must subscribe to its workspace host");
          inTurn(subscription.notify);
        }
        await withinTest(completed.promise, signal);
        expect(embedded.slice(before), reason).not.toHaveLength(0);
        expect(
          embedded
            .slice(before)
            .every((entry) => entry.generation === 2 && !entry.turn && !entry.request),
          reason,
        ).toBe(true);
        expect(opened.manager.status().chunks, reason).toBeGreaterThan(0);
        await opened.manager.close?.();
        managers.delete(opened.manager);
      }
      if (replaceMemory) {
        await expect(async () =>
          memory.runtime.getMemorySearchManager({ cfg: config("retired"), agentId: "retired" }),
        ).rejects.toThrow("Plugin memory-core was reloaded or disabled");
      }
    } catch (error) {
      errors.push(error);
    } finally {
      // Convert synchronous cleanup throws into rejections so every owner still retires.
      const closed = await Promise.allSettled(
        [...managers].map(async (manager) => await manager.close?.()),
      );
      for (const release of releases.toReversed()) {
        release();
      }
      vi.restoreAllMocks();
      vi.useRealTimers();
      const disposed = await Promise.allSettled(
        instances.toReversed().map(async (instance) => await instance.dispose()),
      );
      const cleaned = await Promise.allSettled([cleanupState(state)]);
      errors.push(
        ...[...closed, ...disposed, ...cleaned].flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        ),
        ...disposed.flatMap((result) => (result.status === "fulfilled" ? result.value.errors : [])),
      );
    }
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "Memory background reload and cleanup failed");
    }
  },
);

it("cancels held detached maintenance embeddings during strict memory-core replacement", async ({
  signal,
}) => {
  const state = await createOpenClawTestState({
    label: "memory-detached-maintenance-strict-reload",
  });
  let holdRequests = false;
  const heldReqStarted = createDeferredCore<void>();
  const heldResClosed = createDeferredCore<void>();
  let heldResponse: http.ServerResponse | undefined;
  let heldResAborted = false;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
        input?: string | string[];
      };
      const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input ?? ""];
      if (holdRequests) {
        heldResponse = res;
        res.on("close", () => {
          if (!res.writableEnded) {
            heldResAborted = true;
            heldResClosed.resolve();
          }
        });
        heldReqStarted.resolve();
        return;
      }
      const data = inputs.map((_, index) => ({
        object: "embedding",
        index,
        embedding: [0.6, 0.8, 0, 0],
      }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data, model: "bge-small-local" }));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address !== "string", "Expected loopback embedding server port");
  const config = memoryConfig(state.workspaceDir, {
    provider: "openai",
    model: "bge-small-local",
    remote: { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "local-test-key" },
    sources: ["memory"],
    rememberAcrossConversations: false,
    store: { vector: { enabled: false } },
  });
  publishConfig(config);
  const host = registryHost();
  const memory = loadMemory(host, config);
  const index = host.registry.services.find(({ id }) => id === "memory-core-index");
  assert(index);
  host.registry.services = [index];
  let services: PluginServicesHandle | undefined;
  let maintenance: Promise<void> | undefined;
  try {
    await writeMemory(state.workspaceDir, "MEMORY.md", "# Memory\nInitial baseline fact.\n");
    services = await startPluginServices({ registry: host.registry, config });
    const { manager, raw } = await openManager(memory, config);
    await manager.sync?.({ reason: "initial", force: true });

    await writeMemory(
      state.workspaceDir,
      "memory/detached-maintenance.md",
      "# Maintenance\nUpdated note triggering detached automatic maintenance.\n",
    );
    const internals = raw as unknown as {
      dirty: boolean;
      syncPublishedIndexInBackground(params: { reason: string }): Promise<void>;
    };
    internals.dirty = true;
    holdRequests = true;
    const rawMaintenance = internals.syncPublishedIndexInBackground({ reason: "reconcile" });
    const maintenanceOutcome = rawMaintenance.then(
      () => ({ status: "fulfilled" as const }),
      (reason: unknown) => ({ status: "rejected" as const, reason }),
    );
    maintenance = rawMaintenance;
    await withinTest(heldReqStarted.promise, signal);

    // Verify the held HTTP response/socket is still open before strict reload begins.
    expect(heldResAborted).toBe(false);
    expect(heldResponse?.writableEnded).toBe(false);
    expect(heldResponse?.destroyed).toBe(false);

    const stopStart = Date.now();
    await services.reload(config, new Set([index.id]));
    const stopElapsedMs = Date.now() - stopStart;

    await withinTest(heldResClosed.promise, signal);
    expect(heldResAborted).toBe(true);
    expect(stopElapsedMs).toBeLessThan(PLUGIN_SERVICE_REPLACEMENT_STOP_TIMEOUT_MS);
    expect((await maintenanceOutcome).status).toBe("rejected");
    expect(internals.dirty).toBe(true);

    // Successor manager indexes the pending file cleanly once the embedder responds again.
    holdRequests = false;
    const successor = await openManager(memory, config);
    await successor.manager.sync?.({ reason: "successor-verify", force: true });
    const hits = await successor.manager.search("detached automatic maintenance", {
      maxResults: 5,
      minScore: 0,
    });
    expect(hits.some((entry) => entry.path === "memory/detached-maintenance.md")).toBe(true);
  } finally {
    holdRequests = false;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await maintenance?.catch(() => undefined);
    await services?.stop();
    await memory.instance.dispose();
    await cleanupState(state);
  }
});
