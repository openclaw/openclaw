import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { loggingState } from "../logging/state.js";
import { readPluginDoctorContracts } from "./doctor-contract-registry.js";
import { clearPluginDoctorContractRegistryCache } from "./doctor-contract-registry.test-fixtures.js";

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

  setLoggerOverride({ level: "silent", consoleLevel: "warn", consoleStyle: "json" });
  const consoleSink = loggingState.rawConsole ?? console;
  const warnSpy = vi.spyOn(consoleSink, "warn").mockImplementation(() => undefined);
  try {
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
    const warnings = warnSpy.mock.calls.flatMap(([value]) => {
      const text = String(value).trim();
      if (!text) {
        return [];
      }
      try {
        const record: unknown = JSON.parse(text);
        if (
          typeof record === "object" &&
          record !== null &&
          "level" in record &&
          "subsystem" in record &&
          "message" in record &&
          record.level === "warn" &&
          record.subsystem === "plugins/doctor-contracts" &&
          typeof record.message === "string"
        ) {
          return [record.message];
        }
      } catch {}
      return [];
    });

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
  } finally {
    warnSpy.mockRestore();
    setLoggerOverride(null);
    resetLogger();
  }
});
