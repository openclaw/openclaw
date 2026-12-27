import { expect, it, vi } from "vitest";
import { applyPluginAutoEnableAsync } from "../config/plugin-auto-enable.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import {
  resolveGatewayStartupPluginActivationConfig,
  resolveGatewayReloadPluginActivationCandidate,
} from "./plugin-activation-runtime-config.js";

// mock-isolation: Test config assembly with a controlled auto-enable result, without plugin discovery.
vi.mock("../config/plugin-auto-enable.js", () => ({ applyPluginAutoEnableAsync: vi.fn() }));

const applyPluginAutoEnableMock = vi.mocked(applyPluginAutoEnableAsync);
const autoEnable = (config: OpenClawConfig) =>
  applyPluginAutoEnableMock.mockResolvedValue({ config, changes: [], autoEnabledReasons: {} });

it.each([true, false])(
  "merges source enablement (%s) without replacing runtime config",
  async (enabled) => {
    const runtimeConfig: OpenClawConfig = {
      channels: { telegram: { enabled: !enabled, botToken: "runtime-token" } },
      plugins: {
        allow: ["keep", "memory-core"],
        entries: {
          keep: { enabled: true, config: { runtimeOnly: 1 } },
          runtimeOnly: { enabled: true },
        },
      },
    };
    const sourceConfig: OpenClawConfig = {
      plugins: { allow: ["keep"], entries: { keep: { enabled: true } } },
    };
    const metadataSnapshot = createPluginMetadataSnapshotFixture();
    autoEnable({
      channels: { telegram: { enabled, botToken: "stale-source-token" } },
      plugins: { allow: ["keep"], entries: { keep: { enabled }, added: { enabled: true } } },
    });

    const result = await resolveGatewayStartupPluginActivationConfig({
      runtimeConfig,
      activationSourceConfig: sourceConfig,
      env: {},
      metadataSnapshot,
      ambientEnvTriggers: "suppress",
    });

    expect(applyPluginAutoEnableMock).toHaveBeenCalledWith(
      expect.objectContaining({
        config: sourceConfig,
        manifestRegistry: metadataSnapshot.manifestRegistry,
        discovery: metadataSnapshot.discovery,
        ambientEnvTriggers: "suppress",
      }),
    );
    expect(result).toEqual({
      channels: { telegram: { enabled, botToken: "runtime-token" } },
      plugins: {
        allow: ["keep"],
        entries: {
          keep: { enabled, config: { runtimeOnly: 1 } },
          runtimeOnly: { enabled: true },
          added: { enabled: true },
        },
      },
    });
  },
);

it("retains implicit provider and channel activation on a logging-only reload", async () => {
  const sourceConfig: OpenClawConfig = { logging: { level: "debug" } };
  const autoEnabledConfig: OpenClawConfig = {
    ...sourceConfig,
    channels: { telegram: { enabled: true } },
    plugins: {
      allow: ["openai", "telegram"],
      entries: { openai: { enabled: true }, telegram: { enabled: true } },
    },
  };
  autoEnable(autoEnabledConfig);

  const result = await resolveGatewayReloadPluginActivationCandidate({ sourceConfig, env: {} });

  expect(applyPluginAutoEnableMock).toHaveBeenCalledWith(
    expect.objectContaining({ config: sourceConfig }),
  );
  expect(result.plugins).toEqual(autoEnabledConfig.plugins);
  expect(result.channels?.telegram?.enabled).toBe(true);
});
