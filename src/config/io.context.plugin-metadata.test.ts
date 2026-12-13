import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  recordPluginCandidateInstallOwner,
  resolvePluginCandidateInstallOwner,
} from "../plugins/candidate-install-owner.js";
import { setGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import { clearCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-state.js";
import { resolveInstalledPluginIndexPolicyHash } from "../plugins/installed-plugin-index-policy.js";
import { resolveInstalledPluginIndexStorePath } from "../plugins/installed-plugin-index-store-path.js";
import { writePersistedInstalledPluginIndex } from "../plugins/installed-plugin-index-store-write.js";
import type { PluginManifestRecord } from "../plugins/manifest-registry.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { restorePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import {
  createPluginManifestRecordFixture,
  createPluginMetadataSnapshotFixture,
} from "../plugins/plugin-metadata.test-support.js";
import { resolvePluginAutoEnableManifestRegistry } from "./plugin-auto-enable.shared.js";
import type { OpenClawConfig } from "./types.openclaw.js";

const mocks = vi.hoisted(() => ({
  resolvePluginMetadataSnapshotInput: vi.fn(),
}));

vi.mock("../plugins/plugin-metadata-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/plugin-metadata-snapshot.js")>()),
  resolvePluginMetadataSnapshot: mocks.resolvePluginMetadataSnapshotInput,
  resolvePluginMetadataSnapshotInput: mocks.resolvePluginMetadataSnapshotInput,
}));

const { resolveReadOnlyChannelPluginsForConfig } = await import("../channels/plugins/read-only.js");
const { createConfigIoContext } = await import("./io.context.js");
const { createCanonicalAgentConfigFixture } = await import("../test-utils/config-roster.js");
const { validateConfigObjectWithPlugins, validateConfigObjectWithPluginsAsync } =
  await import("./validation.js");

const agents = {
  ownership: "explicit" as const,
  entries: {
    ops: { workspace: "/srv/ops" },
    research: { workspace: "/srv/research" },
  },
};

function manifestRecord(id: string, source: string, channels: string[] = []): PluginManifestRecord {
  return createPluginManifestRecordFixture({
    id,
    source,
    rootDir: source,
    origin: "workspace",
    channels,
    configSchema: { type: "object", additionalProperties: false },
  });
}

function workspaceSnapshot(
  workspaceDir: string,
  plugins: PluginManifestRecord[],
  disabledIds: readonly string[] = [],
  policyHash = "test",
) {
  const snapshot = createPluginMetadataSnapshotFixture({ plugins });
  const index = {
    ...snapshot.index,
    workspaceDir,
    policyHash,
    plugins: snapshot.index.plugins.map((plugin) => ({
      ...plugin,
      enabled: !disabledIds.includes(plugin.pluginId),
    })),
  };
  return restorePluginMetadataSnapshot({
    ...snapshot,
    workspaceDir,
    policyHash,
    index,
    registryIndex: index,
    discovery: {
      candidates: plugins.map((plugin) =>
        recordPluginCandidateInstallOwner(
          {
            idHint: plugin.id,
            source: plugin.source,
            rootDir: plugin.rootDir,
            origin: plugin.origin,
            workspaceDir,
          },
          plugin.id,
        ),
      ),
      diagnostics: [],
    },
  });
}

function metadataLoader() {
  const context = createConfigIoContext({ env: {}, observe: false });
  return context.createValidationPluginMetadataSnapshotLoader({ env: {} });
}

function mockWorkspaces(entries: Record<string, ReturnType<typeof workspaceSnapshot>>) {
  const snapshots = new Map(Object.entries(entries));
  mocks.resolvePluginMetadataSnapshotInput.mockImplementation(
    ({ workspaceDir }: { workspaceDir: string }) => snapshots.get(workspaceDir),
  );
  return snapshots;
}

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

beforeEach(() => {
  clearCurrentPluginMetadataSnapshot();
  clearPluginMetadataLifecycleCaches();
  mocks.resolvePluginMetadataSnapshotInput.mockReset();
});

it.each(["sync", "async"] as const)(
  "reuses Gateway metadata through %s config validation",
  async (mode) => {
    const config: OpenClawConfig = {
      agents: { entries: { ops: { workspace: "/srv/ops" } } },
      logging: { level: "info" },
      plugins: { allow: ["prepared"] },
    };
    const prepared = manifestRecord("prepared", "/srv/ops/prepared");
    const snapshot = workspaceSnapshot(
      "/srv/ops",
      [prepared],
      [],
      resolveInstalledPluginIndexPolicyHash(config, {}),
    );
    setGatewayPluginMetadataSnapshot(snapshot, { config, env: {} });
    mocks.resolvePluginMetadataSnapshotInput.mockReturnValue(snapshot);
    const nextConfig = { ...config, logging: { level: "debug" } };
    const loader = metadataLoader();

    const result = await withPluginCache(createPluginCache(), () =>
      mode === "sync"
        ? validateConfigObjectWithPlugins(nextConfig, {
            env: {},
            loadPluginMetadataSnapshot: loader.load,
          })
        : validateConfigObjectWithPluginsAsync(nextConfig, {
            env: {},
            loadPluginMetadataSnapshotAsync: loader.loadAsync,
          }),
    );

    expect(result).toMatchObject({ ok: true });
    expect(loader.getSnapshot()).toBe(snapshot);
    expect(mocks.resolvePluginMetadataSnapshotInput).not.toHaveBeenCalled();
  },
);

it("discovers the new workspace when reload changes legacy default ownership", async () => {
  const legacyConfig = (defaultAgent: "ops" | "research") => ({
    plugins: { allow: ["new-workspace-plugin"] },
    agents: {
      defaults: { workspace: "/srv/base" },
      entries: {
        ops: { default: defaultAgent === "ops" },
        research: { default: defaultAgent === "research" },
      },
    },
  });
  const config = createCanonicalAgentConfigFixture(legacyConfig("ops")).config;
  const policyHash = resolveInstalledPluginIndexPolicyHash(config, {});
  const initial = workspaceSnapshot("/srv/base", [], [], policyHash);
  setGatewayPluginMetadataSnapshot(initial, { config, env: {} });
  const added = manifestRecord("new-workspace-plugin", "/srv/base/ops/plugin");
  mockWorkspaces({
    "/srv/base": workspaceSnapshot("/srv/base", [], [], policyHash),
    "/srv/base/ops": workspaceSnapshot("/srv/base/ops", [added], [], policyHash),
  });
  const nextConfig = createCanonicalAgentConfigFixture(legacyConfig("research")).config;
  const loader = metadataLoader();

  const result = await withPluginCache(createPluginCache(), () =>
    validateConfigObjectWithPluginsAsync(nextConfig, {
      env: {},
      loadPluginMetadataSnapshotAsync: loader.loadAsync,
    }),
  );

  expect(result).toMatchObject({ ok: true });
  expect(loader.getSnapshot()?.plugins.map((plugin) => plugin.id)).toEqual([added.id]);
});

it("merges workspace discovery in order, retaining diagnostics but rejecting conflicting IDs", () => {
  const primary = manifestRecord("primary", "/srv/ops/primary");
  const secondary = manifestRecord("chat", "/srv/research/chat", ["research-chat"]);
  const shared = manifestRecord("shared", "/plugins/shared");
  const secondaryDiagnostic = {
    level: "warn" as const,
    code: "persisted-registry-stale-source" as const,
    message: "Retained secondary registry metadata",
  };
  const snapshots = mockWorkspaces({
    "/srv/ops": workspaceSnapshot(
      "/srv/ops",
      [primary, shared, manifestRecord("conflict", "/srv/ops/conflict")],
      ["primary"],
    ),
    "/srv/research": {
      ...workspaceSnapshot("/srv/research", [
        secondary,
        shared,
        manifestRecord("conflict", "/srv/research/conflict"),
      ]),
      registryDiagnostics: [secondaryDiagnostic],
    },
  });
  const cfg = {
    agents,
    channels: { "research-chat": { enabled: true } },
    plugins: {
      allow: ["chat"],
      entries: { chat: { enabled: true } },
    },
  };
  const loader = metadataLoader();
  loader.load(cfg);
  const snapshot = loader.getSnapshot();

  const ids = ["primary", "shared", "chat"];
  expect(snapshot?.index.plugins.map((plugin) => plugin.pluginId)).toEqual(ids);
  expect(snapshot?.registryIndex).toEqual(snapshots.get("/srv/ops")?.registryIndex);
  expect(snapshot?.registryDiagnostics).toEqual([secondaryDiagnostic]);
  expect(snapshot?.plugins.map((plugin) => plugin.id)).toEqual(ids);
  expect(snapshot?.index.plugins.find((plugin) => plugin.pluginId === "primary")?.enabled).toBe(
    false,
  );
  expect(snapshot?.discovery?.candidates.map((candidate) => candidate.workspaceDir)).toEqual([
    "/srv/ops",
    "/srv/research",
    "/srv/research",
  ]);
  expect(snapshot?.discovery?.candidates.map(resolvePluginCandidateInstallOwner)).toEqual(ids);
  expect(
    resolveReadOnlyChannelPluginsForConfig(cfg, {
      env: {},
      metadataSnapshot: snapshot,
    }).plugins.map((plugin) => plugin.id),
  ).toContain("research-chat");
  expect(snapshot?.diagnostics).toContainEqual(
    expect.objectContaining({
      level: "error",
      pluginId: "conflict",
      message: expect.stringContaining("present in multiple agent workspaces"),
    }),
  );
});

function bundledRecord(id: string, source: string): PluginManifestRecord {
  return createPluginManifestRecordFixture({
    id,
    source,
    rootDir: source,
    origin: "bundled",
    configSchema: { type: "object", additionalProperties: false },
  });
}

it("reuses Gateway metadata across agent add/remove reloads without rescanning when workspaces have no plugins, and invalidates on differing inputs", async () => {
  const root = tempDirs.make("gateway-metadata-reuse-");
  const wsAlpha = path.join(root, "ws-alpha");
  const wsBeta = path.join(root, "ws-beta");
  const wsGamma = path.join(root, "ws-gamma");
  const wsWithExtensions = path.join(root, "ws-with-extensions");
  for (const dir of [wsAlpha, wsBeta, wsGamma, wsWithExtensions]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.mkdirSync(path.join(wsWithExtensions, ".openclaw", "extensions"), { recursive: true });

  const env: NodeJS.ProcessEnv = { OPENCLAW_STATE_DIR: path.join(root, "state") };
  const bootConfig: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      entries: {
        alpha: { workspace: wsAlpha },
        beta: { workspace: wsBeta },
      },
    },
    models: {
      providers: {
        demo: {
          baseUrl: "https://example.invalid/v1",
          models: [],
        },
      },
    },
    plugins: { allow: ["bundled-demo"] },
  };
  const policyHash = resolveInstalledPluginIndexPolicyHash(bootConfig, env);
  const bundled = bundledRecord("bundled-demo", path.join(root, "bundled/demo"));
  const gatewaySnapshot = workspaceSnapshot(wsAlpha, [bundled], [], policyHash);
  setGatewayPluginMetadataSnapshot(gatewaySnapshot, { config: bootConfig, env });

  const detachConfig: OpenClawConfig = {
    ...bootConfig,
    agents: { ownership: "explicit", entries: { alpha: { workspace: wsAlpha } } },
  };
  const restoreConfig: OpenClawConfig = {
    ...bootConfig,
    agents: {
      ownership: "explicit",
      entries: {
        alpha: { workspace: wsAlpha },
        beta: { workspace: wsBeta },
        gamma: { workspace: wsGamma },
      },
    },
  };

  // Simulate back-to-back cold operation caches (in-process write reload + watcher echo)
  // plus adding a new agent workspace that has no .openclaw/extensions directory.
  for (const candidateConfig of [detachConfig, detachConfig, restoreConfig]) {
    const context = createConfigIoContext({ env, observe: false });
    const loader = context.createValidationPluginMetadataSnapshotLoader({ env });
    const result = await withPluginCache(createPluginCache(), () =>
      validateConfigObjectWithPluginsAsync(candidateConfig, {
        env,
        loadPluginMetadataSnapshotAsync: loader.loadAsync,
      }),
    );
    expect(result).toMatchObject({ ok: true });
    expect(loader.getSnapshot()).toBe(gatewaySnapshot);
  }
  // Auto-enable manifest lookup inside a cold operation cache also reuses the Gateway snapshot.
  const autoEnableRegistry = withPluginCache(createPluginCache(), () =>
    resolvePluginAutoEnableManifestRegistry({ config: detachConfig, env }),
  );
  expect(autoEnableRegistry).toBe(gatewaySnapshot.manifestRegistry);
  expect(mocks.resolvePluginMetadataSnapshotInput).not.toHaveBeenCalled();

  // Differing caller 1: adding a workspace that DOES have .openclaw/extensions must rescan.
  const extPlugin = manifestRecord(
    "ws-ext",
    path.join(wsWithExtensions, ".openclaw/extensions/ws-ext"),
  );
  mockWorkspaces({
    [wsAlpha]: workspaceSnapshot(wsAlpha, [bundled], [], policyHash),
    [wsWithExtensions]: workspaceSnapshot(wsWithExtensions, [bundled, extPlugin], [], policyHash),
  });
  const withExtConfig: OpenClawConfig = {
    ...bootConfig,
    agents: {
      ownership: "explicit",
      entries: {
        alpha: { workspace: wsAlpha },
        delta: { workspace: wsWithExtensions },
      },
    },
  };
  const extLoader = createConfigIoContext({
    env,
    observe: false,
  }).createValidationPluginMetadataSnapshotLoader({
    env,
  });
  await withPluginCache(createPluginCache(), () =>
    validateConfigObjectWithPluginsAsync(withExtConfig, {
      env,
      loadPluginMetadataSnapshotAsync: extLoader.loadAsync,
    }),
  );
  expect(mocks.resolvePluginMetadataSnapshotInput).toHaveBeenCalledTimes(2);
  expect(extLoader.getSnapshot()?.plugins.map((plugin) => plugin.id)).toEqual([
    "bundled-demo",
    "ws-ext",
  ]);
  mocks.resolvePluginMetadataSnapshotInput.mockClear();

  // Differing caller 2: relative plugins.load.paths invalidates workspace-change reuse.
  const relativeLoadConfig: OpenClawConfig = {
    ...detachConfig,
    plugins: { allow: ["bundled-demo"], load: { paths: ["./local-ext"] } },
  };
  const relativeLoader = createConfigIoContext({
    env,
    observe: false,
  }).createValidationPluginMetadataSnapshotLoader({ env });
  await withPluginCache(createPluginCache(), () =>
    validateConfigObjectWithPluginsAsync(relativeLoadConfig, {
      env,
      loadPluginMetadataSnapshotAsync: relativeLoader.loadAsync,
    }),
  );
  expect(mocks.resolvePluginMetadataSnapshotInput).toHaveBeenCalledTimes(1);
  mocks.resolvePluginMetadataSnapshotInput.mockClear();

  // Differing caller 3: an unchanged valid persisted installed index still reuses the snapshot,
  // while a changed install record invalidates reuse.
  const storePath = path.resolve(resolveInstalledPluginIndexStorePath({ env }));
  const matchingPersistedCache = createPluginCache();
  matchingPersistedCache.persistedInstalledIndex.set(storePath, {
    value: {
      state: {
        status: "present",
        value: { index: { installRecords: {} } },
      },
    },
  });
  const matchingLoader = createConfigIoContext({
    env,
    observe: false,
  }).createValidationPluginMetadataSnapshotLoader({ env });
  await withPluginCache(matchingPersistedCache, () =>
    validateConfigObjectWithPluginsAsync(detachConfig, {
      env,
      loadPluginMetadataSnapshotAsync: matchingLoader.loadAsync,
    }),
  );
  expect(matchingLoader.getSnapshot()).toBe(gatewaySnapshot);
  expect(mocks.resolvePluginMetadataSnapshotInput).not.toHaveBeenCalled();

  const installedLoader = createConfigIoContext({
    env,
    observe: false,
  }).createValidationPluginMetadataSnapshotLoader({ env });
  const cacheWithNewInstall = createPluginCache();
  cacheWithNewInstall.persistedInstalledIndex.set(storePath, {
    value: {
      state: {
        status: "present",
        value: {
          index: {
            installRecords: {
              "newly-installed": {
                source: "npm",
                spec: "@openclaw/newly-installed",
                installPath: path.join(root, "extensions/newly-installed"),
              },
            },
          },
        },
      },
    },
  });
  await withPluginCache(cacheWithNewInstall, () =>
    validateConfigObjectWithPluginsAsync(detachConfig, {
      env,
      loadPluginMetadataSnapshotAsync: installedLoader.loadAsync,
    }),
  );
  expect(mocks.resolvePluginMetadataSnapshotInput).toHaveBeenCalledTimes(1);
  mocks.resolvePluginMetadataSnapshotInput.mockClear();

  // Differing caller 4: a published snapshot that already includes a workspace plugin must rescan when workspaces change.
  const wsPlugin = manifestRecord("ws-owned", path.join(wsAlpha, ".openclaw/extensions/ws-owned"));
  const wsGatewaySnapshot = workspaceSnapshot(wsAlpha, [bundled, wsPlugin], [], policyHash);
  setGatewayPluginMetadataSnapshot(wsGatewaySnapshot, { config: bootConfig, env });
  const wsLoader = createConfigIoContext({
    env,
    observe: false,
  }).createValidationPluginMetadataSnapshotLoader({
    env,
  });
  await withPluginCache(createPluginCache(), () =>
    validateConfigObjectWithPluginsAsync(detachConfig, {
      env,
      loadPluginMetadataSnapshotAsync: wsLoader.loadAsync,
    }),
  );
  expect(mocks.resolvePluginMetadataSnapshotInput).toHaveBeenCalledTimes(1);
});

it("treats ~foo load paths as relative and invalidates Gateway metadata reuse on workspace changes", async () => {
  const root = tempDirs.make("gateway-metadata-tilde-");
  const wsAlpha = path.join(root, "ws-alpha");
  const wsBeta = path.join(root, "ws-beta");
  fs.mkdirSync(wsAlpha, { recursive: true });
  fs.mkdirSync(wsBeta, { recursive: true });

  const env: NodeJS.ProcessEnv = { OPENCLAW_STATE_DIR: path.join(root, "state") };
  const bootConfig: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      entries: {
        alpha: { workspace: wsAlpha },
        beta: { workspace: wsBeta },
      },
    },
    plugins: { allow: ["bundled-demo"], load: { paths: ["~foo"] } },
  };
  const policyHash = resolveInstalledPluginIndexPolicyHash(bootConfig, env);
  const bundled = bundledRecord("bundled-demo", path.join(root, "bundled/demo"));
  const snapshot = workspaceSnapshot(wsAlpha, [bundled], [], policyHash);
  setGatewayPluginMetadataSnapshot(snapshot, { config: bootConfig, env });
  mockWorkspaces({ [wsAlpha]: snapshot });

  const detachConfig: OpenClawConfig = {
    ...bootConfig,
    agents: { ownership: "explicit", entries: { alpha: { workspace: wsAlpha } } },
  };
  const loader = createConfigIoContext({
    env,
    observe: false,
  }).createValidationPluginMetadataSnapshotLoader({ env });
  await withPluginCache(createPluginCache(), () =>
    validateConfigObjectWithPluginsAsync(detachConfig, {
      env,
      loadPluginMetadataSnapshotAsync: loader.loadAsync,
    }),
  );
  expect(mocks.resolvePluginMetadataSnapshotInput).toHaveBeenCalledTimes(1);
});

it("reads the durable install ledger in a cold operation cache and invalidates when missing vs non-empty or changed", async () => {
  const root = tempDirs.make("gateway-metadata-ledger-");
  const stateDir = path.join(root, "state");
  const wsAlpha = path.join(root, "ws-alpha");
  const wsBeta = path.join(root, "ws-beta");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(wsAlpha, { recursive: true });
  fs.mkdirSync(wsBeta, { recursive: true });

  const env: NodeJS.ProcessEnv = { OPENCLAW_STATE_DIR: stateDir };
  const bootConfig: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      entries: {
        alpha: { workspace: wsAlpha },
        beta: { workspace: wsBeta },
      },
    },
    plugins: { allow: ["bundled-demo"] },
  };
  const detachConfig: OpenClawConfig = {
    ...bootConfig,
    agents: { ownership: "explicit", entries: { alpha: { workspace: wsAlpha } } },
  };
  const policyHash = resolveInstalledPluginIndexPolicyHash(bootConfig, env);
  const bundled = bundledRecord("bundled-demo", path.join(root, "bundled/demo"));

  // Case 1: published snapshot has non-empty installRecords, but durable ledger is missing -> must invalidate.
  const baseSnapshot = workspaceSnapshot(wsAlpha, [bundled], [], policyHash);
  const snapshotWithInstall = restorePluginMetadataSnapshot({
    ...baseSnapshot,
    index: {
      ...baseSnapshot.index,
      installRecords: {
        "installed-demo": {
          source: "npm",
          spec: "@openclaw/installed-demo",
          installPath: path.join(root, "extensions/installed-demo"),
        },
      },
    },
  });
  setGatewayPluginMetadataSnapshot(snapshotWithInstall, { config: bootConfig, env });
  mockWorkspaces({ [wsAlpha]: baseSnapshot });
  for (const mode of ["sync", "async"] as const) {
    mocks.resolvePluginMetadataSnapshotInput.mockClear();
    const loader = createConfigIoContext({
      env,
      observe: false,
    }).createValidationPluginMetadataSnapshotLoader({ env });
    await withPluginCache(createPluginCache(), () =>
      mode === "sync"
        ? validateConfigObjectWithPlugins(detachConfig, {
            env,
            loadPluginMetadataSnapshot: loader.load,
          })
        : validateConfigObjectWithPluginsAsync(detachConfig, {
            env,
            loadPluginMetadataSnapshotAsync: loader.loadAsync,
          }),
    );
    expect(mocks.resolvePluginMetadataSnapshotInput).toHaveBeenCalledTimes(1);
  }

  // Case 2: published snapshot has empty installRecords, then durable SQLite ledger is updated out-of-band.
  // A cold operation cache must read the durable ledger instead of failing open.
  setGatewayPluginMetadataSnapshot(baseSnapshot, { config: bootConfig, env });
  await writePersistedInstalledPluginIndex(
    {
      ...baseSnapshot.index,
      installRecords: {
        "installed-later": {
          source: "npm",
          spec: "@openclaw/installed-later",
          installPath: path.join(root, "extensions/installed-later"),
        },
      },
    },
    { env, stateDir },
  );
  for (const mode of ["sync", "async"] as const) {
    mocks.resolvePluginMetadataSnapshotInput.mockClear();
    const loader = createConfigIoContext({
      env,
      observe: false,
    }).createValidationPluginMetadataSnapshotLoader({ env });
    await withPluginCache(createPluginCache(), () =>
      mode === "sync"
        ? validateConfigObjectWithPlugins(detachConfig, {
            env,
            loadPluginMetadataSnapshot: loader.load,
          })
        : validateConfigObjectWithPluginsAsync(detachConfig, {
            env,
            loadPluginMetadataSnapshotAsync: loader.loadAsync,
          }),
    );
    expect(mocks.resolvePluginMetadataSnapshotInput).toHaveBeenCalledTimes(1);
  }
});

it("invalidates workspace changes when published metadata contains source-less cross-workspace conflict diagnostics", async () => {
  const root = tempDirs.make("gateway-metadata-conflict-");
  const wsAlpha = path.join(root, "ws-alpha");
  const wsBeta = path.join(root, "ws-beta");
  fs.mkdirSync(wsAlpha, { recursive: true });
  fs.mkdirSync(wsBeta, { recursive: true });

  const env: NodeJS.ProcessEnv = { OPENCLAW_STATE_DIR: path.join(root, "state") };
  const bootConfig: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      entries: {
        alpha: { workspace: wsAlpha },
        beta: { workspace: wsBeta },
      },
    },
    plugins: { allow: ["bundled-demo"] },
  };
  const policyHash = resolveInstalledPluginIndexPolicyHash(bootConfig, env);
  const bundled = bundledRecord("bundled-demo", path.join(root, "bundled/demo"));
  const alphaConflict = manifestRecord("dup-plugin", path.join(wsAlpha, "dup-plugin"));
  const betaConflict = manifestRecord("dup-plugin", path.join(wsBeta, "dup-plugin"));

  mockWorkspaces({
    [wsAlpha]: workspaceSnapshot(wsAlpha, [bundled, alphaConflict], [], policyHash),
    [wsBeta]: workspaceSnapshot(wsBeta, [bundled, betaConflict], [], policyHash),
  });

  // Publish merged config-wide metadata where mergeRegistries strips both conflicting workspace plugins
  // and emits a source-less error diagnostic.
  const bootLoader = createConfigIoContext({
    env,
    observe: false,
  }).createValidationPluginMetadataSnapshotLoader({ env });
  bootLoader.load(bootConfig);
  const mergedWithConflict = bootLoader.getSnapshot()!;
  expect(mergedWithConflict.plugins.map((plugin) => plugin.id)).toEqual(["bundled-demo"]);
  expect(mergedWithConflict.diagnostics).toContainEqual(
    expect.objectContaining({
      level: "error",
      pluginId: "dup-plugin",
      message: expect.stringContaining("present in multiple agent workspaces"),
    }),
  );
  setGatewayPluginMetadataSnapshot(mergedWithConflict, { config: bootConfig, env });
  mocks.resolvePluginMetadataSnapshotInput.mockClear();

  // Removing beta resolves the conflict: validation must rescan and rediscover alpha's plugin.
  const detachConfig: OpenClawConfig = {
    ...bootConfig,
    agents: { ownership: "explicit", entries: { alpha: { workspace: wsAlpha } } },
  };
  const reloadLoader = createConfigIoContext({
    env,
    observe: false,
  }).createValidationPluginMetadataSnapshotLoader({ env });
  await withPluginCache(createPluginCache(), () =>
    validateConfigObjectWithPluginsAsync(detachConfig, {
      env,
      loadPluginMetadataSnapshotAsync: reloadLoader.loadAsync,
    }),
  );
  expect(mocks.resolvePluginMetadataSnapshotInput).toHaveBeenCalledTimes(1);
  expect(reloadLoader.getSnapshot()?.plugins.map((plugin) => plugin.id)).toEqual([
    "bundled-demo",
    "dup-plugin",
  ]);
});
