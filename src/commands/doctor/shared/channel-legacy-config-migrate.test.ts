import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "../../../test-utils/prepare-compiled-subprocesses.js";
import type { OpenClawConfig } from "../../../config/types.js";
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

beforeAll(async () => {
  // Commands runs on the shared non-isolated worker, so reload after installing
  // this file's mock to avoid inheriting a cached real registry import.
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
});
