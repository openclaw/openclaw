import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { clearPluginMetadataLifecycleCaches } from "./plugin-metadata-lifecycle.js";
import { refreshPluginRegistry } from "./plugin-registry-refresh.js";
import { buildPluginRegistrySnapshotReport } from "./status-snapshot.js";
import { buildPluginCompatibilityNotices } from "./status.js";
import { createColdPluginHermeticEnv } from "./test-helpers/cold-plugin-fixtures.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(clearPluginMetadataLifecycleCaches);

const id = "tool-policy";
const enabled = { entries: { [id]: { enabled: true } } };

function createFixture(manifest: Record<string, unknown> | undefined, pluginId = id) {
  const root = tempDirs.make("openclaw-standalone-startup-diagnostic-");
  const source = path.join(root, `${pluginId}.cjs`);
  writeFileSync(source, `module.exports = { id: "${pluginId}", register() {} };`);
  if (manifest) {
    writeFileSync(
      path.join(root, "openclaw.plugin.json"),
      JSON.stringify({ id: pluginId, configSchema: { type: "object" }, ...manifest }),
    );
  }
  const env = {
    ...createColdPluginHermeticEnv(root),
    OPENCLAW_STATE_DIR: path.join(root, "state"),
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
  };
  return { root, source, env };
}

function startupWarnings(config: OpenClawConfig, env: NodeJS.ProcessEnv) {
  return buildPluginRegistrySnapshotReport({ config, env }).diagnostics.filter(
    ({ code }) => code === "implicit-startup-lost",
  );
}

describe("standalone plugin file startup warning", () => {
  it.each<{
    name: string;
    manifest?: Record<string, unknown>;
    plugins?: OpenClawConfig["plugins"];
    config?: OpenClawConfig;
    directory?: boolean;
    envVars?: Record<string, string>;
    warns: "warn" | "info" | false;
  }>([
    { name: "an enabled entry", manifest: {}, warns: "warn" },
    { name: "an allowlist entry", manifest: {}, plugins: { allow: [id] }, warns: "warn" },
    {
      name: "only a command trigger",
      manifest: { activation: { onCommands: ["policy-check"] } },
      warns: "warn",
    },
    {
      name: "a declared tool that is unavailable",
      manifest: {
        contracts: { tools: ["policy_check"] },
        toolMetadata: {
          policy_check: {
            configSignals: [{ rootPath: "plugins.entries.absent", required: ["config"] }],
          },
        },
      },
      warns: "warn",
    },
    {
      name: "a declared tool whose stored sign-in is unknown",
      manifest: {
        contracts: { tools: ["policy_check"] },
        toolMetadata: { policy_check: { authProviders: ["policy-auth"] } },
      },
      warns: "info",
    },
    {
      name: "a declared tool whose sign-in is in the config",
      manifest: {
        contracts: { tools: ["policy_check"] },
        toolMetadata: { policy_check: { authProviders: ["policy-auth"] } },
      },
      config: {
        auth: { profiles: { "policy-auth:default": { provider: "policy-auth", mode: "api_key" } } },
      },
      warns: false,
    },
    {
      name: "a channel set up only through the environment",
      manifest: { channels: ["clickclack"] },
      plugins: { allow: [id] },
      envVars: { CLICKCLACK_BOT_TOKEN: "synthetic" },
      warns: "info",
    },
    {
      name: "only a legacy ID allowlisted, which the loader rejects",
      manifest: { legacyPluginIds: ["old-tool-policy"] },
      plugins: { allow: ["old-tool-policy"] },
      warns: false,
    },
    {
      name: "a worker provider the Gateway may have saved",
      manifest: { contracts: { workerProviders: ["policy-worker"] } },
      warns: "info",
    },
    { name: "no manifest", warns: false },
    { name: "onStartup true", manifest: { activation: { onStartup: true } }, warns: false },
    { name: "onStartup false", manifest: { activation: { onStartup: false } }, warns: false },
    {
      name: "a disabled entry",
      manifest: {},
      plugins: { entries: { [id]: { enabled: false } } },
      warns: false,
    },
    { name: "a load path only", manifest: {}, plugins: {}, warns: false },
    { name: "its directory as load path", manifest: {}, directory: true, warns: false },
    {
      name: "an available declared tool",
      manifest: { contracts: { tools: ["policy_check"] } },
      warns: false,
    },
    {
      name: "declared hooks",
      manifest: { activation: { onCapabilities: ["hook"] } },
      warns: false,
    },
    {
      name: "a hook policy in its entry",
      manifest: {},
      plugins: { entries: { [id]: { enabled: true, hooks: { allowConversationAccess: true } } } },
      warns: false,
    },
    {
      name: "a matching config path",
      manifest: { activation: { onConfigPaths: ["browser"] } },
      config: { browser: { enabled: true } },
      warns: false,
    },
    {
      name: "an allowlisted owner of a configured channel",
      manifest: { channels: ["policy-chat"] },
      plugins: { allow: [id] },
      config: { channels: { "policy-chat": { enabled: true } } },
      warns: false,
    },
    {
      name: "the memory kind while the memory slot is off",
      manifest: { kind: "memory" },
      warns: false,
    },
    {
      name: "the selected context engine",
      manifest: { kind: "context-engine", contextEngineIds: ["policy-engine"] },
      plugins: { ...enabled, slots: { contextEngine: "policy-engine" } },
      warns: false,
    },
  ])("with $name: $warns", ({ manifest, plugins = enabled, config, directory, envVars, warns }) => {
    const { root, source, env } = createFixture(manifest);
    const warnings = startupWarnings(
      {
        ...config,
        plugins: {
          ...plugins,
          slots: { memory: "none", ...plugins.slots },
          load: { paths: [directory ? root : source] },
        },
      },
      { ...env, ...envVars },
    );
    expect(warnings).toEqual(
      warns
        ? [
            expect.objectContaining({
              level: warns,
              pluginId: id,
              message: expect.stringContaining("its manifest leaves out activation.onStartup"),
            }),
          ]
        : [],
    );
  });

  it("is not read as use of a removed API when the plugin ID contains its name", () => {
    const pluginId = "sessionFile";
    const { source, env } = createFixture({}, pluginId);
    const config = {
      plugins: {
        entries: { [pluginId]: { enabled: true } },
        slots: { memory: "none" },
        load: { paths: [source] },
      },
    };
    const report = buildPluginRegistrySnapshotReport({ config, env });
    expect(report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "implicit-startup-lost", pluginId }),
    );
    expect(buildPluginCompatibilityNotices({ report, config, env })).toEqual([]);
  });

  it("clears after the file leaves the config while the saved registry and files remain", async () => {
    const { source, env } = createFixture({});
    const plugins = { ...enabled, slots: { memory: "none" } };
    const configured = { plugins: { ...plugins, load: { paths: [source] } } };
    const saved = await refreshPluginRegistry({ config: configured, env, reason: "manual" });
    expect(saved.plugins.map((plugin) => plugin.pluginId)).toContain(id);
    expect(startupWarnings(configured, env)).toHaveLength(1);

    clearPluginMetadataLifecycleCaches();
    expect(startupWarnings({ plugins }, env)).toEqual([]);
  });
});
