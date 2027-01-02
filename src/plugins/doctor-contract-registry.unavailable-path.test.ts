import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withUninspectedPluginWarningScope } from "./discovery-availability.js";
import { readPluginDoctorContracts } from "./doctor-contract-registry.js";
import {
  captureDoctorContractWarningsAsync,
  clearPluginDoctorContractRegistryCache,
} from "./doctor-contract-registry.test-fixtures.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
beforeEach(clearPluginDoctorContractRegistryCache);
afterEach(clearPluginDoctorContractRegistryCache);

it.each([false, true])(
  "preserves uninspected config before a known plugin migration when another path is unavailable=%s",
  async (unavailable) => {
    const stateDir = tempDirs.make("openclaw-doctor-unavailable-path-");
    const pluginRoot = path.join(stateDir, "known-plugin");
    fs.mkdirSync(pluginRoot);
    fs.writeFileSync(
      path.join(pluginRoot, "openclaw.plugin.json"),
      JSON.stringify({
        id: "known-plugin",
        configSchema: {},
        doctorContract: { configRepair: true },
      }),
    );
    fs.writeFileSync(path.join(pluginRoot, "index.cjs"), "module.exports = {};\n");
    fs.writeFileSync(
      path.join(pluginRoot, "doctor-contract-api.cjs"),
      `module.exports = {
  normalizeCompatibilityConfig({ cfg }) {
    const next = structuredClone(cfg);
    delete next.plugins.entries["known-plugin"].config.authored;
    return { config: next, changes: ["Removed the legacy plugin setting."] };
  },
};\n`,
    );
    const config: OpenClawConfig = {
      plugins: {
        load: {
          paths: [...(unavailable ? [path.join(stateDir, "missing-override")] : []), pluginRoot],
        },
        entries: { "known-plugin": { enabled: true, config: { authored: "preserve me" } } },
      },
    };
    const configPath = path.join(stateDir, "openclaw.json");
    const rawConfig = JSON.stringify(config, null, 2) + "\n";
    fs.writeFileSync(configPath, rawConfig);
    const contracts = await readPluginDoctorContracts({
      surface: "configRepair",
      config,
      env: {
        ...process.env,
        HOME: stateDir,
        OPENCLAW_HOME: stateDir,
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      },
    });
    const result = contracts.applyCompatibilityMigrations(config);

    if (unavailable) {
      expect(result).toEqual({ config, changes: [] });
      expect(JSON.stringify(result.config, null, 2) + "\n").toBe(rawConfig);
    } else {
      expect(result.changes).toEqual(["Removed the legacy plugin setting."]);
      expect(result.config.plugins?.entries?.["known-plugin"]?.config).toEqual({});
    }
  },
);

it("warns once per distinct missing load path and preserves skippedForDiscovery", async () => {
  const stateDir = tempDirs.make("openclaw-doctor-multi-unavailable-path-");
  const missingFirst = path.join(stateDir, "missing-first");
  const missingSecond = path.join(stateDir, "missing-second");
  const config: OpenClawConfig = {
    plugins: {
      load: {
        paths: [missingFirst, missingSecond, missingFirst],
      },
      entries: { "known-plugin": { enabled: true, config: { authored: "preserve me" } } },
    },
  };
  const configPath = path.join(stateDir, "openclaw.json");
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

  const { result: contracts, warnings } = await captureDoctorContractWarningsAsync(() =>
    readPluginDoctorContracts({
      surface: "configRepair",
      config,
      env: {
        ...process.env,
        HOME: stateDir,
        OPENCLAW_HOME: stateDir,
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      },
    }),
  );

  expect(contracts.skippedForDiscovery).toEqual(
    expect.objectContaining({
      code: "configured-plugin-path-unavailable",
      configDisposition: "preserve",
      source: missingFirst,
    }),
  );
  expect(warnings).toEqual([
    `Configured plugin load path is unavailable: ${missingFirst}. Uninspected plugin configuration is preserved. Restore access to the path, then run \`openclaw doctor --fix\`.`,
    `Configured plugin load path is unavailable: ${missingSecond}. Uninspected plugin configuration is preserved. Restore access to the path, then run \`openclaw doctor --fix\`.`,
  ]);
  expect(contracts.applyCompatibilityMigrations(config)).toEqual({ config, changes: [] });
});

it("preserves distinct incompatible plugin API diagnostics that share a message and deduplicates within a scope", async () => {
  const stateDir = tempDirs.make("openclaw-doctor-shared-message-");
  const pluginDirA = path.join(stateDir, "plugin-a");
  const pluginDirB = path.join(stateDir, "plugin-b");
  for (const [dir, id] of [
    [pluginDirA, "compat-a"],
    [pluginDirB, "compat-b"],
  ] as const) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: `@fixture/${id}`,
        version: "1.0.0",
        openclaw: {
          extensions: ["./index.js"],
          compat: { pluginApi: ">=9999.0.0" },
        },
      }),
    );
    fs.writeFileSync(
      path.join(dir, "openclaw.plugin.json"),
      JSON.stringify({ id, configSchema: { type: "object" } }),
    );
    fs.writeFileSync(path.join(dir, "index.js"), "export default {};\n");
  }
  const config: OpenClawConfig = {
    plugins: {
      load: { paths: [pluginDirA, pluginDirB] },
      entries: { "compat-a": { enabled: true, config: { keep: true } } },
    },
  };
  const configPath = path.join(stateDir, "openclaw.json");
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const env = {
    ...process.env,
    HOME: stateDir,
    OPENCLAW_HOME: stateDir,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: configPath,
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
    OPENCLAW_COMPATIBILITY_HOST_VERSION: "2026.12.27",
  };
  const expectedBase =
    'plugin requires plugin API >=9999.0.0, but this host is 2026.12.27; skipping discovery (check "openclaw --version", OPENCLAW_COMPATIBILITY_HOST_VERSION, or run "openclaw doctor")';

  const { result: contracts, warnings } = await captureDoctorContractWarningsAsync(() =>
    withUninspectedPluginWarningScope(async () => {
      const first = await readPluginDoctorContracts({ surface: "configRepair", config, env });
      await readPluginDoctorContracts({ surface: "configRepair", config, env });
      return first;
    }),
  );

  expect(contracts.skippedForDiscovery).toEqual(
    expect.objectContaining({
      configDisposition: "preserve",
      source: path.join(pluginDirA, "package.json"),
    }),
  );
  expect(warnings).toEqual([
    `${expectedBase} (${path.join(pluginDirA, "package.json")})`,
    `${expectedBase} (${path.join(pluginDirB, "package.json")})`,
  ]);
});
