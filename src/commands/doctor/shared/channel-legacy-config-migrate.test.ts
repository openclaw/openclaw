import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import "../../../test-utils/prepare-compiled-subprocesses.js";
import type { OpenClawConfig } from "../../../config/types.js";
import { resetLogger, setLoggerOverride } from "../../../logging/logger.js";
import { loggingState } from "../../../logging/state.js";
import type { PluginDoctorConfigContracts } from "../../../plugins/doctor-contract-registry.js";
import { createPluginDoctorConfigContractsFixture } from "../../../plugins/doctor-contract-registry.test-fixtures.js";
import type * as ChannelLegacyMigrate from "./channel-legacy-config-migrate.js";

const applyPreparedCompatibility = vi.hoisted(() =>
  vi.fn<PluginDoctorConfigContracts["applyCompatibilityMigrations"]>(),
);
const contracts = createPluginDoctorConfigContractsFixture({
  applyCompatibilityMigrations: applyPreparedCompatibility,
});
const loadBundledChannelDoctorContractApi = vi.hoisted(() => vi.fn());
const getBootstrapChannelPlugin = vi.hoisted(() => vi.fn());

// mock-isolation: Supply migration contracts without activating channel runtimes.
vi.mock("../../../channels/plugins/doctor-contract-api.js", () => ({
  loadBundledChannelDoctorContractApi,
}));

// mock-isolation: The fixture owns bootstrap lookup; no runtime plugin registry is loaded.
vi.mock("../../../channels/plugins/bootstrap-registry.js", () => ({ getBootstrapChannelPlugin }));

let applyChannelDoctorCompatibilityMigrations: typeof ChannelLegacyMigrate.applyChannelDoctorCompatibilityMigrations;
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function captureDoctorContractWarnings<T>(run: () => T): { result: T; warnings: string[] } {
  setLoggerOverride({ level: "silent", consoleLevel: "warn", consoleStyle: "json" });
  const consoleSink = loggingState.rawConsole ?? console;
  const warnSpy = vi.spyOn(consoleSink, "warn").mockImplementation(() => undefined);
  try {
    const result = run();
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
    return { result, warnings };
  } finally {
    warnSpy.mockRestore();
    setLoggerOverride(null);
    resetLogger();
  }
}

beforeAll(async () => {
  vi.resetModules();
  ({ applyChannelDoctorCompatibilityMigrations } =
    await import("./channel-legacy-config-migrate.js"));
});

beforeEach(() => {
  applyPreparedCompatibility.mockReset().mockImplementation((config) => ({ config, changes: [] }));
  loadBundledChannelDoctorContractApi.mockReset();
  getBootstrapChannelPlugin.mockReset();
});

describe("bundled channel legacy config migrations", () => {
  it("does not treat channel metadata or blank ids as channel plugins", () => {
    applyChannelDoctorCompatibilityMigrations(
      {
        channels: { defaults: {}, modelByChannel: { discord: "openai/gpt-5.6-luna" }, " ": {} },
      },
      { pluginCompatibility: contracts },
    );

    expect(loadBundledChannelDoctorContractApi).not.toHaveBeenCalled();
    expect(getBootstrapChannelPlugin).not.toHaveBeenCalled();
  });

  it("only renames heartbeat blocks that use the common visibility shape", () => {
    loadBundledChannelDoctorContractApi.mockReturnValue({
      normalizeCompatibilityConfig: ({ cfg }: { cfg: OpenClawConfig }) => ({
        config: cfg,
        changes: [],
      }),
    });

    const customHeartbeat = {
      heartbeat: { visibility: "hidden", intervalMs: 1000 },
      accounts: { work: { heartbeat: { visibility: "visible" } }, empty: { heartbeat: {} } },
    };
    const result = applyChannelDoctorCompatibilityMigrations(
      {
        channels: {
          feishu: structuredClone(customHeartbeat),
          slack: {
            heartbeat: { showOk: true },
            accounts: { work: { heartbeat: { showAlerts: false } } },
          },
        },
      },
      { pluginCompatibility: contracts },
    );

    expect(result.next.channels).toEqual({
      feishu: customHeartbeat,
      slack: {
        heartbeatVisibility: { showOk: true },
        accounts: { work: { heartbeatVisibility: { showAlerts: false } } },
      },
    });
  });

  it.each([false, true])(
    "prefers bundled channel doctor contracts (pluginContracts=%s)",
    (pluginContracts) => {
      loadBundledChannelDoctorContractApi.mockImplementation((channelId: string) =>
        channelId === "slack"
          ? {
              normalizeCompatibilityConfig: ({ cfg }: { cfg: OpenClawConfig }) => ({
                config: {
                  channels: {
                    slack: { ...cfg.channels?.slack, normalizedByBundledContract: true },
                  },
                },
                changes: ["Normalized channels.slack via bundled doctor contract."],
              }),
            }
          : undefined,
      );

      const result = applyChannelDoctorCompatibilityMigrations(
        { channels: { slack: { streaming: true } } },
        pluginContracts ? { pluginCompatibility: contracts } : { pluginContracts: false },
      );
      expect(loadBundledChannelDoctorContractApi).toHaveBeenCalledWith("slack");
      expect(result.next).toHaveProperty("channels.slack", {
        streaming: true,
        normalizedByBundledContract: true,
      });
      expect(result.changes).toEqual(["Normalized channels.slack via bundled doctor contract."]);
    },
  );

  it("applies prepared repairs after bundled normalizers without changing the input", () => {
    loadBundledChannelDoctorContractApi.mockReturnValue({
      normalizeCompatibilityConfig: ({ cfg }: { cfg: OpenClawConfig }) => ({
        config: { ...cfg, gateway: { ...cfg.gateway, port: 20000 } },
        changes: ["bundled repair"],
      }),
    });
    applyPreparedCompatibility.mockImplementation((config) => ({
      config: {
        ...config,
        gateway: {
          ...config.gateway,
          bind: config.gateway?.port === 20000 ? "loopback" : "auto",
        },
      },
      changes: ["prepared repair"],
    }));
    const config = { gateway: { port: 19000 }, channels: { slack: { streaming: true } } };

    expect(
      applyChannelDoctorCompatibilityMigrations(config, {
        pluginCompatibility: contracts,
      }),
    ).toEqual({
      next: {
        gateway: { port: 20000, bind: "loopback" },
        channels: { slack: { streaming: true } },
      },
      changes: ["bundled repair", "prepared repair"],
    });
    expect(config).toEqual({
      gateway: { port: 19000 },
      channels: { slack: { streaming: true } },
    });
  });

  it("skips duplicate discovery and warning when pluginCompatibility already recorded skippedForDiscovery", () => {
    const dir = tempDirs.make("openclaw-channel-legacy-skipped-");
    const missingPath = path.join(dir, "missing-plugin");
    const skippedContracts = createPluginDoctorConfigContractsFixture({
      skippedForDiscovery: {
        level: "warn",
        code: "configured-plugin-path-unavailable",
        configDisposition: "preserve",
        source: missingPath,
        message: `Configured plugin load path is unavailable: ${missingPath}. Uninspected plugin configuration is preserved. Restore access to the path, then run \`openclaw doctor --fix\`.`,
      },
    });
    const config = {
      plugins: { load: { paths: [missingPath] } },
      channels: { slack: { heartbeat: { showOk: true } } },
    };

    const { result, warnings } = captureDoctorContractWarnings(() =>
      applyChannelDoctorCompatibilityMigrations(config, {
        pluginCompatibility: skippedContracts,
      }),
    );

    expect(warnings).toEqual([]);
    expect(result).toEqual({ next: config, changes: [] });
  });

  it("warns once per distinct missing load path when pluginContracts is disabled", () => {
    const dir = tempDirs.make("openclaw-channel-legacy-missing-");
    const missingFirst = path.join(dir, "missing-one");
    const missingSecond = path.join(dir, "missing-two");
    const config = {
      plugins: { load: { paths: [missingFirst, missingSecond] } },
      channels: { slack: { heartbeat: { showOk: true } } },
    };

    const { result, warnings } = captureDoctorContractWarnings(() =>
      applyChannelDoctorCompatibilityMigrations(config, { pluginContracts: false }),
    );

    expect(warnings).toEqual([
      `Configured plugin load path is unavailable: ${missingFirst}. Uninspected plugin configuration is preserved. Restore access to the path, then run \`openclaw doctor --fix\`.`,
      `Configured plugin load path is unavailable: ${missingSecond}. Uninspected plugin configuration is preserved. Restore access to the path, then run \`openclaw doctor --fix\`.`,
    ]);
    expect(result).toEqual({ next: config, changes: [] });
  });
});
