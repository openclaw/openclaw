// oxfmt-ignore
import { usePreparedModelRuntimeHarness } from "../agents/prepared-model-runtime.test-harness.js";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { resolveApiKeyForProfile } from "../agents/auth-profiles/oauth.js";
import { runtimeAuthProfileRowsCache } from "../agents/auth-profiles/runtime-persisted-rows.js";
import { loadAuthProfileStoreWithoutExternalProfiles } from "../agents/auth-profiles/store-runtime.js";
import * as authProfileStoreUpdate from "../agents/auth-profiles/store-update.js";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import {
  prepareModelRuntimeSnapshot,
  refreshPreparedModelRuntimeSnapshots,
} from "../agents/prepared-model-runtime.js";
import { completionModelDefinition } from "../agents/simple-completion.test-support.js";
import { readConfigFileSnapshot, transformConfigFileWithRetry } from "../config/config.js";
import { resolveAgentModelPrimaryValue } from "../config/model-input.js";
import { getRuntimeConfigWriteApplication } from "../config/runtime-write-application.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadPluginManifest } from "../plugins/manifest.js";
import { bindPluginMetadataSnapshotCache } from "../plugins/plugin-cache.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { activateSavedSetupCredential } from "../system-agent/setup-inference-credential-access.js";
import {
  captureSetupInferenceFileUndo,
  commitSetupInferenceActivation,
  type SetupInferenceConfigTarget,
} from "../system-agent/setup-inference-transition.js";
import { startGatewayConfigReloader } from "./config-reload.js";
import { ownedConfigReloadOptions } from "./config-reload.test-support.js";
import { installWatcherMock } from "./config-reload.watcher.test-support.js";

const harness = usePreparedModelRuntimeHarness({ label: "activation-reloader" });
beforeEach(() => {
  const { state, mocks } = harness;
  bindPluginMetadataSnapshotCache(mocks.pluginMetadataSnapshot);
  mocks.configuredAgentIds = ["default"];
  mocks.configuredWorkspaces.set("default", state.workspaceDir);
});

it("the real reloader restores the working connection after failed credential activation", async () => {
  const { state } = harness;
  const agentDir = state.agentDir("default");
  const previous: OpenClawConfig = {
    gateway: { mode: "local" },
    plugins: { slots: { memory: "none" } },
    models: {
      providers: {
        openai: {
          baseUrl: "https://fixture.invalid/v1",
          api: "openai-responses",
          apiKey: "fixture-key",
          models: ["working", "verified"].map((name) =>
            completionModelDefinition({ id: `fixture-${name}`, name }),
          ),
        },
      },
    },
    agents: {
      entries: { default: {} },
      defaults: { workspace: state.workspaceDir, model: "openai/fixture-working" },
    },
  };
  const candidate = structuredClone(previous);
  candidate.agents!.defaults!.model = "openai/fixture-verified";
  const profileId = "openai:pending-activation";
  const promotedCredential: AuthProfileCredential = {
    type: "api_key",
    provider: "openai",
    key: "fixture-replacement-key",
  };
  const pendingCredential: AuthProfileCredential = {
    ...promotedCredential,
    setup: {
      replacement: true,
      modelRef: "openai/fixture-verified",
      configJson: JSON.stringify(candidate),
    },
  };
  await state.writeAuthProfiles(
    { version: 1, profiles: { [profileId]: pendingCredential } },
    "default",
  );
  await state.writeConfig(previous);
  await refreshPreparedModelRuntimeSnapshots(previous);
  const initial = await readConfigFileSnapshot();
  const watcher = installWatcherMock();
  const startWatcher = watcher.adapter.start;
  watcher.adapter.start = vi.fn(async () => {
    await startWatcher();
    watcher.emit("ready");
  });
  const applyRuntime: Parameters<typeof startGatewayConfigReloader>[0]["onHotReload"] = async (
    plan,
    config,
    ownership,
  ) => {
    await ownership.checkpoint();
    ownership.publishRuntimeEnv();
    ownership.markRuntimeCommitted(config, plan);
    await refreshPreparedModelRuntimeSnapshots(config);
    return "applied";
  };
  let promotionObserved = false;
  const reloader = startGatewayConfigReloader({
    ...(await ownedConfigReloadOptions(initial, state.configPath)),
    readSnapshot: () => readConfigFileSnapshot(),
    prepareConfigCandidate: async ({ runtimeConfig, sourceConfig }) => {
      if (
        resolveAgentModelPrimaryValue(sourceConfig.agents?.defaults?.model) ===
        "openai/fixture-verified"
      ) {
        expect(loadAuthProfileStoreWithoutExternalProfiles(agentDir).profiles[profileId]).toEqual(
          promotedCredential,
        );
        promotionObserved = true;
        throw new Error("fixture candidate runtime preparation failed");
      }
      return { runtimeConfig, compareConfig: sourceConfig };
    },
    onHotReload: applyRuntime,
    onNoopConfigCommit: applyRuntime,
    onRestart: () => {
      throw new Error("fixture route must hot reload");
    },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  const captureGate = createEnteredGate();
  const completion = createDeferred<() => Promise<boolean>>();
  type Application = NonNullable<ReturnType<typeof getRuntimeConfigWriteApplication>>;
  const applied = createDeferred<Application>();
  let recoveryApplication: Application | undefined;
  const prepareRows = runtimeAuthProfileRowsCache.prepare.bind(runtimeAuthProfileRowsCache);
  vi.spyOn(runtimeAuthProfileRowsCache, "prepare").mockImplementation((...args) => {
    const reader = prepareRows(...args);
    if (!recoveryApplication?.claimed) {
      return reader;
    }
    return {
      ...reader,
      async read() {
        const rows = await reader.read();
        await captureGate.hold();
        return rows;
      },
    };
  });
  const updateAuth = authProfileStoreUpdate.runAuthProfileStoreUpdate;
  vi.spyOn(authProfileStoreUpdate, "runAuthProfileStoreUpdate").mockImplementation(
    async (...args) => {
      const result = await updateAuth(...args);
      if (recoveryApplication?.claimed) {
        captureGate.release();
      }
      return result;
    },
  );
  try {
    await reloader.ready;
    const configTarget: SetupInferenceConfigTarget = {
      read: async () => ({
        config: (await readConfigFileSnapshot()).sourceConfig,
        write: configTarget.write,
      }),
      write: async (_candidate, { writeOptions, captureUndo }) => {
        const application = getRuntimeConfigWriteApplication(writeOptions);
        if (!application) {
          throw new Error("missing activation application");
        }
        applied.resolve(application);
        const result = await transformConfigFileWithRetry({
          base: "source",
          writeOptions,
          transform: (_current, context) => {
            const undo = captureSetupInferenceFileUndo(context.snapshot, candidate);
            captureUndo(async (options) => {
              recoveryApplication = getRuntimeConfigWriteApplication(options);
              const restored = await undo(options);
              await captureGate.entered;
              return restored;
            });
            return { nextConfig: candidate };
          },
        });
        return result.nextConfig;
      },
    };
    await commitSetupInferenceActivation({
      preserveWorkingConnection: true,
      assertCurrent: () => {},
      activate: () =>
        activateSavedSetupCredential({
          agentDir,
          profileId,
          credential: pendingCredential,
        }),
      deferCompletion: completion.resolve,
      configTarget,
      config: candidate,
    });
    await expect((await applied.promise).result).resolves.toBe("failed");
    expect(promotionObserved).toBe(true);
    await expect((await completion.promise)()).rejects.toThrow(
      "did not complete activation (failed)",
    );
    const restored = (await readConfigFileSnapshot()).sourceConfig;
    for (const section of ["agents", "models", "gateway", "plugins"] as const) {
      expect(restored[section]).toEqual(previous[section]);
    }
    const store = loadAuthProfileStoreWithoutExternalProfiles(agentDir);
    expect(store.profiles[profileId]).toEqual(pendingCredential);
    await expect(
      resolveApiKeyForProfile({ cfg: restored, store, profileId, agentDir }),
    ).resolves.toBeNull();
    const normal = await prepareModelRuntimeSnapshot({
      ...harness.agentInput("default", restored),
      workspaceDir: state.workspaceDir,
    });
    expect(resolveAgentModelPrimaryValue(normal.config.agents?.defaults?.model)).toBe(
      "openai/fixture-working",
    );
  } finally {
    captureGate.release();
    try {
      await reloader.stop();
    } finally {
      vi.restoreAllMocks();
    }
  }
});

const fixtureEntry = (port: number) => ({
  baseUrl: `http://127.0.0.1:${port}/v1`,
  api: "openai-completions" as const,
  apiKey: "fixture-key",
  models: [completionModelDefinition({ id: "fixture", name: "fixture" })],
});

it.each([
  {
    name: "repeated setup over a provider saved as LLMMAN",
    before: { providers: { LLMMAN: fixtureEntry(17434) }, model: "LLMMAN/fixture" },
    after: { providers: { llmman: fixtureEntry(17434) }, model: "llmman/fixture" },
  },
  {
    name: "repeated setup over a provider saved as OMLX",
    before: { providers: { OMLX: fixtureEntry(17434) }, model: "OMLX/fixture" },
    after: { providers: { omlx: fixtureEntry(17434) }, model: "omlx/fixture" },
  },
  {
    name: "llmman setup without a provider entry over another default",
    before: { providers: { other: fixtureEntry(17435) }, model: "other/fixture" },
    after: { providers: { other: fixtureEntry(17435) }, model: "llmman/fixture" },
  },
])("the real reloader applies $name", async ({ before, after }) => {
  const { state, mocks } = harness;
  const plugins = ["llmman", "omlx"].map((id) => {
    const loaded = loadPluginManifest(
      fileURLToPath(new URL(`../../extensions/${id}/`, import.meta.url)),
    );
    if (!loaded.ok) {
      throw new Error(loaded.error);
    }
    return loaded.manifest;
  });
  const { manifestRegistry, index } = mocks.pluginMetadataSnapshot;
  Object.assign(mocks.pluginMetadataSnapshot, createPluginMetadataSnapshotFixture({ plugins }));
  const toConfig = ({
    providers,
    model,
  }: {
    providers: object;
    model: string;
  }): OpenClawConfig => ({
    gateway: { mode: "local" },
    plugins: { slots: { memory: "none" } },
    models: { providers: { ...providers } },
    agents: { entries: { default: {} }, defaults: { workspace: state.workspaceDir, model } },
  });
  const candidate = toConfig(after);
  await state.writeConfig(toConfig(before));
  const watcher = installWatcherMock();
  const applyRuntime: Parameters<typeof startGatewayConfigReloader>[0]["onHotReload"] = async (
    plan,
    config,
    ownership,
  ) => {
    await ownership.checkpoint();
    ownership.markRuntimeCommitted(config, plan);
    return "applied";
  };
  const reloader = startGatewayConfigReloader({
    ...(await ownedConfigReloadOptions(await readConfigFileSnapshot(), state.configPath)),
    readSnapshot: () => readConfigFileSnapshot(),
    prepareConfigCandidate: async ({ runtimeConfig, sourceConfig }) => ({
      runtimeConfig,
      compareConfig: sourceConfig,
    }),
    onHotReload: applyRuntime,
    onNoopConfigCommit: applyRuntime,
    onRestart: () => {
      throw new Error("fixture route must hot reload");
    },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  const completion = createDeferred<() => Promise<boolean>>();
  try {
    watcher.emit("ready");
    await reloader.ready;
    await commitSetupInferenceActivation({
      preserveWorkingConnection: true,
      assertCurrent: () => {},
      activate: async () => undefined,
      deferCompletion: completion.resolve,
      configTarget: {
        read: async () => ({
          config: (await readConfigFileSnapshot()).sourceConfig,
          write: async () => {
            throw new Error("fixture candidate must not change before the commit");
          },
        }),
        write: async (_candidate, { writeOptions }) => {
          const result = await transformConfigFileWithRetry({
            base: "source",
            writeOptions,
            transform: () => ({ nextConfig: candidate }),
          });
          return result.nextConfig;
        },
      },
      config: candidate,
    });
    await expect((await completion.promise)()).resolves.toBe(false);
    const saved = (await readConfigFileSnapshot()).sourceConfig;
    expect(saved.models?.providers).toEqual(candidate.models?.providers);
    expect(resolveAgentModelPrimaryValue(saved.agents?.defaults?.model)).toBe(after.model);
  } finally {
    await reloader.stop();
    Object.assign(mocks.pluginMetadataSnapshot, { manifestRegistry, index });
    vi.restoreAllMocks();
  }
});
