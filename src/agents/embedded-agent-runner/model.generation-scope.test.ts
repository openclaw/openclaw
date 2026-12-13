import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectBytesEqual } from "../../../test/helpers/file-snapshots.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { captureRuntimeConfigAsyncReader } from "../../config/io.js";
import { getRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { SQLITE_READONLY_CHILD_ARG } from "../../infra/runtime-process-entrypoints.js";
import { withSqliteReadOnlyWorkerScope } from "../../infra/sqlite-readonly-worker.js";
import { withPluginMetadataSnapshotScope } from "../../plugins/current-plugin-metadata-snapshot.js";
import { resolveInstalledPluginIndexPolicyHash } from "../../plugins/installed-plugin-index-policy.js";
import { clearPluginMetadataLifecycleCaches } from "../../plugins/plugin-metadata-lifecycle.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import "../../templates/tool-policy-runtime.js";
import { connectUserModelAccount } from "../../state/user-model-accounts.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { ensureAuthProfileStoreWithoutExternalProfiles } from "../auth-profiles/store-runtime.js";
import { withAuthProfileStoreAgentDir } from "../auth-profiles/store.js";
import { resolveModelPluginMetadataSnapshot } from "../model-discovery-context.js";
import type { PreparedConfiguredRuntimeModel } from "../prepared-model-runtime.types.js";
import { materializePreparedRuntimeModel } from "../runtime-plan/materialize-model.js";
import { AuthStorage, ModelRegistry } from "../sessions/index.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import { createModelAliasMetadata } from "./model-alias-metadata.test-support.js";
import { resolveTieredModel } from "./model-resolution.js";
import {
  createEmptyPreparedModelRuntimeFixture,
  guardModelFixtureAuth,
} from "./model.fixture.test-support.js";
import {
  createModelGenerationFixture,
  publishCurrentModelGeneration,
  resetModelGenerationFixtureState,
} from "./model.generation-scope.test-support.js";
import { createEmptyAgentDiscoveryStores, resolveModelAsync } from "./model.js";
import { createPreparedConfiguredRuntimeModelLookup } from "./model.static-id.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const mocked = { ...actual, spawn: vi.fn(actual.spawn) };
  return { ...mocked, default: mocked };
});

let state: OpenClawTestState;
let auth: ReturnType<typeof guardModelFixtureAuth>;
beforeEach(async () => {
  state = await createOpenClawTestState({
    label: "model-generation",
    env: { CODEX_HOME: undefined },
  });
  auth = guardModelFixtureAuth(state.root);
});
afterEach(async () => {
  try {
    auth.verify();
  } finally {
    auth.spy.mockRestore();
    await state.cleanup();
  }
});

function generationFixture(
  options: Omit<
    Parameters<typeof createModelGenerationFixture>[0],
    "agentDir" | "workspaceDir" | "config"
  > & { config?: OpenClawConfig },
) {
  return createModelGenerationFixture({
    agentDir: state.agentDir(),
    workspaceDir: state.workspaceDir,
    config: {},
    ...options,
  });
}

async function resolveGeneration(
  generation: ReturnType<typeof createModelGenerationFixture>,
  authProfileId?: string,
) {
  const { preparedModelRuntime } = generation;
  const stores = preparedModelRuntime.createStores();
  return await resolveModelAsync(
    generation.requestProvider,
    generation.modelId,
    preparedModelRuntime.agentDir,
    preparedModelRuntime.config,
    {
      ...stores,
      allowBundledStaticCatalogFallback: true,
      preparedModelRuntime,
      skipAgentDiscovery: true,
      workspaceDir: preparedModelRuntime.workspaceDir,
      authProfileId,
    },
  );
}

it("resolves an embedded model without cloning the admitted inventory", async () => {
  const provider = "generation-live-catalog";
  const modelId = "selected";
  const models = new Map([
    [
      provider,
      [modelId, "sibling"].map((id) =>
        makeProviderModelFixture({
          id,
          provider,
          api: "openai-completions",
          baseUrl: "https://fixture.example.test/v1",
        }),
      ),
    ],
  ]);
  const template = ModelRegistry.inMemory(AuthStorage.inMemory());
  const { preparedModelRuntime } = generationFixture({
    label: "live-catalog",
    provider,
    modelId,
    createStores: (_, selected) => {
      const authStorage = AuthStorage.inMemory();
      return { authStorage, modelRegistry: template.fork(authStorage, models, selected) };
    },
  });
  const clone = vi.spyOn(globalThis, "structuredClone");
  try {
    const { resolution } = await resolveTieredModel({
      provider,
      modelId,
      agentDir: state.agentDir(),
      config: preparedModelRuntime.config,
      workspaceDir: state.workspaceDir,
      preparedModelRuntime,
    });
    expect(resolution.model?.id).toBe(modelId);
    expect(
      clone.mock.calls.some(
        ([value]) => Array.isArray(value) && value.some((row) => row?.id === "sibling"),
      ),
    ).toBe(false);
    expect(resolution.modelRegistry.getAll().map((row) => row.id)).toEqual([modelId, "sibling"]);
  } finally {
    clone.mockRestore();
  }
});

async function createExternalCodexGeneration() {
  const codexDir = path.join(state.home, ".codex");
  const payload = Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.now() / 1_000) + 86_400 }),
  ).toString("base64url");
  await fs.mkdir(codexDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(
    path.join(codexDir, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        id_token: `synthetic.${payload}.signature`,
        access_token: `synthetic.${payload}.signature`,
        refresh_token: "synthetic-refresh-never-sent",
        account_id: "synthetic-account",
      },
    }),
    { mode: 0o600 },
  );
  vi.spyOn(globalThis, "fetch").mockImplementation(() => {
    throw new Error("Model auth discovery must not contact a provider");
  });
  const generation = generationFixture({
    provider: "openai",
    requestProvider: "openai",
    label: "external-codex",
  });
  publishCurrentModelGeneration(generation);
  await state.writeAuthProfiles({ version: 1, profiles: {} });
  return generation;
}

describe("model runtime generation scope", () => {
  beforeEach(() => {
    clearPluginMetadataLifecycleCaches();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetModelGenerationFixtureState();
  });

  it("keeps automatic host auth separate from native Codex credentials", async () => {
    const generation = await createExternalCodexGeneration();
    const result = await resolveGeneration(generation);
    expect(result.model?.id).toBe(generation.modelId);
    expect(result.authStorage.get("openai")).toBeUndefined();
    expect(
      ensureAuthProfileStoreWithoutExternalProfiles(state.agentDir()).profiles["openai:default"],
    ).toBeUndefined();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("does not replace a missing managed profile with an external Codex account", async () => {
    const generation = await createExternalCodexGeneration();
    await state.writeAuthProfiles({
      version: 1,
      profiles: {
        "openai:managed": {
          provider: "openai",
          type: "oauth",
          access: "synthetic-managed-access",
          refresh: "synthetic-managed-refresh",
          expires: Date.now() + 86_400_000,
          accountId: "managed-account",
        },
      },
    });

    await expect(resolveGeneration(generation, "openai:missing")).rejects.toMatchObject({
      code: "selected_auth_profile_unavailable",
      reason: "auth",
      status: undefined,
    });
    expect(generation.resolveDynamicModel).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("reports a removed selected credential before reusing dynamic model metadata", async () => {
    const generation = generationFixture({
      label: "revoked",
    });
    const profileId = `${generation.provider}:selected`;
    await state.writeAuthProfiles({
      version: 1,
      profiles: {
        [profileId]: { type: "api_key", provider: generation.provider, key: "synthetic-key" },
      },
    });
    expect((await resolveGeneration(generation, profileId)).model?.id).toBe(generation.modelId);
    await state.writeAuthProfiles({ version: 1, profiles: {} });
    generation.resolveDynamicModel.mockClear();

    await expect(resolveGeneration(generation, profileId)).rejects.toMatchObject({
      code: "selected_auth_profile_unavailable",
      reason: "auth",
      status: undefined,
    });
    expect(generation.resolveDynamicModel).not.toHaveBeenCalled();
  });

  it("resolves a config-only AWS SDK profile without requiring a stored credential", async () => {
    const provider = "amazon-bedrock";
    const profileId = `${provider}:default`;
    const generation = generationFixture({
      provider,
      requestProvider: provider,
      config: {
        auth: { profiles: { [profileId]: { provider, mode: "aws-sdk" } } },
        models: {
          providers: {
            [provider]: { auth: "aws-sdk", baseUrl: "https://example.test", models: [] },
          },
        },
      },
      label: "aws",
    });

    expect((await resolveGeneration(generation, profileId)).model?.id).toBe(generation.modelId);
    expect(generation.resolveDynamicModel).toHaveBeenCalledWith(
      expect.objectContaining({ authProfileId: profileId, authProfileMode: "aws-sdk" }),
    );
  });

  it("passes the selected personal auth mode into dynamic model discovery", async () => {
    const generation = generationFixture({
      label: "personal",
    });
    const owner = ensureProfileForEmail("alice@example.test");
    const { authProfileId } = connectUserModelAccount({
      ownerProfileId: owner.id,
      credential: {
        type: "oauth",
        provider: generation.provider,
        access: "synthetic-personal-access",
        refresh: "synthetic-personal-refresh",
        expires: Date.now() + 600_000,
      },
      assertCurrent() {},
    });

    const result = await resolveGeneration(generation, authProfileId);

    expect(result.model?.provider).toBe(generation.provider);
    const [context] =
      vi.mocked(generation.pluginRegistry.providers[0]!.provider.resolveDynamicModel!).mock
        .lastCall ?? [];
    expect({
      authProfileId: context?.authProfileId,
      authProfileMode: context?.authProfileMode,
    }).toEqual({
      authProfileId,
      authProfileMode: "oauth",
    });
  });

  it("fills the missing registry from the prepared runtime with caller auth", async () => {
    const provider = "generation-stores";
    const modelId = "literal-store-model";
    const createStores = (label: string) => {
      const authStorage = AuthStorage.inMemory({});
      authStorage.setRuntimeApiKey(provider, `fixture-${label}-key`);
      const modelRegistry = ModelRegistry.inMemory(authStorage);
      modelRegistry.registerProvider(provider, {
        api: "openai-completions",
        baseUrl: "https://stores.example.test/v1",
        models: [
          {
            id: modelId,
            name: label,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 32_768,
            maxTokens: 4_096,
          },
        ],
      });
      return { authStorage, modelRegistry };
    };
    const preparedStores = createStores("prepared");
    const callerStores = createStores("caller");
    const generation = generationFixture({
      label: "stores",
      provider,
      requestProvider: provider,
      modelId,
      createStores: () => preparedStores,
    });
    const { preparedModelRuntime } = generation;

    const result = await resolveModelAsync(
      provider,
      modelId,
      preparedModelRuntime.agentDir,
      preparedModelRuntime.config,
      {
        authStorage: callerStores.authStorage,
        preparedModelRuntime,
        skipAgentDiscovery: true,
        workspaceDir: preparedModelRuntime.workspaceDir,
      },
    );

    expect(result.authStorage).toBe(callerStores.authStorage);
    const model = expectDefined(result.model, "resolved fixture model");
    expect(model).toMatchObject({
      provider,
      id: modelId,
      name: "prepared",
      contextWindow: 32_768,
      maxTokens: 4_096,
    });
    expect(await result.modelRegistry.getApiKeyAndHeaders(model)).toMatchObject({
      apiKey: "fixture-caller-key",
    });
    expect(await preparedStores.modelRegistry.getApiKeyAndHeaders(model)).toMatchObject({
      apiKey: "fixture-prepared-key",
    });
  });

  it("preserves metadata compatibility for mutable-scope discovery", async () => {
    const config = { plugins: { enabled: false } } satisfies OpenClawConfig;
    await state.writeConfig(config);
    await captureRuntimeConfigAsyncReader()();
    const generation = generationFixture({
      label: "compatibility",
    });
    const resolve = () =>
      resolveModelPluginMetadataSnapshot({
        workspaceDir: state.workspaceDir,
      });
    const snapshot = withPluginMetadataSnapshotScope(generation.metadataSnapshot, resolve, {
      config: generation.preparedModelRuntime.config,
    });
    expect(snapshot).not.toBe(generation.metadataSnapshot);
    expect(snapshot).toMatchObject({ policyHash: resolveInstalledPluginIndexPolicyHash(config) });
    expect(getRuntimeConfigSnapshot()?.plugins?.enabled).toBe(false);
  });

  it("selects from a prepared generation without reading or publishing ambient config", async () => {
    const generation = generationFixture({
      label: "cold-owned",
    });
    await state.writeConfig({ gateway: { mode: "local" } });
    await state.writeAuthProfiles({
      version: 1,
      profiles: {
        [`${generation.provider}:selected`]: {
          type: "api_key",
          provider: generation.provider,
          key: "synthetic-owned-generation-key",
        },
      },
    });
    const databasePath = openOpenClawStateDatabase({ env: state.env }).path;
    await closeOpenClawStateDatabaseAsync();
    const preparedPaths: Array<string | null> = [];
    const execPaths: Array<string | null> = [];
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    const exec = vi.spyOn(DatabaseSync.prototype, "exec");
    DatabaseSync.prototype.prepare = function (this: DatabaseSync, query) {
      preparedPaths.push(this.location());
      return prepare.call(this, query);
    };
    DatabaseSync.prototype.exec = function (this: DatabaseSync, query) {
      execPaths.push(this.location());
      return exec.call(this, query);
    };
    const rowReads = [
      prepare,
      ...(["get", "all", "run", "iterate"] as const).map((method) =>
        vi.spyOn(StatementSync.prototype, method),
      ),
    ];
    // Calibrate on the real root database before measuring the complete selection.
    const negative = new DatabaseSync(databasePath, { readOnly: true });
    try {
      expect(
        negative.prepare("SELECT role FROM schema_meta WHERE meta_key = 'primary'").get(),
      ).toMatchObject({ role: "global" });
      expect(prepare).toHaveBeenCalledOnce();
      expect(preparedPaths).toEqual([databasePath]);
      negative.exec("SELECT 1");
      expect(execPaths).toEqual([databasePath]);
    } finally {
      negative.close();
    }
    for (const spy of rowReads) {
      spy.mockClear();
    }
    preparedPaths.length = 0;
    execPaths.length = 0;
    const before = await fs.readFile(databasePath);
    expect(getRuntimeConfigSnapshot()).toBeNull();
    try {
      const { resolution } = await resolveTieredModel({
        provider: generation.provider,
        modelId: generation.modelId,
        agentDir: state.agentDir(),
        config: generation.preparedModelRuntime.config,
        workspaceDir: state.workspaceDir,
        preparedModelRuntime: generation.preparedModelRuntime,
      });
      expect(resolution.model).toMatchObject({
        provider: generation.provider,
        id: generation.modelId,
        name: "Runtime COLD-OWNED",
      });
      for (const spy of rowReads) {
        expect(spy).not.toHaveBeenCalled();
      }
      expect(execPaths).toEqual([]);
      expect(getRuntimeConfigSnapshot()).toBeNull();
      expectBytesEqual(await fs.readFile(databasePath), before, "shared-state database");
    } finally {
      for (const spy of rowReads) {
        spy.mockRestore();
      }
      exec.mockRestore();
    }
  });

  it("preserves the retirement remedy when the selected route has no discoverable model", async () => {
    const provider = "generation-retirement-miss";
    const generation = generationFixture({
      config: {
        models: {
          providers: {
            [provider]: {
              api: "openai-completions",
              baseUrl: "https://subscription.example/v1",
              models: [],
            },
          },
        },
      },
      label: "retirement-miss",
      provider,
      suppression: {
        retirement: { replacedBy: "current-model" },
        when: { baseUrlHosts: ["subscription.example"] },
      },
    });
    generation.pluginRegistry.providers[0]!.provider.resolveDynamicModel = () => undefined;

    const result = await resolveGeneration(generation);

    expect(result.model).toBeUndefined();
    expect(result.error).toContain("openclaw doctor --fix");
    expect(result.error).toContain("current-model");
  });

  it("keeps the retirement failure discovered by the prepared catalog tier", async () => {
    const generation = generationFixture({
      label: "tiered-retirement",
      runtimeBaseUrl: "https://subscription.example/v1",
      withRegistry: false,
      suppression: {
        retirement: { replacedBy: "current-model" },
        when: { baseUrlHosts: ["subscription.example"] },
      },
    });
    const stores = generation.preparedModelRuntime.createStores();
    vi.spyOn(stores.modelRegistry, "find").mockReturnValue(generation.resolveDynamicModel());
    generation.preparedModelRuntime.createStores = () => stores;

    const { resolution } = await resolveTieredModel({
      provider: generation.provider,
      modelId: generation.modelId,
      agentDir: state.agentDir(),
      config: generation.preparedModelRuntime.config,
      workspaceDir: state.workspaceDir,
      preparedModelRuntime: generation.preparedModelRuntime,
    });

    expect(resolution.model).toBeUndefined();
    expect(resolution.error).toContain("openclaw doctor --fix");
    expect(resolution.error).toContain("current-model");
  });

  it.each([
    { ambientScope: true, invalidation: "none" },
    { ambientScope: false, invalidation: "abort" },
    { ambientScope: false, invalidation: "authority" },
  ] as const)(
    "retains auth readers during model selection (ambient=$ambientScope, invalidation=$invalidation)",
    async ({ ambientScope, invalidation }) => {
      const provider = "generation-selected";
      const children: ChildProcess[] = [];
      let liveDuringPreparation: ChildProcess[] = [];
      let liveAfterSelection: ChildProcess[] = [];
      let current = true;
      const controller = new AbortController();
      const stopped = new Error("Model selection stopped during preparation");
      const generation = generationFixture({
        label: "readonly-reuse",
        provider,
        requestProvider: provider,
        prepareDynamicModel: async () => {
          liveDuringPreparation = children.filter((child) => child.exitCode === null);
          await Promise.resolve();
          if (invalidation === "abort") {
            controller.abort(stopped);
          }
          if (invalidation === "authority") {
            current = false;
          }
        },
      });
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          [`${provider}:default`]: {
            type: "api_key",
            provider,
            key: "synthetic-selected-provider-key",
          },
        },
      });
      const actual =
        await vi.importActual<typeof import("node:child_process")>("node:child_process");
      try {
        const resolving = withAuthProfileStoreAgentDir(state.agentDir(), state.stateDir, () => {
          auth.spy.mockClear();
          vi.mocked(spawn).mockImplementation((...args) => {
            const child = actual.spawn(...args);
            if (
              Array.isArray(args[1]) &&
              args[1].includes(SQLITE_READONLY_CHILD_ARG) &&
              args[1].includes("session")
            ) {
              children.push(child);
            }
            return child;
          });
          const select = async () => {
            const selected = await resolveTieredModel({
              abortSignal: controller.signal,
              assertCurrent: () => {
                if (!current) {
                  throw stopped;
                }
              },
              provider,
              modelId: generation.modelId,
              agentDir: state.agentDir(),
              config: generation.preparedModelRuntime.config,
              workspaceDir: state.workspaceDir,
              preparedModelRuntime: generation.preparedModelRuntime,
            });
            liveAfterSelection = children.filter((child) => child.exitCode === null);
            return selected;
          };
          return ambientScope ? withSqliteReadOnlyWorkerScope(select) : select();
        });
        if (invalidation === "none") {
          const result = await resolving;
          expect(result.provider).toBe(provider);
          expect(result.resolution.model).toMatchObject({
            id: generation.modelId,
            provider,
            name: "Runtime READONLY-REUSE",
          });
        } else {
          await expect(resolving).rejects.toBe(stopped);
        }
        expect(auth.spy.mock.calls.map(([, options]) => options?.migrationProvider)).toEqual([
          provider,
        ]);
        if (invalidation === "authority") {
          expect(generation.resolveDynamicModel).not.toHaveBeenCalled();
        } else {
          expect(generation.resolveDynamicModel).toHaveBeenCalledWith(
            expect.objectContaining({
              authProfileId: `${provider}:default`,
              authProfileMode: "api_key",
            }),
          );
        }
        expect(children).toMatchObject([{ exitCode: null, connected: true }]);
        expect(liveDuringPreparation).toEqual(children);
        expect(liveAfterSelection).toEqual(invalidation === "none" ? children : []);
      } finally {
        vi.mocked(spawn).mockImplementation(actual.spawn);
      }
    },
  );

  it("keeps concurrent prepared generations isolated across awaited runtime hooks", async () => {
    const config = {} satisfies OpenClawConfig;
    let arrivals = 0;
    const { promise: gate, resolve: release } = createDeferred();
    const prepareDynamicModel = async () => {
      arrivals += 1;
      if (arrivals === 2) {
        release();
      }
      await gate;
    };
    const generationA = generationFixture({
      config,
      label: "a",
      prepareDynamicModel,
    });
    const generationB = generationFixture({
      config,
      label: "b",
      prepareDynamicModel,
    });
    publishCurrentModelGeneration(generationB);

    const resolutions = [resolveGeneration(generationA), resolveGeneration(generationB)] as const;
    try {
      const [resultA, resultB] = await Promise.all(resolutions);
      expect(resultA.model).toMatchObject({
        provider: generationA.provider,
        name: "Runtime A",
        mediaInput: { image: generationA.staticImagePolicy },
      });
      expect(resultB.model).toMatchObject({
        provider: generationB.provider,
        name: "Runtime B",
        mediaInput: { image: generationB.staticImagePolicy },
      });
    } finally {
      // A resolution can reject before both hooks arrive. Release its sibling
      // and join both owners before afterEach deletes their fixture state.
      release();
      await Promise.allSettled(resolutions);
    }
  });

  it("keeps metadata-only prepared generations from borrowing current runtime hooks", async () => {
    const config = {} satisfies OpenClawConfig;
    const generationA = generationFixture({
      config,
      label: "a",
      withRegistry: false,
    });
    const generationB = generationFixture({
      config,
      label: "b",
    });
    publishCurrentModelGeneration(generationB);

    const result = await resolveGeneration(generationA);

    expect(result.error).toBeUndefined();
    expect(result.model).toMatchObject({
      provider: generationA.provider,
      name: "Static A",
      mediaInput: { image: generationA.staticImagePolicy },
    });
    expect(generationB.resolveDynamicModel).not.toHaveBeenCalled();
  });
});

describe("prepared model identity and captured policy", () => {
  const provider = "configured-index-fixture",
    baseUrl = "https://configured-index.example.invalid/v1";
  const model = (id: string) => ({
    ...makeProviderModelFixture({ provider, id, api: "openai-completions", baseUrl }),
    contextWindow: 16_000,
    maxTokens: 4_096,
  });
  const rows: PreparedConfiguredRuntimeModel[] = ["first", "second"].map((modelId, index) => ({
    provider,
    modelId,
    model: { ...model(modelId), mediaInput: { image: { maxSidePx: 1100 * (index + 1) } } },
  }));
  function snapshot(aliases: Record<string, string>, ids: string[]) {
    const metadataSnapshot = createModelAliasMetadata(provider, aliases);
    const stores = createEmptyAgentDiscoveryStores();
    stores.modelRegistry.registerProvider(provider, {
      api: "openai-completions",
      baseUrl,
      models: ids.map(model),
    });
    return {
      ...createEmptyPreparedModelRuntimeFixture({
        agentDir: state.agentDir(),
        config: {},
        metadataSnapshot,
        createStores: () => stores,
      }),
      configuredRuntimeModels: rows,
      findConfiguredRuntimeModel: createPreparedConfiguredRuntimeModelLookup(
        rows,
        metadataSnapshot,
      ),
    };
  }
  const resolve = (
    preparedModelRuntime: ReturnType<typeof snapshot>,
    modelId: string,
    selected = true,
  ) =>
    resolveModelAsync(
      provider,
      modelId,
      state.agentDir(),
      {},
      {
        ...preparedModelRuntime.createStores(),
        preparedModelRuntime,
        ...(selected ? { modelIdSource: "selected" as const } : {}),
        skipAgentDiscovery: true,
        skipProviderRuntimeHooks: true,
        allowBundledStaticCatalogFallback: true,
      },
    );
  it("retains old policy indexes through projections while new snapshots use new policies", async () => {
    const old = snapshot({ selected: "first" }, ["selected"]),
      current = snapshot({ selected: "second" }, ["selected"]),
      projected = { ...old, activeProjectKeys: ["fixture-project"] };
    await withPluginRuntimeGenerationScope(
      { metadataSnapshot: current.metadataSnapshot },
      async () => {
        expect((await resolve(old, "selected")).model).toMatchObject({
          mediaInput: { image: { maxSidePx: 1100 } },
        });
        expect((await resolve(projected, "selected")).model).toMatchObject({
          mediaInput: { image: { maxSidePx: 1100 } },
        });
      },
    );
    await withPluginRuntimeGenerationScope({ metadataSnapshot: old.metadataSnapshot }, async () => {
      expect((await resolve(current, "selected")).model).toMatchObject({
        mediaInput: { image: { maxSidePx: 2200 } },
      });
    });
  });
  it.each(["credential", "route"] as const)(
    "preserves the selected executable ID during %s materialization",
    async (mode) => {
      const prepared = snapshot({ entry: "middle", middle: "final" }, ["middle", "final"]);
      const selected = await resolve(prepared, "entry", false);
      expect(selected.model?.id).toBe("middle");
      const materialized = await materializePreparedRuntimeModel({
        plan: {
          providerForAuth: provider,
          authProfileProviderForAuth: provider,
          selectedAuthMode: "api-key",
          ...(mode === "route"
            ? {
                modelRoute: {
                  provider,
                  modelId: "middle",
                  api: "openai-completions" as const,
                  baseUrl,
                  authRequirement: "api-key" as const,
                  requestTransportOverrides: "none" as const,
                },
              }
            : {}),
        },
        provider,
        modelId: "middle",
        model: selected.model,
        metadataSnapshot: prepared.metadataSnapshot,
        forceResolve: true,
        resolveModel: () => resolve(prepared, "middle"),
      });
      expect(materialized?.id).toBe("middle");
    },
  );
});
