import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { afterEach, expect, it, vi } from "vitest";
import { buildAnthropicRequest } from "../../packages/ai/src/transports/anthropic-messages.js";
import { resolveAnthropicTransportOptions } from "../../packages/ai/src/transports/anthropic-transport-options.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveRuntimeWorkerThreadExecArgv } from "../infra/runtime-worker-url.js";
import { WorkerTaskPool } from "../infra/worker-task-pool.js";
import type { WorkerTaskInput } from "../infra/worker-task-pool.types.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import {
  prepareProviderManifestModelDefaults,
  restoreProfileDefaultBindings,
} from "../plugins/provider-manifest-defaults.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  closeOpenClawStateDatabaseByPathAsync,
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import {
  authProfileCredentialPublication,
  captureAuthProfileCredentialAuthority,
} from "../state/user-model-account-authority.js";
import { forceFullGc } from "../test-utils/retention.js";
import { writeAuthProfileJsonCell } from "./auth-profiles/sqlite-json-write.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import * as persistedCatalogs from "./plugin-model-catalog.js";
import { createPreparedModelCatalogWorker } from "./prepared-model-catalog-worker.js";
import { catalogAgentFacts } from "./prepared-model-catalog-worker.shared.test-support.js";
import type {
  PreparedModelCatalogWorkerTask,
  PreparedModelWorkerResult,
} from "./prepared-model-catalog-worker.types.js";
import { closePreparedModelRuntimeSnapshots } from "./prepared-model-runtime.lifecycle.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

vi.mock("../plugins/provider-manifest-defaults.generated.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-manifest-defaults.generated.js")>()),
  PROVIDER_MANIFEST_MODEL_DEFAULTS: [
    {
      profileId: "fixture/model",
      pluginId: "fixture",
      providerCatalogEntry: "catalog.ts",
      provider: "fixture",
      model: "model",
      defaultThinkingLevel: "high",
    },
  ],
}));

const transport = vi.hoisted(() => ({
  run: vi.fn<() => Promise<PreparedModelWorkerResult>>(),
  close: vi.fn(),
  enqueued: vi.fn(),
  capture: vi.fn<(input: PreparedModelCatalogWorkerTask) => void>(),
}));

// mock-isolation: only transport is controlled; the host and retained credential owner are real.
vi.mock("./prepared-model-catalog-worker.pool.js", () => ({
  GATEWAY_CATALOG_WORKERS: 1,
  CatalogWorkerTaskPool: class {
    isClosed = false;
    private active = false;
    private queue: Array<() => void> = [];
    constructor(
      _env: NodeJS.ProcessEnv,
      private readonly validate: (result: PreparedModelWorkerResult) => void,
    ) {}
    run(input: WorkerTaskInput<PreparedModelCatalogWorkerTask>) {
      return new Promise<PreparedModelWorkerResult>((resolve, reject) => {
        this.queue.push(() => {
          const finish = (error?: unknown, result?: PreparedModelWorkerResult) => {
            try {
              if (error) {
                reject(toErrorObject(error, "Catalog transport failed"));
              } else {
                this.validate(result!);
                resolve(result!);
              }
            } catch (failure) {
              reject(toErrorObject(failure, "Catalog validation failed"));
            } finally {
              this.active = false;
              this.dispatch();
            }
          };
          try {
            const prepared = typeof input === "function" ? input() : input;
            void Promise.resolve(prepared)
              .then((value) => {
                transport.capture(value);
                return transport.run();
              })
              .then((result) => finish(undefined, result), finish);
          } catch (error) {
            finish(error);
          }
        });
        transport.enqueued();
        this.dispatch();
      });
    }
    private dispatch() {
      if (!this.active && this.queue.length) {
        this.active = true;
        this.queue.shift()!();
      }
    }
    retire() {
      return this.close();
    }
    async close() {
      this.isClosed = true;
      transport.close();
    }
  },
}));

const dirs = useAutoCleanupTempDirTracker(afterEach);
const paths: string[] = [];
afterEach(async () => {
  await closePreparedModelRuntimeSnapshots();
  for (const pathname of paths.splice(0)) {
    await closeOpenClawStateDatabaseByPathAsync(pathname);
  }
  transport.run.mockReset();
  transport.close.mockReset();
  transport.enqueued.mockReset();
  transport.capture.mockReset();
});

function fixture(
  options: {
    gatewayOwned?: true;
    isCurrent?: () => boolean;
    pluginMetadataSnapshot?: Parameters<
      typeof createPreparedModelCatalogWorker
    >[0]["pluginMetadataSnapshot"];
    configuredRuntimeModels?: NonNullable<
      Parameters<typeof catalogAgentFacts>[2]
    >["configuredRuntimeModels"];
  } = {},
) {
  const stateDir = dirs.make("catalog-credential-publication-");
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  const database = openOpenClawStateDatabase({ env });
  paths.push(database.path);
  const context = captureOpenClawStateWorkerContext({ env });
  const profileId = "fixture:credential";
  const credential = { type: "api_key", provider: "fixture", key: "synthetic-key" } as const;
  runOpenClawStateWriteTransaction(
    () =>
      writeAuthProfileJsonCell(database.db, "store", "shared-state", {
        version: 1,
        profiles: { [profileId]: credential },
      }),
    { database },
  );
  const capture = () =>
    captureAuthProfileCredentialAuthority(
      context,
      {
        identity: `${context.admission.identity.key}:${context.admission.identity.birthtime ?? ""}`,
        databasePath: database.path,
      },
      profileId,
    );
  const authority = capture();
  authority.observe(credential);
  const retirement = new AbortController();
  const pluginMetadataSnapshot =
    options.pluginMetadataSnapshot ?? createPluginMetadataSnapshotFixture();
  const createWorker = () =>
    createPreparedModelCatalogWorker({
      agentFacts: catalogAgentFacts(
        {
          config: {},
          agentDir: path.join(stateDir, "agent"),
          ...(options.gatewayOwned ? { allowGatewaySubagentBinding: true } : { env }),
        },
        env,
        { configuredRuntimeModels: options.configuredRuntimeModels ?? [] },
      ),
      pluginMetadataSnapshot,
      isCurrent: options.isCurrent ?? (() => true),
      retirementSignal: retirement.signal,
    });
  const worker = createWorker();
  const dispatched = createDeferredCore();
  const outcome = createDeferredCore<PreparedModelWorkerResult>();
  transport.run.mockImplementation(() => {
    dispatched.resolve();
    return outcome.promise;
  });
  return {
    authority,
    capture,
    credential,
    worker,
    dispatched,
    outcome,
    database,
    profileId,
    env,
    retirement,
    createWorker,
    identity: `${context.admission.identity.key}:${context.admission.identity.birthtime ?? ""}`,
  };
}

it("publishes a failed task's committed credential before releasing denial", async () => {
  const { credential, capture, authority, worker, database, profileId, env } = fixture();
  const next = { ...credential, key: "refreshed-synthetic-key" };
  const workerUrl = new URL(
    "./test-helpers/catalog-credential-publication.worker.ts",
    import.meta.url,
  );
  const pool = new WorkerTaskPool<
    { path: string; store: AuthProfileStore },
    PreparedModelWorkerResult
  >({
    workerUrl,
    maxWorkers: 1,
    workerOptions: { env, execArgv: resolveRuntimeWorkerThreadExecArgv(workerUrl) },
  });
  let prepared: ReturnType<typeof capture> | undefined;
  transport.run.mockImplementation(() => {
    prepared = capture();
    prepared.observe(credential);
    expect(() => prepared!.readCurrentCredential()).toThrow();
    expect(() => authority.readCurrentCredential()).toThrow();
    return pool.run(
      {
        path: database.path,
        store: { version: 1, profiles: { [profileId]: next } },
      },
      {},
    );
  });
  try {
    await expect(worker.loadAuth({ providerIds: [] })).rejects.toThrow(
      "catalog failed after credential refresh",
    );
    expect(authority.readCurrentCredential()).toEqual(next);
    prepared!.observe(credential);
    expect(prepared!.readCurrentCredential()).toEqual(next);
  } finally {
    await pool.close();
  }
});

it("keeps credential authority denied when the worker outcome is unknown", async () => {
  const { worker, dispatched, authority, outcome, capture, credential } = fixture();
  const rejected = expect(worker.loadAuth({ providerIds: [] })).rejects.toThrow(
    "worker terminated",
  );
  await dispatched.promise;
  expect(() => authority.readCurrentCredential()).toThrow();
  outcome.reject(new Error("worker terminated"));
  await rejected;
  expect(() => authority.readCurrentCredential()).toThrow();
  const prepared = capture();
  prepared.observe(credential);
  expect(() => prepared.readCurrentCredential()).toThrow();
});

it("rejects a stale catalog before restoring its transferred profile bindings", async () => {
  const current = { value: true };
  const { worker, dispatched, outcome } = fixture({ isCurrent: () => current.value });
  const target = { defaultThinkingLevel: "high" };
  const pending = expect(worker.loadCatalog([])).rejects.toThrow("superseded");
  await dispatched.promise;
  current.value = false;
  outcome.resolve({
    status: "ok",
    kind: "catalog",
    authCredentials: [],
    snapshot: { entries: [], routeVariants: [] },
    profileDefaultBindings: [{ target, sourceIndex: 9 }],
    runtimeModels: new Map(),
    providerExpiries: new Map(),
    pluginCatalogs: [],
    configuredRuntimeModels: [],
    providerAuthLabels: new Map(),
    oauthRefreshProviders: [],
    credentials: {},
    authStore: { version: 1, profiles: {} },
    authModes: {},
  });
  await pending;
  expect(Object.getOwnPropertySymbols(target)).toEqual([]);
});

it("keeps configured target bindings through auth refresh and metadata reuse", async () => {
  const prepared = prepareProviderManifestModelDefaults({
    pluginId: "fixture",
    origin: "bundled",
    providerCatalogEntry: "catalog.ts",
    providerDiscoverySource: "/plugins/fixture/catalog.ts",
    modelCatalog: { providers: { fixture: { models: [{ id: "model" }] } } },
  });
  const compat = prepared.defaults!.fixture!.models[0]!.compat;
  const { worker } = fixture({
    pluginMetadataSnapshot: createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: "fixture",
          modelCatalog: prepared.modelCatalog,
          manifestModelDefaults: prepared.defaults,
        },
      ],
    }),
    configuredRuntimeModels: [
      {
        provider: "fixture",
        modelId: "model",
        model: makeProviderModelFixture({
          provider: "fixture",
          id: "model",
          api: "openai-completions",
          baseUrl: "https://models.example/v1",
          compat: { ...compat, supportsStore: false },
        }),
      },
    ],
  });
  const received: PreparedModelCatalogWorkerTask[] = [];
  transport.capture.mockImplementation((input) => received.push(structuredClone(input)));
  const auth = {
    credentials: {},
    authStore: { version: 1 as const, profiles: {} },
    authModes: {},
    authCredentials: [],
  };
  transport.run.mockResolvedValueOnce({ status: "ok", kind: "auth-refresh", ...auth });
  await worker.loadAuth({ providerIds: [] });
  const first = received[0]!.value;
  expect(first).toHaveProperty("pluginMetadataSnapshot");
  expect(first.catalogFacts.configuredRuntimeModels).toEqual([]);
  expect(first.configuredProfileDefaultBindings).toEqual([]);
  const sources = "profileDefaultSources" in first ? first.profileDefaultSources! : [];
  for (let request = 0; request < 2; request++) {
    transport.run.mockResolvedValueOnce({
      status: "ok",
      kind: "catalog",
      ...auth,
      snapshot: { entries: [], routeVariants: [] },
      runtimeModels: new Map(),
      providerExpiries: new Map(),
      pluginCatalogs: [],
      configuredRuntimeModels: [],
      providerAuthLabels: new Map(),
      oauthRefreshProviders: [],
    });
    await worker.loadCatalog([]);
    const value = received[request + 1]!.value;
    expect(value).not.toHaveProperty("pluginMetadataSnapshot");
    expect(value).not.toHaveProperty("metadataProfileDefaultBindings");
    expect(value).not.toHaveProperty("profileDefaultSources");
    const target = value.catalogFacts.configuredRuntimeModels[0]!.model.compat;
    expect(value.configuredProfileDefaultBindings?.[0]?.target).toBe(target);
    restoreProfileDefaultBindings(sources, value.configuredProfileDefaultBindings!);
    expect(Object.getOwnPropertySymbols(target!)).toHaveLength(1);
  }
  expect(received[1]!.value.catalogFacts.configuredRuntimeModels[0]!.model.compat).not.toBe(
    received[2]!.value.catalogFacts.configuredRuntimeModels[0]!.model.compat,
  );
});

it("releases a failed catalog's retired owner while its shared worker stays warm", async () => {
  const reference = await (async () => {
    const owner = { current: true };
    const ownerReference = new WeakRef(owner);
    const { worker, dispatched, outcome, retirement } = fixture({
      gatewayOwned: true,
      isCurrent: () => owner.current,
    });
    const failed = expect(worker.loadAuth({ providerIds: [] })).rejects.toThrow("worker failed");
    await dispatched.promise;
    outcome.reject(new Error("worker failed"));
    await failed;
    owner.current = false;
    retirement.abort();
    return ownerReference;
  })();
  transport.run.mockReset();
  const control = new WeakRef({});
  await nextTurn();
  forceFullGc();
  expect(control.deref()).toBeUndefined();
  expect(reference.deref()).toBeUndefined();
  expect(transport.close).not.toHaveBeenCalled();
});

it.each([false, true])(
  "preserves a queued successor's publication with sibling=%s",
  async (sibling) => {
    const { worker, createWorker, identity } = fixture({ gatewayOwned: true });
    const successor = sibling ? createWorker() : worker;
    const firstEntered = createDeferredCore();
    const secondQueued = createDeferredCore();
    const secondEntered = createDeferredCore();
    const first = createDeferredCore<PreparedModelWorkerResult>();
    const second = createDeferredCore<PreparedModelWorkerResult>();
    transport.enqueued
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(secondQueued.resolve);
    transport.run
      .mockImplementationOnce(() => {
        firstEntered.resolve();
        return first.promise;
      })
      .mockImplementationOnce(() => {
        secondEntered.resolve();
        return second.promise;
      });
    const unknown: unknown[] = [];
    const unsubscribe = authProfileCredentialPublication.subscribeFacts((change) => {
      if (change.kind === "unknown" && change.identity === identity) {
        unknown.push(change);
      }
    });
    try {
      const failed = expect(worker.loadAuth({ providerIds: [] })).rejects.toThrow("worker failed");
      await firstEntered.promise;
      const completed = expect(
        successor.loadAuth({ providerIds: [], profileIds: ["second"] }),
      ).rejects.toThrow("known catalog failure");
      await secondQueued.promise;
      first.reject(new Error("worker failed"));
      await secondEntered.promise;
      await failed;
      expect(unknown).toHaveLength(1);
      second.resolve({ status: "failed", error: "known catalog failure", authCredentials: [] });
      await completed;
      expect(unknown).toHaveLength(1);
    } finally {
      first.reject(new Error("worker failed"));
      second.resolve({ status: "failed", error: "known catalog failure", authCredentials: [] });
      unsubscribe();
    }
  },
);

it.each(["saved", "unchanged", "failed"] as const)(
  "publishes only committed plugin output limits (%s)",
  async (mode) => {
    const pluginMetadataSnapshot = createPluginMetadataSnapshotFixture({
      plugins: [{ id: "fixture", providers: ["fixture"] }],
    });
    const { worker } = fixture({ pluginMetadataSnapshot });
    const model = makeProviderModelFixture({
      provider: "fixture",
      id: "live-only",
      api: "anthropic-messages",
      baseUrl: "https://models.example.test",
      maxTokens: 128000,
      reasoning: true,
    });
    const root = { ...model, provider: "unsaved-root" };
    const catalog = {
      pluginId: "fixture",
      contents: JSON.stringify({
        generatedBy: persistedCatalogs.PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: {
          fixture: {
            api: model.api,
            baseUrl: model.baseUrl,
            models: [
              {
                id: model.id,
                name: model.name,
                maxTokens: model.maxTokens,
                contextWindow: model.contextWindow,
                reasoning: model.reasoning,
                input: model.input,
                cost: model.cost,
              },
            ],
          },
        },
      }),
    };
    const replace = persistedCatalogs.replacePersistedPluginModelCatalogs;
    const results: boolean[] = [];
    const commit = vi
      .spyOn(persistedCatalogs, "replacePersistedPluginModelCatalogs")
      .mockImplementation(async (params) => {
        if (mode === "failed") {
          throw new Error("synthetic catalog commit failure");
        }
        const result = await replace(params);
        results.push(result.changed);
        return result;
      });
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const reply: PreparedModelWorkerResult = {
      status: "ok",
      kind: "catalog",
      authCredentials: [],
      snapshot: { entries: [], routeVariants: [] },
      runtimeModels: new Map([
        ["fixture", [model]],
        ["unsaved-root", [root]],
      ]),
      providerExpiries: new Map(),
      pluginCatalogs: [catalog],
      configuredRuntimeModels: [],
      providerAuthLabels: new Map(),
      oauthRefreshProviders: [],
      credentials: {},
      authStore: { version: 1, profiles: {} },
      authModes: {},
    };
    transport.run.mockImplementation(async () => structuredClone(reply));
    try {
      if (mode === "unchanged") {
        await worker.loadCatalog([]);
      }
      const publication = await worker.loadCatalog([]);
      const selected: ProviderRuntimeModel = publication.runtimeModels.get("fixture")![0]!;
      expect(selected).toMatchObject({ api: model.api, baseUrl: model.baseUrl, maxTokens: 128000 });
      expect(selected.maxTokensSource).toBe(mode === "failed" ? undefined : "discovered");
      const unsaved: ProviderRuntimeModel = publication.runtimeModels.get("unsaved-root")![0]!;
      expect(unsaved.maxTokensSource).toBeUndefined();
      expect(model).not.toHaveProperty("maxTokensSource");
      expect(selected.api).toBe("anthropic-messages");
      const anthropic = { ...selected, api: "anthropic-messages" as const };
      const { params } = await buildAnthropicRequest(
        anthropic,
        { messages: [] },
        resolveAnthropicTransportOptions(anthropic, { reasoning: "off" }),
        "transport",
        false,
        false,
      );
      expect(params.max_tokens).toBe(mode === "failed" ? 32000 : 128000);
      expect(results).toEqual(
        mode === "failed" ? [] : mode === "unchanged" ? [true, false] : [true],
      );
      expect(warning).toHaveBeenCalledTimes(mode === "failed" ? 1 : 0);
    } finally {
      commit.mockRestore();
      warning.mockRestore();
    }
  },
);
