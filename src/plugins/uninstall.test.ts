import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import type { runCommandWithTimeout } from "../process/exec.js";
import { npmCommandArgs } from "../test-utils/npm-command.js";
import { createCommandResult } from "../test-utils/npm-spec-install-test-helpers.js";
import { toRepoRelativePath } from "../test-utils/repo-files.js";
import {
  resolvePluginNpmGenerationProjectDir,
  resolvePluginNpmGenerationProjectDirPrefix,
  resolvePluginNpmProjectDir,
  resolvePluginInstallDir,
} from "./install-paths.js";
import { RETAINED_MANAGED_NPM_KEEP_FILES_REASON } from "./managed-npm-retention-contract.js";
import { markRetainedManagedNpmInstall } from "./managed-npm-retention.js";
import {
  cleanupTrackedTempDirsAsync,
  makeTrackedTempDirAsync,
} from "./test-helpers/fs-fixtures.js";
import { removePluginFromConfig } from "./uninstall-config.js";
import { pruneManagedNpmPeerDependenciesAfterUninstall } from "./uninstall-managed-npm.js";
import { recordPluginPackageUninstallPlan } from "./uninstall-package-plan.js";
import {
  applyPluginUninstallDirectoryRemoval,
  planPluginUninstall,
  resolveUninstallChannelConfigKeys,
} from "./uninstall.js";

const runCommandWithTimeoutMock = vi.hoisted(() => vi.fn());

vi.mock("../process/exec.js", () => ({
  runCommandWithTimeout: runCommandWithTimeoutMock,
}));

type PluginConfig = NonNullable<OpenClawConfig["plugins"]>;
type PluginInstallRecord = NonNullable<PluginConfig["installs"]>[string];

type TestUninstallParams = Parameters<typeof planPluginUninstall>[0];

function planTestUninstall(params: TestUninstallParams) {
  return planPluginUninstall(
    recordPluginPackageUninstallPlan(
      { ...params },
      {
        runtimePluginIds: [params.pluginId],
      },
    ),
  );
}

async function uninstallPlugin(params: TestUninstallParams) {
  const plan = planTestUninstall(params);
  if (!plan.ok) {
    return plan;
  }
  const directory = await applyPluginUninstallDirectoryRemoval(plan.directoryRemoval);
  return {
    ok: true as const,
    config: plan.config,
    pluginId: plan.pluginId,
    actions: { ...plan.actions, directory: directory.directoryRemoved },
    warnings: directory.warnings,
  };
}

async function createInstalledNpmPluginFixture(baseDir: string) {
  const pluginId = "my-plugin";
  const extensionsDir = path.join(baseDir, "extensions");
  const pluginDir = resolvePluginInstallDir(pluginId, extensionsDir);
  await writePluginDir(pluginDir);
  const config = createSingleNpmInstallConfig(pluginDir);
  return { pluginDir, params: { config, pluginId, deleteFiles: true, extensionsDir } };
}

type UninstallResult = Awaited<ReturnType<typeof uninstallPlugin>>;

function expectSuccessfulUninstall(result: UninstallResult) {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected uninstall success, got: ${result.error}`);
  }
  return result;
}

function expectSuccessfulUninstallActions(
  result: UninstallResult,
  params: {
    directory: boolean;
    loadPath?: boolean;
    warnings?: string[];
  },
) {
  const successfulResult = expectSuccessfulUninstall(result);
  expect(successfulResult.actions.directory).toBe(params.directory);
  if (params.loadPath !== undefined) {
    expect(successfulResult.actions.loadPath).toBe(params.loadPath);
  }
  if (params.warnings) {
    expect(successfulResult.warnings).toEqual(params.warnings);
  }
  return successfulResult;
}

function createSinglePluginEntries(pluginId = "my-plugin") {
  return {
    [pluginId]: { enabled: true },
  };
}

function createNpmInstallRecord(pluginId = "my-plugin", installPath?: string): PluginInstallRecord {
  return {
    source: "npm",
    spec: `${pluginId}@1.0.0`,
    ...(installPath ? { installPath } : {}),
  };
}

function createGitInstallConfig(installPath: string) {
  const pluginId = "my-plugin";
  return createInstalledPluginConfig(pluginId, {
    source: "git",
    spec: `git:https://github.com/acme/${pluginId}.git`,
    gitUrl: `https://github.com/acme/${pluginId}.git`,
    gitCommit: "abc123",
    installPath,
  });
}

function createMarketplaceInstallRecord(installPath: string): PluginInstallRecord {
  return {
    source: "marketplace",
    installPath,
    marketplaceSource: "release-fixtures",
    marketplacePlugin: "my-plugin",
  };
}

function createPathInstallRecord(
  installPath = "/path/to/plugin",
  sourcePath = installPath,
): PluginInstallRecord {
  return {
    source: "path",
    sourcePath,
    installPath,
  };
}

function createPluginConfig(params: {
  entries?: Record<string, { enabled: boolean }>;
  installs?: Record<string, PluginInstallRecord>;
  allow?: string[];
  deny?: string[];
  enabled?: boolean;
  slots?: PluginConfig["slots"];
  loadPaths?: string[];
  channels?: OpenClawConfig["channels"];
}): OpenClawConfig {
  const plugins: PluginConfig = {};
  if (params.entries) {
    plugins.entries = params.entries;
  }
  if (params.installs) {
    plugins.installs = params.installs;
  }
  if (params.allow) {
    plugins.allow = params.allow;
  }
  if (params.deny) {
    plugins.deny = params.deny;
  }
  if (params.enabled !== undefined) {
    plugins.enabled = params.enabled;
  }
  if (params.slots) {
    plugins.slots = params.slots;
  }
  if (params.loadPaths) {
    plugins.load = { paths: params.loadPaths };
  }
  return {
    ...(Object.keys(plugins).length > 0 ? { plugins } : {}),
    ...(params.channels ? { channels: params.channels } : {}),
  };
}

function createInstalledPluginConfig(
  pluginId: string,
  record: PluginInstallRecord,
  loadPaths?: string[],
) {
  return createPluginConfig({
    entries: createSinglePluginEntries(pluginId),
    installs: { [pluginId]: record },
    loadPaths,
  });
}

function createSingleNpmInstallConfig(installPath?: string, pluginId = "my-plugin") {
  return createInstalledPluginConfig(pluginId, createNpmInstallRecord(pluginId, installPath));
}

function createKitchenSinkInstallConfig(
  installPath: string,
  entries?: Record<string, { enabled: boolean }>,
): OpenClawConfig {
  return createPluginConfig({
    entries,
    installs: {
      "openclaw-kitchen-sink-fixture": {
        source: "npm",
        spec: "@openclaw/kitchen-sink@1.0.0",
        installPath,
      },
    },
  });
}

function planKitchenSinkRemoval(
  pluginDir: string,
  extensionsDir: string,
  entries?: Record<string, { enabled: boolean }>,
) {
  const plan = planTestUninstall({
    config: createKitchenSinkInstallConfig(pluginDir, entries),
    pluginId: "openclaw-kitchen-sink-fixture",
    deleteFiles: true,
    extensionsDir,
  });
  expect(plan.ok).toBe(true);
  if (!plan.ok || !plan.directoryRemoval) {
    throw new Error(plan.ok ? "missing removal" : plan.error);
  }
  return plan.directoryRemoval;
}

async function writePluginDir(pluginDir: string, content = "// plugin") {
  await fs.mkdir(pluginDir, { recursive: true });
  await fs.writeFile(path.join(pluginDir, "index.js"), content);
}

async function writePackageJson(directory: string, manifest: Record<string, unknown>) {
  await fs.writeFile(
    path.join(directory, "package.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
}

async function expectPathAccessState(pathToCheck: string, expected: "exists" | "missing") {
  if (expected === "exists") {
    await fs.access(pathToCheck);
    return;
  }
  try {
    await fs.access(pathToCheck);
  } catch (error) {
    expect((error as { code?: unknown }).code).toBe("ENOENT");
    return;
  }
  throw new Error(`expected ${pathToCheck} to be missing`);
}

function expectNpmUninstallCommand(params: { packageName: string; npmRoot: string }) {
  const command = runCommandWithTimeoutMock.mock.calls[0];
  if (!command) {
    throw new Error("Expected npm uninstall command");
  }
  expect(npmCommandArgs(command[0])).toEqual([
    "uninstall",
    "--loglevel=error",
    "--legacy-peer-deps",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    params.packageName,
  ]);
  const options = command[1] as {
    cwd?: string;
    timeoutMs?: number;
    env?: Record<string, string>;
  };
  expect(options.cwd).toBe(params.npmRoot);
  expect(options.timeoutMs).toBe(300_000);
  expect(options.env?.NPM_CONFIG_IGNORE_SCRIPTS).toBe("true");
  expect(options.env?.npm_config_legacy_peer_deps).toBe("true");
  expect(options.env?.npm_config_package_lock).toBe("true");
}

describe("resolveUninstallChannelConfigKeys", () => {
  it("filters shared keys and duplicate channel ids", () => {
    expect(
      resolveUninstallChannelConfigKeys("bad-plugin", {
        channelIds: ["defaults", "discord", "discord", "modelByChannel", "slack"],
      }),
    ).toEqual(["discord", "slack"]);
  });
});

describe("planPluginUninstall package ownership", () => {
  it("removes every owned child policy while planning one owner install removal", () => {
    const result = planPluginUninstall(
      recordPluginPackageUninstallPlan(
        {
          config: {
            plugins: {
              allow: ["pack/one", "pack/two", "other"],
              deny: ["pack/two"],
              entries: {
                "pack/one": { enabled: true },
                "pack/two": { enabled: false },
                other: { enabled: true },
              },
              installs: {
                pack: { source: "path", installPath: "/managed/pack" },
              },
              slots: { memory: "pack/two" },
            },
          },
          pluginId: "pack",
          deleteFiles: false,
        },
        { runtimePluginIds: ["pack/one", "pack/two"] },
      ),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error(result.error);
    }
    expect(result.directoryRemoval).toBeNull();
    expect(result.config.plugins).toEqual({
      allow: ["other"],
      entries: {
        other: { enabled: true },
        "pack/one": { enabled: false },
        "pack/two": { enabled: false },
      },
    });
    expect(result.actions).toMatchObject({
      entry: true,
      install: true,
      allowlist: true,
      denylist: true,
      memorySlot: true,
    });
  });
});

describe("removePluginFromConfig", () => {
  it("removes plugin from installs", () => {
    const config = createPluginConfig({
      installs: {
        "my-plugin": createNpmInstallRecord(),
        "other-plugin": createNpmInstallRecord("other-plugin"),
      },
    });
    const { config: result, actions } = removePluginFromConfig(config, "my-plugin");

    expect(result.plugins?.installs).toEqual({
      "other-plugin": createNpmInstallRecord("other-plugin"),
    });
    expect(actions.install).toBe(true);
  });

  it.each([
    {
      name: "marketplace install path",
      installRecord: createMarketplaceInstallRecord("/managed/my-plugin"),
      loadPaths: ["/managed/my-plugin", "/managed/my-plugin/child", "/other/path"],
      expectedPaths: ["/managed/my-plugin/child", "/other/path"],
      expectedChanged: true,
    },
    {
      name: "npm install path",
      installRecord: createNpmInstallRecord("my-plugin", "/managed/my-plugin"),
      loadPaths: ["/managed/my-plugin", "/managed/my-plugin/child", "/other/path"],
      expectedPaths: ["/managed/my-plugin/child", "/other/path"],
      expectedChanged: true,
    },
    {
      name: "absent load paths",
      installRecord: createMarketplaceInstallRecord("/managed/my-plugin"),
      loadPaths: undefined,
      expectedPaths: undefined,
      expectedChanged: false,
    },
    {
      name: "mismatched and child paths",
      installRecord: createNpmInstallRecord("my-plugin", "/managed/my-plugin"),
      loadPaths: ["/managed/my-plugin-other", "/managed/my-plugin/child"],
      expectedPaths: ["/managed/my-plugin-other", "/managed/my-plugin/child"],
      expectedChanged: false,
    },
  ])(
    "cleans only the exact $name from load.paths",
    ({ installRecord, loadPaths, expectedPaths, expectedChanged }) => {
      const config = createPluginConfig({
        installs: { "my-plugin": installRecord },
        loadPaths,
      });

      const { config: result, actions } = removePluginFromConfig(config, "my-plugin");

      expect(result.plugins?.load?.paths).toEqual(expectedPaths);
      expect(actions.loadPath).toBe(expectedChanged);
    },
  );

  it("removes a canonical marketplace install path without removing siblings", async () => {
    const tempRoot = path.join(process.cwd(), ".tmp");
    await fs.mkdir(tempRoot, { recursive: true });
    const tempDir = await fs.mkdtemp(path.join(tempRoot, "openclaw-uninstall-marketplace-path-"));
    try {
      const installPath = path.join(tempDir, "managed", "my-plugin");
      const linkedPath = path.join(tempDir, "my-plugin-link");
      const siblingPath = path.join(tempDir, "managed", "my-plugin-other");
      await fs.mkdir(installPath, { recursive: true });
      await fs.symlink(installPath, linkedPath, "dir");
      const config = createPluginConfig({
        installs: {
          "my-plugin": createMarketplaceInstallRecord(installPath),
        },
        loadPaths: [linkedPath, siblingPath],
      });

      const { config: result, actions } = removePluginFromConfig(config, "my-plugin");

      expect(result.plugins?.load?.paths).toEqual([siblingPath]);
      expect(actions.loadPath).toBe(true);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("removes absolute load path for a workspace-relative install source path", async () => {
    const tempRoot = path.join(process.cwd(), ".tmp");
    await fs.mkdir(tempRoot, { recursive: true });
    const tempDir = await fs.mkdtemp(path.join(tempRoot, "openclaw-uninstall-portable-source-"));
    try {
      const pluginDir = path.join(tempDir, "plugins", "demo");
      await fs.mkdir(pluginDir, { recursive: true });
      const realPluginDir = await fs.realpath(pluginDir);
      const sourcePath = `./${toRepoRelativePath(process.cwd(), realPluginDir)}`;
      const config = createPluginConfig({
        installs: {
          "my-plugin": createPathInstallRecord(undefined, sourcePath),
        },
        loadPaths: [realPluginDir, "/other/path"],
      });

      const { config: result, actions } = removePluginFromConfig(config, "my-plugin");

      expect(result.plugins?.load?.paths).toEqual(["/other/path"]);
      expect(actions.loadPath).toBe(true);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("preserves other config values", () => {
    const config = createPluginConfig({
      enabled: true,
      deny: ["denied-plugin"],
      entries: createSinglePluginEntries(),
    });

    const { config: result } = removePluginFromConfig(config, "my-plugin");

    expect(result.plugins?.enabled).toBe(true);
    expect(result.plugins?.deny).toEqual(["denied-plugin"]);
  });

  it.each([
    {
      name: "removes channel config for installed extension plugin",
      pluginId: "timbot",
      installed: true,
      channels: { timbot: { sdkAppId: "123", secretKey: "abc" }, telegram: { enabled: true } },
      expectedChannels: { telegram: { enabled: true } },
      expectedChanged: true,
    },
    {
      name: "does not remove channel config for built-in channel without install record",
      pluginId: "telegram",
      installed: false,
      channels: { telegram: { enabled: true }, discord: { enabled: true } },
      expectedChannels: { telegram: { enabled: true }, discord: { enabled: true } },
      expectedChanged: false,
    },
    {
      name: "cleans up channels object when removing the only channel config",
      pluginId: "timbot",
      installed: true,
      channels: { timbot: { sdkAppId: "123" } },
      expectedChannels: undefined,
      expectedChanged: true,
    },
    {
      name: "does not set channelConfig action when no channel config exists",
      pluginId: "my-plugin",
      installed: true,
      channels: undefined,
      expectedChannels: undefined,
      expectedChanged: false,
    },
    {
      name: "does not remove channel config when plugin has no install record",
      pluginId: "discord",
      installed: false,
      channels: { discord: { enabled: true, token: "abc" } },
      expectedChannels: { discord: { enabled: true, token: "abc" } },
      expectedChanged: false,
    },
    {
      name: "removes channel config using explicit channelIds when pluginId differs",
      pluginId: "timbot-plugin",
      installed: true,
      channels: {
        timbot: { sdkAppId: "123" },
        "timbot-v2": { sdkAppId: "456" },
        telegram: { enabled: true },
      },
      options: { channelIds: ["timbot", "timbot-v2"] },
      expectedChannels: { telegram: { enabled: true } },
      expectedChanged: true,
    },
    {
      name: "preserves shared channel keys (defaults, modelByChannel)",
      pluginId: "timbot",
      installed: true,
      channels: {
        defaults: { groupPolicy: "opt-in" },
        modelByChannel: { timbot: "gpt-3.5" },
        timbot: { sdkAppId: "123" },
      } as unknown as OpenClawConfig["channels"],
      expectedChannels: {
        defaults: { groupPolicy: "opt-in" },
        modelByChannel: { timbot: "gpt-3.5" },
      },
      expectedChanged: true,
    },
    {
      name: "does not remove shared keys even when passed as channelIds",
      pluginId: "bad-plugin",
      installed: true,
      channels: { defaults: { groupPolicy: "opt-in" } } as unknown as OpenClawConfig["channels"],
      options: { channelIds: ["defaults"] },
      expectedChannels: { defaults: { groupPolicy: "opt-in" } },
      expectedChanged: false,
    },
    {
      name: "skips channel cleanup when channelIds is empty array (non-channel plugin)",
      pluginId: "telegram",
      installed: true,
      channels: { telegram: { enabled: true } },
      options: { channelIds: [] },
      expectedChannels: { telegram: { enabled: true } },
      expectedChanged: false,
    },
  ] as const)(
    "$name",
    ({ pluginId, installed, channels, expectedChannels, expectedChanged, options }) => {
      const config = createPluginConfig({
        entries: createSinglePluginEntries(pluginId),
        installs: installed ? { [pluginId]: createNpmInstallRecord(pluginId) } : undefined,
        channels,
      });
      const { config: result, actions } = removePluginFromConfig(
        config,
        pluginId,
        options ? { channelIds: [...options.channelIds] } : undefined,
      );
      expect(result.channels).toEqual(expectedChannels);
      expect(actions.channelConfig).toBe(expectedChanged);
    },
  );
});

describe("uninstallPlugin", () => {
  let tempDir: string;
  let stateDir: string;
  let stateExtensionsDir: string;
  const tempDirs: string[] = [];

  beforeEach(async () => {
    runCommandWithTimeoutMock.mockReset();
    runCommandWithTimeoutMock.mockResolvedValue(createCommandResult());
    tempDir = await makeTrackedTempDirAsync("uninstall-test", tempDirs);
    stateDir = path.join(tempDir, "state");
    stateExtensionsDir = path.join(stateDir, "extensions");
    const globalConfig = path.join(tempDir, "global-npmrc");
    await fs.writeFile(globalConfig, "", "utf8");
    vi.stubEnv("NPM_CONFIG_GLOBALCONFIG", globalConfig);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await cleanupTrackedTempDirsAsync(tempDirs);
  });

  async function expectSubstitutedProjectKept(pluginDir: string, sentinel: string) {
    const pluginId = "openclaw-kitchen-sink-fixture";
    const result = await uninstallPlugin({
      config: createKitchenSinkInstallConfig(pluginDir, createSinglePluginEntries(pluginId)),
      pluginId,
      deleteFiles: true,
      extensionsDir: stateExtensionsDir,
    });
    expectSuccessfulUninstallActions(result, { directory: false, warnings: [] });
    await expect(fs.readFile(sentinel, "utf8")).resolves.toBe("preserve me");
  }

  async function removeSharedPlugin(npmRoot: string, removedPluginDir: string) {
    const applied = await applyPluginUninstallDirectoryRemoval({
      target: removedPluginDir,
      cleanup: {
        kind: "npm",
        npmRoot,
        packageName: "removed-plugin",
        rootKind: "legacy-shared",
      },
    });

    expect(applied).toEqual({ directoryRemoved: true, warnings: [] });
    await expectPathAccessState(removedPluginDir, "missing");
  }

  it("returns error when plugin not found", async () => {
    const config = createPluginConfig({});

    const result = await uninstallPlugin({
      config,
      pluginId: "nonexistent",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("Plugin not found: nonexistent");
    }
  });

  it("does not treat inherited prototype names as installed plugins", async () => {
    const result = await uninstallPlugin({
      config: createPluginConfig({ entries: {}, installs: {} }),
      pluginId: "constructor",
      deleteFiles: false,
    });

    expect(result).toEqual({ ok: false, error: "Plugin not found: constructor" });
  });

  it("uninstalls own prototype-named plugin records", async () => {
    const result = await uninstallPlugin({
      config: createSingleNpmInstallConfig(undefined, "constructor"),
      pluginId: "constructor",
      deleteFiles: false,
    });

    const successfulResult = expectSuccessfulUninstall(result);
    expect(successfulResult.config.plugins?.entries).toEqual({
      constructor: { enabled: false },
    });
    expect(successfulResult.actions.entry).toBe(true);
    expect(successfulResult.actions.install).toBe(true);
  });

  it.each([
    {
      name: "enabled entry only, no installed code",
      pluginId: "missing-entry-plugin",
      config: createPluginConfig({
        entries: {
          "missing-entry-plugin": { enabled: true },
        },
      }),
      expectedActions: { entry: true },
      expectedConfig: {},
    },
    {
      name: "install record and channel config, no runtime plugin",
      pluginId: "missing-channel-plugin",
      config: createPluginConfig({
        installs: {
          "missing-channel-plugin": createNpmInstallRecord("missing-channel-plugin"),
        },
        channels: {
          "missing-channel-plugin": { enabled: true, token: "stale" },
          discord: { enabled: true },
        },
      }),
      expectedActions: { install: true, channelConfig: true },
      expectedConfig: {
        plugins: {
          entries: {
            "missing-channel-plugin": { enabled: false },
          },
        },
        channels: {
          discord: { enabled: true },
        },
      },
    },
    {
      name: "linked path record, missing source directory",
      pluginId: "missing-linked-plugin",
      config: createPluginConfig({
        installs: {
          "missing-linked-plugin": createPathInstallRecord(
            "/missing/openclaw/plugin",
            "/missing/openclaw/plugin",
          ),
        },
        loadPaths: ["/missing/openclaw/plugin", "/keep/this/plugin"],
      }),
      expectedActions: { install: true, loadPath: true },
      expectedConfig: {
        plugins: {
          entries: {
            "missing-linked-plugin": { enabled: false },
          },
          load: {
            paths: ["/keep/this/plugin"],
          },
        },
      },
    },
    {
      name: "policy and slots only, no entry or install record",
      pluginId: "missing-policy-plugin",
      config: createPluginConfig({
        allow: ["missing-policy-plugin", "other-plugin"],
        deny: ["missing-policy-plugin"],
        slots: {
          memory: "missing-policy-plugin",
          contextEngine: "missing-policy-plugin",
        },
      }),
      expectedActions: {
        allowlist: true,
        denylist: true,
        memorySlot: true,
        contextEngineSlot: true,
      },
      expectedConfig: {
        plugins: {
          allow: ["other-plugin"],
        },
      },
    },
  ] as const)(
    "uninstall teardown matrix: $name",
    async ({ pluginId, config, expectedActions, expectedConfig }) => {
      const result = await uninstallPlugin({
        config,
        pluginId,
        deleteFiles: true,
        extensionsDir: path.join(tempDir, "extensions"),
      });

      const successfulResult = expectSuccessfulUninstall(result);
      expect(successfulResult.actions).toEqual({
        entry: false,
        install: false,
        allowlist: false,
        denylist: false,
        loadPath: false,
        memorySlot: false,
        contextEngineSlot: false,
        channelConfig: false,
        directory: false,
        ...expectedActions,
      });
      expect(successfulResult.config).toEqual(expectedConfig);
      expect(successfulResult.warnings).toStrictEqual([]);
      expect(runCommandWithTimeoutMock).not.toHaveBeenCalled();
    },
  );

  it("removes entry settings and keeps an explicit disabled tombstone", async () => {
    const result = await uninstallPlugin({
      config: createSingleNpmInstallConfig(),
      pluginId: "my-plugin",
      deleteFiles: false,
    });

    const successfulResult = expectSuccessfulUninstall(result);
    expect(successfulResult.config.plugins?.entries).toEqual({
      "my-plugin": { enabled: false },
    });
    expect(successfulResult.config.plugins?.installs).toBeUndefined();
    expect(successfulResult.actions.entry).toBe(true);
    expect(successfulResult.actions.install).toBe(true);
  });

  it("plans directory removal without deleting before commit", async () => {
    const { pluginDir, params } = await createInstalledNpmPluginFixture(tempDir);
    const plan = planTestUninstall(params);

    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      throw new Error(plan.error);
    }
    expect(plan.directoryRemoval).toEqual({ target: pluginDir });
    expect(plan.actions.directory).toBe(false);
    await fs.access(pluginDir);

    const applied = await applyPluginUninstallDirectoryRemoval(plan.directoryRemoval);
    expect(applied).toEqual({ directoryRemoved: true, warnings: [] });
    await expectPathAccessState(pluginDir, "missing");
  });

  it.each([
    { name: "legacy shared", rootKind: "legacy-shared", generationKey: undefined },
    { name: "ordinary", rootKind: "isolated-project", generationKey: undefined },
    { name: "generation", rootKind: "isolated-project", generationKey: "kitchen-sink-v2" },
  ])("uninstalls $name npm packages through their owning root", async (fixture) => {
    const npmBaseDir = path.join(stateDir, "npm");
    const npmRoot =
      fixture.rootKind === "legacy-shared"
        ? npmBaseDir
        : fixture.generationKey
          ? resolvePluginNpmGenerationProjectDir({
              npmDir: npmBaseDir,
              packageName: "@openclaw/kitchen-sink",
              generationKey: fixture.generationKey,
            })
          : resolvePluginNpmProjectDir({
              npmDir: npmBaseDir,
              packageName: "@openclaw/kitchen-sink",
            });
    const pluginDir = path.join(npmRoot, "node_modules", "@openclaw", "kitchen-sink");
    const hoistedDir = path.join(npmRoot, "node_modules", "is-number");
    await fs.mkdir(pluginDir, { recursive: true });
    await fs.mkdir(hoistedDir, { recursive: true });
    await writePackageJson(npmRoot, {
      private: true,
      dependencies: {
        "@openclaw/kitchen-sink": "1.0.0",
        "is-number": "7.0.0",
      },
    });
    await fs.writeFile(path.join(pluginDir, "package.json"), "{}");
    await fs.writeFile(path.join(hoistedDir, "package.json"), "{}");

    const removal = planKitchenSinkRemoval(
      pluginDir,
      stateExtensionsDir,
      createSinglePluginEntries("openclaw-kitchen-sink-fixture"),
    );
    expect(removal).toEqual({
      target: fixture.rootKind === "legacy-shared" ? pluginDir : npmRoot,
      cleanup: {
        kind: "npm",
        npmRoot,
        packageName: "@openclaw/kitchen-sink",
        rootKind: fixture.rootKind,
      },
    });

    const applied = await applyPluginUninstallDirectoryRemoval(removal);

    expect(applied).toEqual({ directoryRemoved: true, warnings: [] });
    await expectPathAccessState(pluginDir, "missing");
    if (fixture.rootKind === "legacy-shared") {
      expectNpmUninstallCommand({ packageName: "@openclaw/kitchen-sink", npmRoot });
    } else {
      expect(runCommandWithTimeoutMock).not.toHaveBeenCalled();
      await expectPathAccessState(npmRoot, "missing");
    }
  });

  async function createKitchenSinkProject(npmRoot: string) {
    const pluginDir = path.join(npmRoot, "node_modules", "@openclaw", "kitchen-sink");
    await fs.mkdir(pluginDir, { recursive: true });
    await writePackageJson(npmRoot, {
      private: true,
      dependencies: {
        "@openclaw/kitchen-sink": "1.0.0",
      },
    });
    await fs.writeFile(path.join(pluginDir, "package.json"), "{}");
    return pluginDir;
  }

  async function createForceReinstallProjects() {
    const npmBaseDir = path.join(stateDir, "npm");
    const plainRoot = resolvePluginNpmProjectDir({
      npmDir: npmBaseDir,
      packageName: "@openclaw/kitchen-sink",
    });
    const generationRoot = resolvePluginNpmGenerationProjectDir({
      npmDir: npmBaseDir,
      packageName: "@openclaw/kitchen-sink",
      generationKey: "force-reinstall",
    });
    const plainPluginDir = await createKitchenSinkProject(plainRoot);
    const generationPluginDir = await createKitchenSinkProject(generationRoot);
    return { plainRoot, generationRoot, plainPluginDir, generationPluginDir };
  }

  it("removes the plain project folder left behind by a force reinstall", async () => {
    const { plainRoot, generationRoot, generationPluginDir } = await createForceReinstallProjects();

    const removal = planKitchenSinkRemoval(
      generationPluginDir,
      stateExtensionsDir,
      createSinglePluginEntries("openclaw-kitchen-sink-fixture"),
    );
    expect(removal.target).toBe(generationRoot);
    expect(removal.additionalTargets).toEqual([plainRoot]);
    expect(removal.retainedTargets).toBeUndefined();

    const applied = await applyPluginUninstallDirectoryRemoval(removal);

    expect(applied).toEqual({ directoryRemoved: true, warnings: [] });
    await expectPathAccessState(generationRoot, "missing");
    await expectPathAccessState(plainRoot, "missing");
  });

  it("retains a leftover project folder still referenced by a load path", async () => {
    const { plainRoot, generationRoot, plainPluginDir, generationPluginDir } =
      await createForceReinstallProjects();

    const plan = planTestUninstall({
      config: createPluginConfig({
        entries: createSinglePluginEntries("openclaw-kitchen-sink-fixture"),
        installs: {
          "openclaw-kitchen-sink-fixture": {
            source: "npm",
            spec: "@openclaw/kitchen-sink@1.0.0",
            installPath: generationPluginDir,
          },
        },
        loadPaths: [plainPluginDir],
      }),
      pluginId: "openclaw-kitchen-sink-fixture",
      deleteFiles: true,
      extensionsDir: stateExtensionsDir,
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok || !plan.directoryRemoval) {
      throw new Error(plan.ok ? "missing removal" : plan.error);
    }
    expect(plan.directoryRemoval.additionalTargets).toBeUndefined();
    expect(plan.directoryRemoval.retainedTargets).toEqual([plainRoot]);

    const applied = await applyPluginUninstallDirectoryRemoval(plan.directoryRemoval);

    expect(applied.directoryRemoved).toBe(true);
    expect(applied.warnings).toEqual([
      expect.stringContaining("Retained leftover plugin directory"),
    ]);
    await expectPathAccessState(generationRoot, "missing");
    await expectPathAccessState(plainRoot, "exists");
  });

  it("retains a leftover project folder marked to keep its files", async () => {
    const { plainRoot, generationRoot, plainPluginDir, generationPluginDir } =
      await createForceReinstallProjects();
    await markRetainedManagedNpmInstall({
      packageDir: plainPluginDir,
      pluginId: "openclaw-kitchen-sink-fixture",
      reason: RETAINED_MANAGED_NPM_KEEP_FILES_REASON,
    });

    const removal = planKitchenSinkRemoval(
      generationPluginDir,
      stateExtensionsDir,
      createSinglePluginEntries("openclaw-kitchen-sink-fixture"),
    );
    expect(removal.additionalTargets).toBeUndefined();
    expect(removal.retainedTargets).toEqual([plainRoot]);

    const applied = await applyPluginUninstallDirectoryRemoval(removal);

    expect(applied.directoryRemoved).toBe(true);
    expect(applied.warnings).toEqual([
      expect.stringContaining("Retained leftover plugin directory"),
    ]);
    await expectPathAccessState(generationRoot, "missing");
    await expectPathAccessState(plainRoot, "exists");
  });

  it("retains a leftover marked to keep its files after planning", async () => {
    const { plainRoot, generationRoot, plainPluginDir, generationPluginDir } =
      await createForceReinstallProjects();

    const removal = planKitchenSinkRemoval(
      generationPluginDir,
      stateExtensionsDir,
      createSinglePluginEntries("openclaw-kitchen-sink-fixture"),
    );
    expect(removal.additionalTargets).toEqual([plainRoot]);

    await markRetainedManagedNpmInstall({
      packageDir: plainPluginDir,
      pluginId: "openclaw-kitchen-sink-fixture",
      reason: RETAINED_MANAGED_NPM_KEEP_FILES_REASON,
    });

    const applied = await applyPluginUninstallDirectoryRemoval(removal);

    expect(applied.directoryRemoved).toBe(true);
    expect(applied.warnings).toEqual([
      expect.stringContaining("Retained leftover plugin directory"),
    ]);
    await expectPathAccessState(generationRoot, "missing");
    await expectPathAccessState(plainRoot, "exists");
  });

  it("retains a leftover project folder referenced by a configured executable path", async () => {
    const { plainRoot, generationRoot, plainPluginDir, generationPluginDir } =
      await createForceReinstallProjects();
    const config = createPluginConfig({
      entries: createSinglePluginEntries("openclaw-kitchen-sink-fixture"),
      installs: {
        "openclaw-kitchen-sink-fixture": {
          source: "npm",
          spec: "@openclaw/kitchen-sink@1.0.0",
          installPath: generationPluginDir,
        },
      },
    });
    (config as Record<string, unknown>).tools = {
      exec: { pathPrepend: [path.join(plainPluginDir, "bin")] },
    };

    const plan = planTestUninstall({
      config,
      pluginId: "openclaw-kitchen-sink-fixture",
      deleteFiles: true,
      extensionsDir: stateExtensionsDir,
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok || !plan.directoryRemoval) {
      throw new Error(plan.ok ? "missing removal" : plan.error);
    }
    expect(plan.directoryRemoval.additionalTargets).toBeUndefined();
    expect(plan.directoryRemoval.retainedTargets).toEqual([plainRoot]);

    const applied = await applyPluginUninstallDirectoryRemoval(plan.directoryRemoval);
    expect(applied.directoryRemoved).toBe(true);
    await expectPathAccessState(generationRoot, "missing");
    await expectPathAccessState(plainRoot, "exists");
  });

  it("retains a leftover containing a configured symlink to outside", async () => {
    const { plainRoot, generationRoot, plainPluginDir, generationPluginDir } =
      await createForceReinstallProjects();
    const outsideBin = path.join(stateDir, "outside-bin");
    await fs.mkdir(outsideBin, { recursive: true });
    const binLink = path.join(plainPluginDir, "bin-link");
    await fs.symlink(outsideBin, binLink, "junction");
    const config = createPluginConfig({
      entries: createSinglePluginEntries("openclaw-kitchen-sink-fixture"),
      installs: {
        "openclaw-kitchen-sink-fixture": {
          source: "npm",
          spec: "@openclaw/kitchen-sink@1.0.0",
          installPath: generationPluginDir,
        },
      },
    });
    (config as Record<string, unknown>).tools = {
      exec: { pathPrepend: [binLink] },
    };

    const plan = planTestUninstall({
      config,
      pluginId: "openclaw-kitchen-sink-fixture",
      deleteFiles: true,
      extensionsDir: stateExtensionsDir,
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok || !plan.directoryRemoval) {
      throw new Error(plan.ok ? "missing removal" : plan.error);
    }
    expect(plan.directoryRemoval.additionalTargets).toBeUndefined();
    expect(plan.directoryRemoval.retainedTargets).toEqual([plainRoot]);

    const applied = await applyPluginUninstallDirectoryRemoval(plan.directoryRemoval);
    expect(applied.directoryRemoved).toBe(true);
    await expectPathAccessState(generationRoot, "missing");
    await expectPathAccessState(plainRoot, "exists");
    expect(await fs.realpath(binLink)).toBe(await fs.realpath(outsideBin));
  });

  it("does not plan leftover removal when leftover cleanup is disabled", async () => {
    const { plainRoot, generationRoot, generationPluginDir } = await createForceReinstallProjects();

    const plan = planTestUninstall({
      config: createKitchenSinkInstallConfig(
        generationPluginDir,
        createSinglePluginEntries("openclaw-kitchen-sink-fixture"),
      ),
      pluginId: "openclaw-kitchen-sink-fixture",
      deleteFiles: true,
      extensionsDir: stateExtensionsDir,
      includeLeftoverProjectDirs: false,
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok || !plan.directoryRemoval) {
      throw new Error(plan.ok ? "missing removal" : plan.error);
    }
    expect(plan.directoryRemoval.additionalTargets).toBeUndefined();
    expect(plan.directoryRemoval.retainedTargets).toBeUndefined();

    const applied = await applyPluginUninstallDirectoryRemoval(plan.directoryRemoval);
    expect(applied.directoryRemoved).toBe(true);
    await expectPathAccessState(generationRoot, "missing");
    await expectPathAccessState(plainRoot, "exists");
  });

  it("reports a leftover folder that could not be removed as failed", async () => {
    const { generationRoot, generationPluginDir } = await createForceReinstallProjects();
    const removal = planKitchenSinkRemoval(
      generationPluginDir,
      stateExtensionsDir,
      createSinglePluginEntries("openclaw-kitchen-sink-fixture"),
    );
    const blockedTarget = path.join(path.dirname(generationRoot), "blocked-leftover");
    await fs.writeFile(blockedTarget, "not a project folder");
    removal.additionalTargets = [blockedTarget];

    const applied = await applyPluginUninstallDirectoryRemoval(removal);

    expect(applied.directoryRemoved).toBe(true);
    expect(applied.failedAdditionalTargets).toEqual([blockedTarget]);
    await expectPathAccessState(blockedTarget, "exists");
  });

  it("warns when older project folders cannot be inspected", async () => {
    const projectsDir = path.join(stateDir, "npm", "projects");
    await fs.mkdir(path.dirname(projectsDir), { recursive: true });
    await fs.writeFile(projectsDir, "not a directory");
    const installPath = path.join(
      projectsDir,
      "generation",
      "node_modules",
      "@openclaw",
      "kitchen-sink",
    );

    const plan = planTestUninstall({
      config: createKitchenSinkInstallConfig(
        installPath,
        createSinglePluginEntries("openclaw-kitchen-sink-fixture"),
      ),
      pluginId: "openclaw-kitchen-sink-fixture",
      deleteFiles: true,
      extensionsDir: stateExtensionsDir,
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok || !plan.directoryRemoval) {
      throw new Error(plan.ok ? "missing removal" : plan.error);
    }
    expect(plan.directoryRemoval.warnings).toEqual([
      expect.stringContaining("Could not inspect older plugin project folders"),
    ]);

    const applied = await applyPluginUninstallDirectoryRemoval(plan.directoryRemoval);
    expect(applied.warnings).toEqual([
      expect.stringContaining("Could not inspect older plugin project folders"),
    ]);
    expect(applied.failedAdditionalTargets).toEqual([projectsDir]);
  });

  it("removes a leftover project folder with a retirement marker", async () => {
    const { plainRoot, generationRoot, plainPluginDir, generationPluginDir } =
      await createForceReinstallProjects();
    await markRetainedManagedNpmInstall({
      packageDir: plainPluginDir,
      pluginId: "openclaw-kitchen-sink-fixture",
      reason: "retained-for-running-gateway",
    });

    const removal = planKitchenSinkRemoval(
      generationPluginDir,
      stateExtensionsDir,
      createSinglePluginEntries("openclaw-kitchen-sink-fixture"),
    );
    expect(removal.additionalTargets).toEqual([plainRoot]);
    expect(removal.retainedTargets).toBeUndefined();

    const applied = await applyPluginUninstallDirectoryRemoval(removal);
    expect(applied.directoryRemoved).toBe(true);
    await expectPathAccessState(generationRoot, "missing");
    await expectPathAccessState(plainRoot, "missing");
  });

  it("removes a partially removed leftover project folder on retry", async () => {
    const { plainRoot, generationRoot, plainPluginDir, generationPluginDir } =
      await createForceReinstallProjects();
    await fs.rm(plainPluginDir, { recursive: true, force: true });
    await fs.writeFile(path.join(plainRoot, "leftover.txt"), "partial");

    const removal = planKitchenSinkRemoval(
      generationPluginDir,
      stateExtensionsDir,
      createSinglePluginEntries("openclaw-kitchen-sink-fixture"),
    );
    expect(removal.additionalTargets).toEqual([plainRoot]);

    const applied = await applyPluginUninstallDirectoryRemoval(removal);
    expect(applied).toEqual({ directoryRemoved: true, warnings: [] });
    await expectPathAccessState(generationRoot, "missing");
    await expectPathAccessState(plainRoot, "missing");
  });

  it("stops leftover removal when a reference returns during cleanup", async () => {
    const { plainRoot, generationRoot, generationPluginDir } = await createForceReinstallProjects();
    const removal = planKitchenSinkRemoval(
      generationPluginDir,
      stateExtensionsDir,
      createSinglePluginEntries("openclaw-kitchen-sink-fixture"),
    );
    expect(removal.additionalTargets).toEqual([plainRoot]);

    const applied = await applyPluginUninstallDirectoryRemoval(removal, () => {
      const index = removal.additionalTargets?.indexOf(plainRoot) ?? -1;
      if (index >= 0) {
        removal.additionalTargets?.splice(index, 1);
        (removal.retainedTargets ??= []).push(plainRoot);
      }
    });

    expect(applied.directoryRemoved).toBe(true);
    expect(applied.warnings).toEqual([
      expect.stringContaining("Retained leftover plugin directory"),
    ]);
    await expectPathAccessState(generationRoot, "missing");
    await expectPathAccessState(plainRoot, "exists");
  });

  const ordinaryProjectName = path.basename(
    resolvePluginNpmProjectDir({ npmDir: "/managed/npm", packageName: "@openclaw/kitchen-sink" }),
  );
  const generationPrefix = resolvePluginNpmGenerationProjectDirPrefix("@openclaw/kitchen-sink");
  it.each([
    ["unrelated sibling", "noncanonical-sibling"],
    ["ordinary-name lookalike", `${ordinaryProjectName}-lookalike`],
    [
      "malformed generation prefix",
      `${ordinaryProjectName}__openclaw-generation_g-0123456789abcdef`,
    ],
    ["short generation suffix", `${generationPrefix}g-0123456789abcde`],
    ["uppercase generation suffix", `${generationPrefix}g-0123456789abcdeF`],
    ["generation suffix lookalike", `${generationPrefix}g-0123456789abcdef-extra`],
  ])("preserves a noncanonical npm project root ($name)", async (_name, projectName) => {
    const npmRoot = path.join(stateDir, "npm", "projects", projectName);
    const pluginDir = path.join(npmRoot, "node_modules", "@openclaw", "kitchen-sink");
    const siblingFile = path.join(npmRoot, "must-remain.txt");
    await fs.mkdir(pluginDir, { recursive: true });
    await writePackageJson(npmRoot, {
      private: true,
      dependencies: {
        "@openclaw/kitchen-sink": "1.0.0",
      },
    });
    await fs.writeFile(path.join(pluginDir, "package.json"), "{}");
    await fs.writeFile(siblingFile, "preserve me");

    const removal = planKitchenSinkRemoval(
      pluginDir,
      stateExtensionsDir,
      createSinglePluginEntries("openclaw-kitchen-sink-fixture"),
    );
    expect(removal).toEqual({
      target: pluginDir,
      cleanup: {
        kind: "npm",
        npmRoot,
        packageName: "@openclaw/kitchen-sink",
        rootKind: "isolated-project",
      },
    });

    const applied = await applyPluginUninstallDirectoryRemoval(removal);

    expect(applied).toEqual({ directoryRemoved: true, warnings: [] });
    expect(runCommandWithTimeoutMock).not.toHaveBeenCalled();
    await expectPathAccessState(pluginDir, "missing");
    await expect(fs.readFile(siblingFile, "utf8")).resolves.toBe("preserve me");
  });

  it("does not follow a substituted npm projects directory", async () => {
    const npmDir = path.join(stateDir, "npm");
    const outsideProjectsDir = path.join(tempDir, "outside-projects");
    await fs.mkdir(npmDir, { recursive: true });
    await fs.mkdir(outsideProjectsDir, { recursive: true });
    await fs.symlink(outsideProjectsDir, path.join(npmDir, "projects"), "dir");
    const projectRoot = resolvePluginNpmProjectDir({
      npmDir,
      packageName: "@openclaw/kitchen-sink",
    });
    const pluginDir = path.join(projectRoot, "node_modules", "@openclaw", "kitchen-sink");
    const sentinel = path.join(projectRoot, "must-remain.txt");
    await fs.mkdir(pluginDir, { recursive: true });
    await fs.writeFile(sentinel, "preserve me");

    await expectSubstitutedProjectKept(pluginDir, sentinel);
  });

  it("does not follow a substituted canonical npm project directory", async () => {
    const npmDir = path.join(stateDir, "npm");
    const projectRoot = resolvePluginNpmProjectDir({
      npmDir,
      packageName: "@openclaw/kitchen-sink",
    });
    const outsideProjectRoot = path.join(tempDir, "outside-project");
    const pluginDir = path.join(projectRoot, "node_modules", "@openclaw", "kitchen-sink");
    const outsidePluginDir = path.join(
      outsideProjectRoot,
      "node_modules",
      "@openclaw",
      "kitchen-sink",
    );
    const sentinel = path.join(outsideProjectRoot, "must-remain.txt");
    await fs.mkdir(path.dirname(projectRoot), { recursive: true });
    await fs.mkdir(outsidePluginDir, { recursive: true });
    await fs.writeFile(sentinel, "preserve me");
    await fs.symlink(outsideProjectRoot, projectRoot, "dir");

    await expectSubstitutedProjectKept(pluginDir, sentinel);
  });

  it("rejects a symlinked package inside a canonical npm project", async () => {
    const npmDir = path.join(stateDir, "npm");
    const projectRoot = resolvePluginNpmProjectDir({
      npmDir,
      packageName: "@openclaw/kitchen-sink",
    });
    const pluginDir = path.join(projectRoot, "node_modules", "@openclaw", "kitchen-sink");
    const packageTarget = path.join(projectRoot, "node_modules", "package-target");
    const sentinel = path.join(projectRoot, "must-remain.txt");
    await fs.mkdir(path.dirname(pluginDir), { recursive: true });
    await fs.mkdir(packageTarget, { recursive: true });
    await fs.writeFile(path.join(projectRoot, "package.json"), "{}\n");
    await fs.writeFile(sentinel, "preserve me");
    await fs.symlink(packageTarget, pluginDir, "dir");

    const removal = planKitchenSinkRemoval(pluginDir, stateExtensionsDir);
    expect(removal.target).toBe(pluginDir);

    const applied = await applyPluginUninstallDirectoryRemoval(removal);

    expect(applied).toEqual({
      directoryRemoved: false,
      warnings: [`Refused to remove npm path without verified package ownership: ${pluginDir}`],
    });
    await expect(fs.readFile(sentinel, "utf8")).resolves.toBe("preserve me");
    await expect(fs.lstat(pluginDir).then((stat) => stat.isSymbolicLink())).resolves.toBe(true);
  });

  it.each(["canonical", "noncanonical"] as const)(
    "revalidates %s npm project ownership after the removal plan is created",
    async (layout) => {
      const npmDir = path.join(stateDir, "npm");
      const projectRoot =
        layout === "canonical"
          ? resolvePluginNpmProjectDir({
              npmDir,
              packageName: "@openclaw/kitchen-sink",
            })
          : path.join(npmDir, "projects", "noncanonical-race");
      const pluginDir = path.join(projectRoot, "node_modules", "@openclaw", "kitchen-sink");
      await fs.mkdir(pluginDir, { recursive: true });
      const removal = planKitchenSinkRemoval(pluginDir, stateExtensionsDir);
      expect(removal.target).toBe(layout === "canonical" ? projectRoot : pluginDir);

      const outsideNpmDir = path.join(tempDir, "outside-npm-race");
      const outsideProjectRoot = path.join(outsideNpmDir, "projects", path.basename(projectRoot));
      const outsideTarget =
        layout === "canonical"
          ? outsideProjectRoot
          : path.join(outsideProjectRoot, "node_modules", "@openclaw", "kitchen-sink");
      const sentinel = path.join(outsideTarget, "must-remain.txt");
      await fs.mkdir(outsideTarget, { recursive: true });
      await fs.writeFile(sentinel, "preserve me");
      await fs.rename(npmDir, `${npmDir}-original`);
      await fs.symlink(outsideNpmDir, npmDir, "dir");

      const applied = await applyPluginUninstallDirectoryRemoval(removal);

      expect(applied.directoryRemoved).toBe(false);
      expect(applied.warnings).toEqual([
        `Refused to remove npm path without verified package ownership: ${removal.target}`,
      ]);
      await expect(fs.readFile(sentinel, "utf8")).resolves.toBe("preserve me");
    },
  );

  it.each(["canonical", "noncanonical"] as const)(
    "refuses $layout npm cleanup through a substituted manifest",
    async (layout) => {
      const npmDir = path.join(stateDir, "npm");
      const npmRoot =
        layout === "canonical"
          ? resolvePluginNpmProjectDir({
              npmDir,
              packageName: "@openclaw/kitchen-sink",
            })
          : path.join(npmDir, "projects", "noncanonical-manifest");
      const pluginDir = path.join(npmRoot, "node_modules", "@openclaw", "kitchen-sink");
      const manifestPath = path.join(npmRoot, "package.json");
      await fs.mkdir(pluginDir, { recursive: true });
      await fs.writeFile(manifestPath, "{}\n");
      const removal = planKitchenSinkRemoval(pluginDir, stateExtensionsDir);
      const expectedTarget = layout === "canonical" ? npmRoot : pluginDir;
      expect(removal.target).toBe(expectedTarget);

      const outsideManifest = path.join(tempDir, "outside-package.json");
      await fs.writeFile(outsideManifest, '{"preserve":true}\n');
      await fs.rm(manifestPath);
      await fs.symlink(outsideManifest, manifestPath);

      const applied = await applyPluginUninstallDirectoryRemoval(removal);

      expect(applied.directoryRemoved).toBe(false);
      expect(applied.warnings).toEqual([
        `Refused to remove npm path without verified package ownership: ${expectedTarget}`,
      ]);
      expect(runCommandWithTimeoutMock).not.toHaveBeenCalled();
      await expect(fs.readFile(outsideManifest, "utf8")).resolves.toBe('{"preserve":true}\n');
      await expectPathAccessState(pluginDir, "exists");
    },
  );

  it("repairs remaining npm plugin openclaw peer links after npm uninstall prunes them", async () => {
    const npmRoot = path.join(stateDir, "npm");
    const removedPluginDir = path.join(npmRoot, "node_modules", "removed-plugin");
    const peerPluginDir = path.join(npmRoot, "node_modules", "peer-plugin");
    const peerLink = path.join(peerPluginDir, "node_modules", "openclaw");
    await fs.mkdir(removedPluginDir, { recursive: true });
    await fs.mkdir(path.dirname(peerLink), { recursive: true });
    await writePackageJson(npmRoot, {
      private: true,
      dependencies: {
        "removed-plugin": "1.0.0",
        "peer-plugin": "1.0.0",
      },
    });
    await fs.writeFile(path.join(removedPluginDir, "package.json"), "{}\n");
    await writePackageJson(peerPluginDir, {
      name: "peer-plugin",
      version: "1.0.0",
      peerDependencies: { openclaw: ">=2026.0.0" },
    });
    await fs.symlink(tempDir, peerLink, "junction");
    runCommandWithTimeoutMock.mockImplementationOnce(async (argv: string[]) => {
      await fs.rm(peerLink, { recursive: true, force: true });
      if (!argv.includes("--legacy-peer-deps")) {
        await fs.mkdir(path.join(npmRoot, "node_modules", "openclaw"), { recursive: true });
      }
      return createCommandResult();
    });

    await removeSharedPlugin(npmRoot, removedPluginDir);
    await expectPathAccessState(path.join(npmRoot, "node_modules", "openclaw"), "missing");
    await expect(fs.lstat(peerLink).then((stat) => stat.isSymbolicLink())).resolves.toBe(true);
  });

  it("prunes managed peer dependencies after their owning npm plugin is uninstalled", async () => {
    const npmRoot = path.join(stateDir, "npm");
    const removedPluginDir = path.join(npmRoot, "node_modules", "removed-plugin");
    const runtimePeerDir = path.join(npmRoot, "node_modules", "runtime-peer");
    await fs.mkdir(removedPluginDir, { recursive: true });
    await fs.mkdir(runtimePeerDir, { recursive: true });
    await writePackageJson(npmRoot, {
      private: true,
      dependencies: {
        "removed-plugin": "1.0.0",
        "runtime-peer": "1.0.0",
      },
      openclaw: {
        managedPeerDependencies: ["runtime-peer"],
      },
    });
    await writePackageJson(removedPluginDir, {
      name: "removed-plugin",
      version: "1.0.0",
      peerDependencies: { "runtime-peer": "^1.0.0" },
    });
    await writePackageJson(runtimePeerDir, { name: "runtime-peer", version: "1.0.0" });
    runCommandWithTimeoutMock.mockImplementation(async (argv: string[], options?: unknown) => {
      if (npmCommandArgs(argv)?.[0] === "uninstall") {
        expect(argv).toContain("--legacy-peer-deps");
        await fs.rm(removedPluginDir, { recursive: true, force: true });
        const rootManifest = JSON.parse(
          await fs.readFile(path.join(npmRoot, "package.json"), "utf8"),
        ) as { dependencies?: Record<string, string> };
        delete rootManifest.dependencies?.["removed-plugin"];
        await writePackageJson(npmRoot, rootManifest);
        return createCommandResult();
      }
      if (npmCommandArgs(argv)?.[0] === "install" && argv.includes("--package-lock-only")) {
        const cwd = (options as { cwd?: string } | undefined)?.cwd;
        expect(cwd).toBeTruthy();
        await fs.writeFile(
          path.join(cwd as string, "package-lock.json"),
          `${JSON.stringify({ lockfileVersion: 3, packages: { "": {} } }, null, 2)}\n`,
        );
        return createCommandResult();
      }
      if (npmCommandArgs(argv)?.[0] === "install") {
        expect(argv).toContain("--legacy-peer-deps");
        expect(argv).toContain("--omit=peer");
        await fs.rm(runtimePeerDir, { recursive: true, force: true });
        return createCommandResult();
      }
      throw new Error(`unexpected command: ${argv.join(" ")}`);
    });

    await removeSharedPlugin(npmRoot, removedPluginDir);
    await expectPathAccessState(runtimePeerDir, "missing");
    const rootManifest = JSON.parse(
      await fs.readFile(path.join(npmRoot, "package.json"), "utf8"),
    ) as {
      dependencies?: Record<string, string>;
      openclaw?: { managedPeerDependencies?: string[] };
    };
    expect(rootManifest.dependencies?.["removed-plugin"]).toBeUndefined();
    expect(rootManifest.dependencies?.["runtime-peer"]).toBeUndefined();
    expect(rootManifest.openclaw?.managedPeerDependencies ?? []).not.toContain("runtime-peer");
    expect(runCommandWithTimeoutMock).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])(
    "removes stale managed peers after override normalization (alias retry: %s)",
    async (rejectAliases) => {
      const npmRoot = path.join(tempDir, "npm-override-cleanup");
      await fs.mkdir(npmRoot, { recursive: true });
      await writePackageJson(npmRoot, {
        private: true,
        dependencies: { "stale-peer": "1.0.0" },
        overrides: {
          axios: "1.18.1",
          "node-domexception": "npm:@nolyfill/domexception@1.0.28",
          "werift-ice@0.2.2>ip": "npm:neoip@3.1.0",
        },
        openclaw: {
          managedOverrides: ["axios", "node-domexception", "werift-ice@0.2.2>ip"],
          managedPeerDependencies: ["stale-peer"],
        },
      });

      let cleanupAttempts = 0;
      const runCommand: typeof runCommandWithTimeout = vi.fn(async (argv, optionsOrTimeout) => {
        const cwd = typeof optionsOrTimeout === "number" ? undefined : optionsOrTimeout.cwd;
        if (argv.includes("--package-lock-only")) {
          expect(cwd).toBeTruthy();
          const manifest = JSON.parse(
            await fs.readFile(path.join(cwd as string, "package.json"), "utf8"),
          ) as { overrides?: Record<string, unknown> };
          if (manifest.overrides?.["werift-ice@0.2.2>ip"]) {
            return createCommandResult({
              code: 1,
              stderr:
                'npm error code EINVALIDTAGNAME\nnpm error Invalid tag name "0.2.2>ip" of package "werift-ice@0.2.2>ip"',
            });
          }
          if (rejectAliases && manifest.overrides?.["node-domexception"]) {
            return createCommandResult({
              code: 1,
              stderr: "npm ERR! Invalid comparator: npm:@nolyfill/domexception@1.0.28",
            });
          }
          await fs.writeFile(
            path.join(cwd as string, "package-lock.json"),
            `${JSON.stringify({ lockfileVersion: 3, packages: { "": {} } }, null, 2)}\n`,
          );
          return createCommandResult();
        }
        cleanupAttempts += 1;
        const manifest = JSON.parse(
          await fs.readFile(path.join(npmRoot, "package.json"), "utf8"),
        ) as { overrides?: Record<string, unknown> };
        expect(manifest.overrides?.["werift-ice@0.2.2>ip"]).toBeUndefined();
        if (rejectAliases && manifest.overrides?.["node-domexception"]) {
          return createCommandResult({
            code: 1,
            stderr: "npm ERR! Invalid comparator: npm:@nolyfill/domexception@1.0.28",
          });
        }
        return createCommandResult();
      });

      await expect(
        pruneManagedNpmPeerDependenciesAfterUninstall({
          npmRoot,
          packageName: "@openclaw/kitchen-sink",
          managedOverrides: {
            axios: "1.18.1",
            hono: "4.12.32",
            "node-domexception": "npm:@nolyfill/domexception@1.0.28",
          },
          runCommand,
        }),
      ).resolves.toBeUndefined();
      expect(cleanupAttempts).toBe(rejectAliases ? 2 : 1);
      const manifest = JSON.parse(
        await fs.readFile(path.join(npmRoot, "package.json"), "utf8"),
      ) as {
        dependencies?: Record<string, string>;
        overrides?: Record<string, unknown>;
        openclaw?: {
          managedOverrides?: string[];
          managedPeerDependencies?: string[];
        };
      };
      expect(manifest.dependencies).toEqual({});
      const expectedOverrides = {
        axios: "1.18.1",
        hono: "4.12.32",
        ...(!rejectAliases ? { "node-domexception": "npm:@nolyfill/domexception@1.0.28" } : {}),
      };
      expect(manifest.overrides).toEqual(expectedOverrides);
      expect(manifest.openclaw?.managedOverrides).toEqual(
        Object.keys(expectedOverrides).toSorted(),
      );
      expect(manifest.openclaw?.managedPeerDependencies).toBeUndefined();
    },
  );

  it("does not remove incompatible unmanaged overrides", async () => {
    const npmRoot = path.join(tempDir, "npm-unmanaged-override-cleanup");
    await fs.mkdir(npmRoot, { recursive: true });
    await writePackageJson(npmRoot, {
      private: true,
      overrides: {
        "unmanaged-parent@1.0.0>child": "2.0.0",
      },
    });

    let cleanupAttempts = 0;
    const runCommand: typeof runCommandWithTimeout = vi.fn(async (argv, optionsOrTimeout) => {
      const cwd = typeof optionsOrTimeout === "number" ? undefined : optionsOrTimeout.cwd;
      if (argv.includes("--package-lock-only")) {
        expect(cwd).toBeTruthy();
        await fs.writeFile(
          path.join(cwd as string, "package-lock.json"),
          `${JSON.stringify({ lockfileVersion: 3, packages: { "": {} } }, null, 2)}\n`,
        );
        return createCommandResult();
      }
      cleanupAttempts += 1;
      return createCommandResult({
        code: 1,
        stderr:
          'npm error code EINVALIDTAGNAME\nnpm error Invalid tag name "1.0.0>child" of package "unmanaged-parent@1.0.0>child"',
      });
    });

    await expect(
      pruneManagedNpmPeerDependenciesAfterUninstall({
        npmRoot,
        packageName: "@openclaw/kitchen-sink",
        managedOverrides: { axios: "1.18.1" },
        runCommand,
      }),
    ).resolves.toContain(
      "Failed to prune managed peer dependencies after uninstalling @openclaw/kitchen-sink: npm error code EINVALIDTAGNAME",
    );
    expect(cleanupAttempts).toBe(1);
  });

  it("runs npm cleanup when the managed package directory is already absent", async () => {
    const npmRoot = path.join(stateDir, "npm");
    const pluginDir = path.join(npmRoot, "node_modules", "missing-plugin");
    const peerPluginDir = path.join(npmRoot, "node_modules", "peer-plugin");
    const peerLink = path.join(peerPluginDir, "node_modules", "openclaw");
    await fs.mkdir(path.dirname(peerLink), { recursive: true });
    await writePackageJson(npmRoot, {
      private: true,
      dependencies: {
        "missing-plugin": "1.0.0",
        "peer-plugin": "1.0.0",
      },
    });
    await writePackageJson(peerPluginDir, {
      name: "peer-plugin",
      version: "1.0.0",
      peerDependencies: { openclaw: ">=2026.0.0" },
    });

    const applied = await applyPluginUninstallDirectoryRemoval({
      target: pluginDir,
      cleanup: {
        kind: "npm",
        npmRoot,
        packageName: "missing-plugin",
        rootKind: "legacy-shared",
      },
    });

    expect(applied).toEqual({ directoryRemoved: false, warnings: [] });
    expectNpmUninstallCommand({ packageName: "missing-plugin", npmRoot });
    await expect(fs.lstat(peerLink).then((stat) => stat.isSymbolicLink())).resolves.toBe(true);
  });

  it("removes stale npm install config when the managed npm root is already absent", async () => {
    const npmRoot = path.join(stateDir, "npm");
    const pluginDir = path.join(npmRoot, "node_modules", "missing-plugin");

    const result = await uninstallPlugin({
      config: createSingleNpmInstallConfig(pluginDir, "missing-plugin"),
      pluginId: "missing-plugin",
      deleteFiles: true,
      extensionsDir: stateExtensionsDir,
    });

    const successfulResult = expectSuccessfulUninstall(result);
    expect(successfulResult.config.plugins?.entries).toEqual({
      "missing-plugin": { enabled: false },
    });
    expect(successfulResult.actions.entry).toBe(true);
    expect(successfulResult.actions.install).toBe(true);
    expect(successfulResult.actions.directory).toBe(false);
    expect(successfulResult.warnings).toStrictEqual([]);
    expect(runCommandWithTimeoutMock).not.toHaveBeenCalled();
  });

  it("warns and still removes npm package dirs when npm prune cleanup fails", async () => {
    runCommandWithTimeoutMock.mockResolvedValueOnce(
      createCommandResult({ code: 1, stderr: "registry unavailable" }),
    );
    const npmRoot = path.join(stateDir, "npm");
    const pluginDir = path.join(npmRoot, "node_modules", "demo-plugin");
    await fs.mkdir(pluginDir, { recursive: true });
    await writePackageJson(npmRoot, {
      private: true,
      dependencies: {
        "demo-plugin": "1.0.0",
      },
    });

    const result = await uninstallPlugin({
      config: createSingleNpmInstallConfig(pluginDir, "demo-plugin"),
      pluginId: "demo-plugin",
      deleteFiles: true,
      extensionsDir: stateExtensionsDir,
    });

    const successfulResult = expectSuccessfulUninstallActions(result, {
      directory: true,
    });
    expect(successfulResult.warnings).toEqual([
      "Failed to prune npm dependencies for plugin package demo-plugin: registry unavailable",
    ]);
    await expectPathAccessState(pluginDir, "missing");
  });

  it("preserves directory for linked plugins", async () => {
    const pluginDir = path.join(tempDir, "my-plugin");
    await writePluginDir(pluginDir);
    const record = createPathInstallRecord(pluginDir);
    const result = await uninstallPlugin({
      config: createInstalledPluginConfig("my-plugin", record, [pluginDir]),
      pluginId: "my-plugin",
      deleteFiles: true,
      extensionsDir: undefined,
    });

    expectSuccessfulUninstallActions(result, { directory: false, loadPath: true });
    await expectPathAccessState(pluginDir, "exists");
  });

  it("deletes managed directory for copied path installs", async () => {
    const sourceDir = path.join(tempDir, "source", "my-plugin");
    await writePluginDir(sourceDir);
    const extensionsDir = path.join(tempDir, "extensions");
    const installDir = resolvePluginInstallDir("my-plugin", extensionsDir);
    await writePluginDir(installDir, "// copied plugin");
    const record = createPathInstallRecord(installDir, sourceDir);
    const result = await uninstallPlugin({
      config: createInstalledPluginConfig("my-plugin", record),
      pluginId: "my-plugin",
      deleteFiles: true,
      extensionsDir,
    });

    expectSuccessfulUninstallActions(result, { directory: true });
    await expectPathAccessState(installDir, "missing");
    await expectPathAccessState(sourceDir, "exists");
  });

  it("does not delete directory when deleteFiles is false", async () => {
    const pluginDir = path.join(tempDir, "my-plugin");
    await writePluginDir(pluginDir);
    const result = await uninstallPlugin({
      config: createSingleNpmInstallConfig(pluginDir),
      pluginId: "my-plugin",
      deleteFiles: false,
      extensionsDir: undefined,
    });

    expectSuccessfulUninstallActions(result, { directory: false });
    await expectPathAccessState(pluginDir, "exists");
  });

  it("succeeds even if directory does not exist", async () => {
    const result = await uninstallPlugin({
      config: createSingleNpmInstallConfig("/nonexistent/path"),
      pluginId: "my-plugin",
      deleteFiles: true,
      extensionsDir: undefined,
    });

    expectSuccessfulUninstallActions(result, { directory: false, warnings: [] });
  });

  it("returns a warning when directory deletion fails unexpectedly", async () => {
    const unlinkSpy = vi.spyOn(fs, "unlink").mockRejectedValueOnce(new Error("permission denied"));
    try {
      const { params } = await createInstalledNpmPluginFixture(tempDir);
      const result = await uninstallPlugin(params);

      const successfulResult = expectSuccessfulUninstallActions(result, {
        directory: false,
      });
      expect(successfulResult.warnings).toHaveLength(1);
      expect(successfulResult.warnings[0]).toContain("Failed to remove plugin directory");
    } finally {
      unlinkSpy.mockRestore();
    }
  });

  it.each([
    {
      name: "never deletes arbitrary configured install paths",
      installParts: ["outside-dir"],
      currentParts: ["extensions"],
      removed: false,
    },
    {
      name: "deletes tracked managed install paths even when they are not the default target",
      installParts: ["extensions", "archive-installs", "my-plugin"],
      currentParts: ["extensions"],
      removed: true,
    },
    {
      name: "deletes tracked installs from a recorded managed extensions root",
      installParts: ["recorded", "extensions", "my-plugin"],
      currentParts: ["current", "extensions"],
      removed: true,
    },
  ])("$name", async ({ installParts, currentParts, removed }) => {
    const installPath = path.join(tempDir, ...installParts);
    const extensionsDir = path.join(tempDir, ...currentParts);
    await writePluginDir(installPath);

    const result = await uninstallPlugin({
      config: createSingleNpmInstallConfig(installPath),
      pluginId: "my-plugin",
      deleteFiles: true,
      extensionsDir,
    });

    expectSuccessfulUninstallActions(result, { directory: removed });
    await expectPathAccessState(installPath, removed ? "missing" : "exists");
  });

  it("never deletes the extensions root directory when installPath points to extensionsDir", async () => {
    const extensionsDir = path.join(tempDir, "extensions");
    const siblingDir = path.join(extensionsDir, "other-plugin");
    const siblingFile = path.join(siblingDir, "important.txt");
    const symlinkToExtensions = path.join(tempDir, "extensions-link");
    await fs.mkdir(siblingDir, { recursive: true });
    await fs.writeFile(siblingFile, "preserve me\n");
    await fs.symlink(extensionsDir, symlinkToExtensions, "dir");

    for (const badInstallPath of [
      extensionsDir,
      `${extensionsDir}${path.sep}.`,
      symlinkToExtensions,
    ]) {
      const result = await uninstallPlugin({
        config: createSingleNpmInstallConfig(badInstallPath),
        pluginId: "my-plugin",
        deleteFiles: true,
        extensionsDir,
      });

      expectSuccessfulUninstallActions(result, { directory: false });
      await expectPathAccessState(extensionsDir, "exists");
      await expectPathAccessState(siblingFile, "exists");
    }
  });

  it("keeps the shared root out of the recorded managed path fallback", () => {
    const pluginId = "extensions";
    const extensionsDir = path.join(tempDir, "extensions", "extensions");
    const plan = planTestUninstall({
      config: createPluginConfig({
        installs: { [pluginId]: createNpmInstallRecord(pluginId, extensionsDir) },
      }),
      pluginId,
      extensionsDir,
    });

    expect(plan).toMatchObject({
      ok: true,
      directoryRemoval: { target: path.join(extensionsDir, pluginId) },
    });
  });

  it("deletes managed ClawHub install directories", async () => {
    const installPath = resolvePluginInstallDir("clawpack-demo", stateExtensionsDir);
    await writePluginDir(installPath, "// clawhub plugin");

    const result = await uninstallPlugin({
      config: createPluginConfig({
        entries: createSinglePluginEntries("clawpack-demo"),
        installs: {
          "clawpack-demo": {
            source: "clawhub",
            spec: "clawhub:clawpack-demo@2026.5.1-beta.2",
            installPath,
            clawhubUrl: "https://clawhub.ai",
            clawhubPackage: "clawpack-demo",
            clawhubFamily: "code-plugin",
            clawhubChannel: "official",
            artifactKind: "npm-pack",
            artifactFormat: "tgz",
            npmIntegrity: "sha512-clawpack",
            npmShasum: "1".repeat(40),
            npmTarballName: "clawpack-demo-2026.5.1-beta.2.tgz",
            clawpackSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            clawpackSpecVersion: 1,
            clawpackManifestSha256:
              "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            clawpackSize: 4096,
          },
        },
      }),
      pluginId: "clawpack-demo",
      deleteFiles: true,
      extensionsDir: stateExtensionsDir,
    });

    expectSuccessfulUninstallActions(result, {
      directory: true,
    });
    await expectPathAccessState(installPath, "missing");
  });

  it.each([
    {
      name: "deletes managed git install repos outside the extensions directory",
      keepSibling: false,
    },
    {
      name: "keeps non-empty managed git install parents after deleting the repo",
      keepSibling: true,
    },
  ])("$name", async ({ keepSibling }) => {
    const installParent = path.join(stateDir, "git", "git-abc123");
    const installPath = path.join(installParent, "repo");
    const siblingPath = path.join(installParent, "keep.txt");
    await writePluginDir(installPath, "// git plugin");
    if (keepSibling) {
      await fs.writeFile(siblingPath, "keep");
    }

    const result = await uninstallPlugin({
      config: createGitInstallConfig(installPath),
      pluginId: "my-plugin",
      deleteFiles: true,
      extensionsDir: stateExtensionsDir,
    });

    expectSuccessfulUninstallActions(result, { directory: true });
    await expectPathAccessState(installPath, "missing");
    await expectPathAccessState(
      keepSibling ? siblingPath : installParent,
      keepSibling ? "exists" : "missing",
    );
  });

  it("does not delete symlinked git install targets that resolve outside the managed git root", async () => {
    const linkParentDir = path.join(stateDir, "git", "git-abc123");
    const installPath = path.join(linkParentDir, "repo");
    const outsideDir = path.join(tempDir, "outside");
    await fs.mkdir(linkParentDir, { recursive: true });
    await writePluginDir(outsideDir, "// keep me");
    await fs.symlink(outsideDir, installPath, "dir");

    const result = await uninstallPlugin({
      config: createGitInstallConfig(installPath),
      pluginId: "my-plugin",
      deleteFiles: true,
      extensionsDir: stateExtensionsDir,
    });

    expectSuccessfulUninstallActions(result, {
      directory: false,
    });
    await fs.access(outsideDir);
    const linkStat = await fs.lstat(installPath);
    expect(linkStat.isSymbolicLink()).toBe(true);
  });
});
