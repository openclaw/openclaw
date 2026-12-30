import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { seedMacNodeWorkerProofState } from "../../scripts/lib/mac-node-worker-proof-state.mjs";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  getRuntimeConfig,
  readConfigFileSnapshot,
  resetConfigRuntimeState,
} from "../config/config.js";
import { resetNodeHostPluginRegistry } from "../node-host/plugin-node-host.test-support.js";
import { prepareNodeHostRuntime } from "../node-host/runtime.js";
import { ensureNodeHostStateReady } from "../node-host/startup-state-readiness.js";
import {
  cleanupPluginLoaderFixturesForTest,
  resetPluginLoaderTestStateForTest,
  writePlugin,
} from "../plugins/loader.test-fixtures.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  initializeNativeOpenClawStateDatabase,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { captureEnv } from "../test-utils/env.js";
import { ensureCliExecutionBootstrap } from "./command-execution-startup.js";
import { resolveCliStartupPolicy } from "./command-startup-policy.js";
import { testApi as configGuardTestApi } from "./program/config-guard.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const pathEnv = captureEnv(["PATH", "OPENCLAW_PATH_BOOTSTRAPPED"]);
const enabledSchema = {
  type: "object",
  additionalProperties: false,
  properties: { enabled: { type: "boolean" } },
};
const writeJson = (file: string, value: unknown) => fs.writeFileSync(file, JSON.stringify(value));
const readFiles = (...files: string[]) => files.map((file) => fs.readFileSync(file));
afterAll(cleanupPluginLoaderFixturesForTest);
beforeEach(() => {
  resetConfigRuntimeState();
  configGuardTestApi.resetConfigGuardStateForTests();
});
afterEach(async () => {
  try {
    await closeOpenClawStateDatabaseAsync();
  } finally {
    pathEnv.restore();
    resetConfigRuntimeState();
    resetNodeHostPluginRegistry();
    resetPluginLoaderTestStateForTest();
    clearPluginMetadataLifecycleCaches();
    closeOpenClawStateDatabaseForTest();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

function fixture() {
  const root = fs.realpathSync(tempDirs.make("openclaw-worker-bootstrap-"));
  const stateDir = path.join(root, "state");
  const configPath = path.join(root, "openclaw.json");
  for (const [key, value] of Object.entries({
    HOME: root,
    USERPROFILE: root,
    OPENCLAW_HOME: root,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: configPath,
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
  })) {
    vi.stubEnv(key, value);
  }
  const nodePlugin = writePlugin({
    id: "fixture-node",
    configSchema: { ...enabledSchema, required: ["enabled"] },
    body: `module.exports = {
      id: "fixture-node",
      nodeHostCommands: [{ command: "fixture.inspect", cap: "fixture", handle: async () => "ok" }],
      register() {},
    };`,
  });
  const channelPlugin = writePlugin({
    id: "fixture-channel",
    body: "module.exports = { id: 'fixture-channel', register() {} };",
  });
  const manifestPath = path.join(channelPlugin.dir, "openclaw.plugin.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  writeJson(manifestPath, {
    ...manifest,
    channels: ["fixture-channel"],
    channelConfigs: { "fixture-channel": { schema: enabledSchema } },
  });
  const config = {
    channels: { "fixture-channel": { enabled: true, futureOption: true } },
    plugins: {
      allow: [nodePlugin.id, channelPlugin.id],
      load: { paths: [nodePlugin.file, channelPlugin.file] },
      entries: { [nodePlugin.id]: { enabled: true, config: { enabled: true } } },
    },
    nodeHost: {
      skills: { enabled: false },
      workerRuns: { enabled: false },
      mcp: { servers: { fixture: { enabled: false, command: "fixture-mcp" } } },
    },
  };
  writeJson(configPath, config);
  return {
    root,
    databasePath: path.join(stateDir, "state", "openclaw.sqlite"),
    configPath,
    config,
  };
}

async function bootstrap(commandPath = ["node", "worker"]) {
  const error = vi.fn();
  await ensureCliExecutionBootstrap({
    commandPath,
    startupPolicy: resolveCliStartupPolicy({ commandPath, jsonOutputMode: false }),
    runtime: {
      log: vi.fn(),
      error,
      exit: (code) => {
        throw new Error(`exit ${code}: ${error.mock.calls.flat().join("\n")}`);
      },
    },
  });
  return error;
}

describe("private node worker bootstrap", () => {
  it.each(["browser extension install", "approvals native", "exec-approvals native"])(
    "preserves independently owned Gateway state during %s bootstrap",
    async (command) => {
      const { databasePath, configPath, config } = fixture();
      seedMacNodeWorkerProofState(databasePath);
      const filesBefore = readFiles(databasePath, configPath);
      const artifactsBefore = fs.readdirSync(path.dirname(databasePath)).toSorted();

      await bootstrap(command.split(" "));

      expect(getRuntimeConfig().channels?.["fixture-channel"]).toEqual(
        config.channels["fixture-channel"],
      );
      expect(readFiles(databasePath, configPath)).toEqual(filesBefore);
      expect(fs.readdirSync(path.dirname(databasePath)).toSorted()).toEqual(artifactsBefore);
    },
  );

  it.each([
    ["unknown", "CREATE TABLE unrelated (value TEXT)", false],
    [
      "metadata",
      "CREATE TABLE schema_meta (meta_key TEXT); INSERT INTO schema_meta VALUES ('occupied')",
      false,
    ],
    [
      "lease",
      "CREATE TABLE state_leases (owner TEXT); INSERT INTO state_leases VALUES ('occupied')",
      false,
    ],
    ["future", "PRAGMA user_version = 999", true],
    ["corrupt", "", true],
  ] as const)("does not adopt %s state as native bootstrap", (shape, sql, throws) => {
    const { databasePath } = fixture();
    seedMacNodeWorkerProofState(databasePath);
    {
      using db = new DatabaseSync(databasePath);
      if (sql) {
        db.exec(sql);
      }
    }
    if (shape === "corrupt") {
      fs.writeFileSync(databasePath, "not a SQLite database");
    }
    const before = fs.readFileSync(databasePath);
    if (throws) {
      expect(initializeNativeOpenClawStateDatabase).toThrow();
    } else {
      expect(initializeNativeOpenClawStateDatabase()).toBeUndefined();
    }
    expect(fs.readFileSync(databasePath)).toEqual(before);
  });

  it("pins core config and preserves existing Gateway state", async () => {
    const { root, databasePath, configPath, config } = fixture();
    const includePath = path.join(root, "channels.json");
    writeJson(includePath, config.channels);
    writeJson(configPath, { ...config, channels: { $include: "channels.json" } });
    openOpenClawStateDatabase();
    closeOpenClawStateDatabaseForTest();
    const filesBefore = readFiles(configPath, includePath, databasePath);

    expect(await readConfigFileSnapshot({ observe: false })).toMatchObject({
      valid: false,
      issues: expect.arrayContaining([
        expect.objectContaining({
          path: "channels.fixture-channel",
          message: expect.stringContaining("futureOption"),
        }),
      ]),
    });
    await bootstrap();
    const pinned = getRuntimeConfig();
    expect(pinned.nodeHost).toEqual(config.nodeHost);
    expect(pinned.channels).toMatchObject(config.channels);
    closeOpenClawStateDatabaseForTest();
    const allocateSnapshot = vi.spyOn(fs, "mkdtempSync").mockImplementation(() => {
      throw Object.assign(new Error("snapshot storage is full"), { code: "ENOSPC" });
    });
    initializeNativeOpenClawStateDatabase();
    expect(allocateSnapshot).not.toHaveBeenCalled();
    allocateSnapshot.mockRestore();
    await ensureNodeHostStateReady();
    const prepared = await prepareNodeHostRuntime();
    expect(getRuntimeConfig()).toBe(pinned);
    expect(prepared.manifest.commands).toEqual(
      expect.arrayContaining([
        "fixture.inspect",
        "mcp.tools.call.v1",
        "system.run",
        "system.run.prepare",
      ]),
    );
    await prepared
      .start({
        client: {
          request: async () => {
            throw new Error("unexpected Gateway request");
          },
        },
      })
      .close();
    await closeOpenClawStateDatabaseAsync();
    expect(readFiles(configPath, includePath, databasePath)).toEqual(filesBefore);
  });

  it("rejects invalid node-owned browser settings", async () => {
    const { configPath, config } = fixture();
    writeJson(configPath, { ...config, nodeHost: { browserProxy: { enabled: "invalid" } } });
    await expect(bootstrap()).rejects.toThrow("nodeHost.browserProxy.enabled");
  });

  const retiredConfig = (config: ReturnType<typeof fixture>["config"]) => ({
    ...config,
    gateway: { mode: "remote" },
    agents: { defaults: { compaction: { mode: "safeguard" } } },
    channels: { "fixture-channel": { enabled: true } },
    plugins: {
      ...config.plugins,
      entries: {
        "fixture-node": {
          ...config.plugins.entries["fixture-node"],
          hooks: { allowPromptInjection: false },
        },
      },
    },
  });

  it.each(["worker", "run"])("saves a retired setting's repair for node %s", async (command) => {
    const { configPath, config } = fixture();
    writeJson(configPath, retiredConfig(config));
    const before = readFiles(configPath);

    await bootstrap(["node", command]);

    const saved = readFiles(configPath);
    const parsed = JSON.parse(saved.toString());
    expect(parsed.plugins.entries["fixture-node"].hooks).toEqual({
      allowPromptModification: false,
    });
    expect(parsed.agents?.defaults?.model).toBeUndefined();
    expect(parsed.agents?.defaults?.compaction ?? {}).not.toHaveProperty("mode");
    expect(getRuntimeConfig().gateway?.mode).toBe("remote");
    expect(readFiles(`${configPath}.bak`)).toEqual(before);

    resetConfigRuntimeState();
    configGuardTestApi.resetConfigGuardStateForTests();
    await bootstrap(["node", command]);
    expect(readFiles(configPath)).toEqual(saved);
  });

  it.each(["worker", "run"])("reports a removed cap's warning for node %s", async (command) => {
    const { configPath, config } = fixture();
    writeJson(configPath, {
      ...config,
      gateway: { mode: "remote" },
      channels: { "fixture-channel": { enabled: true } },
      agents: { defaults: { contextTokens: 32000 } },
    });

    const error = await bootstrap(["node", command]);

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("agents.defaults.contextTokens cannot be represented per model"),
    );
    const saved = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(saved.agents?.defaults).not.toHaveProperty("contextTokens");
  });

  it.each([
    ["an unknown setting", { notASetting: true }, "notASetting"],
    [
      "a plugin-invalid channel setting",
      { channels: { "fixture-channel": { enabled: true, futureOption: true } } },
      "allowPromptInjection",
    ],
    [
      "a newer version's file",
      { meta: { lastTouchedVersion: "2099.1.1" } },
      "allowPromptInjection",
    ],
    ["a Gateway's own config", { gateway: { mode: "local" } }, "allowPromptInjection"],
    ["a read-only config", {}, "allowPromptInjection"],
    ["a malformed file", null, "JSON5 parse failed"],
  ])("leaves %s unchanged and reports it", async (name, change, problem) => {
    const { configPath, config } = fixture();
    vi.stubEnv("OPENCLAW_CONFIG_READONLY", name === "a read-only config" ? "1" : "");
    if (change === null) {
      fs.writeFileSync(configPath, "{ broken");
    } else {
      writeJson(configPath, { ...retiredConfig(config), ...change });
    }
    const before = readFiles(configPath);

    for (const command of ["worker", "run"]) {
      await expect(bootstrap(["node", command])).rejects.toThrow(problem);
    }
    expect(readFiles(configPath)).toEqual(before);
    expect(fs.existsSync(`${configPath}.bak`)).toBe(false);
  });

  it.skipIf(process.platform !== "linux")(
    "leaves a single-file mount and its backups unchanged",
    async () => {
      const { configPath, config } = fixture();
      writeJson(configPath, retiredConfig(config));
      fs.writeFileSync(`${configPath}.bak`, "prior-backup");
      const before = readFiles(configPath, `${configPath}.bak`);
      const read = fs.readFileSync;
      vi.spyOn(fs, "readFileSync").mockImplementation(
        (...args: Parameters<typeof fs.readFileSync>) =>
          args[0] === "/proc/self/mountinfo"
            ? `1 0 0:1 / ${configPath} rw - ext4 /dev/synthetic rw\n`
            : read(...args),
      );

      for (const command of ["worker", "run"]) {
        await expect(bootstrap(["node", command])).rejects.toThrow("allowPromptInjection");
      }
      expect(readFiles(configPath, `${configPath}.bak`)).toEqual(before);
      expect(fs.existsSync(`${configPath}.bak.1`)).toBe(false);
    },
  );
});
