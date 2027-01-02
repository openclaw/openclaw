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
const enabled: NonNullable<OpenClawConfig["plugins"]> = { entries: { [id]: { enabled: true } } };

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
    directory?: boolean;
    warns: boolean;
  }>([
    { name: "an enabled entry", manifest: {}, warns: true },
    { name: "an allowlist entry", manifest: {}, plugins: { allow: [id] }, warns: true },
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
      name: "only conversation read permission for hooks",
      manifest: { contracts: { conversationAccess: ["read"] } },
      warns: true,
    },
    {
      name: "a hook policy in its entry, which starts it",
      manifest: {},
      plugins: { entries: { [id]: { enabled: true, hooks: { allowConversationAccess: true } } } },
      warns: false,
    },
    {
      name: "the context engine slot naming it, which starts it",
      manifest: {},
      plugins: { ...enabled, slots: { contextEngine: id } },
      warns: false,
    },
    {
      name: "only a legacy ID allowlisted, which the loader rejects",
      manifest: { legacyPluginIds: ["old-tool-policy"] },
      plugins: { allow: ["old-tool-policy"] },
      warns: false,
    },
    {
      name: "its legacy ID denied, which the startup plan follows",
      manifest: { legacyPluginIds: ["old-tool-policy"] },
      plugins: { ...enabled, deny: ["old-tool-policy"] },
      warns: false,
    },
    {
      name: "its legacy ID disabled, which the startup plan follows",
      manifest: { legacyPluginIds: ["old-tool-policy"] },
      plugins: { allow: [id], entries: { "old-tool-policy": { enabled: false } } },
      warns: false,
    },
    {
      name: "only its legacy ID enabled, which the startup plan follows",
      manifest: { legacyPluginIds: ["old-tool-policy"] },
      plugins: { entries: { "old-tool-policy": { enabled: true } } },
      warns: true,
    },
    {
      name: "both IDs allowlisted",
      manifest: { legacyPluginIds: ["old-tool-policy"] },
      plugins: { allow: [id, "old-tool-policy"] },
      warns: true,
    },
    {
      name: "required config missing, which the loader rejects",
      manifest: {
        configSchema: {
          type: "object",
          required: ["mode"],
          properties: { mode: { type: "string" } },
        },
      },
      warns: false,
    },
    ...[
      { channels: ["policy-chat"] },
      { providers: ["policy-provider"] },
      { cliBackends: ["policy-cli"] },
      { cliCommands: [{ name: "policy", description: "Check policy", hasSubcommands: false }] },
      { commandAliases: [{ name: "policy" }] },
      { providerEndpoints: [{ endpointClass: "policy", hosts: ["policy.example.test"] }] },
      { contracts: { tools: ["policy_check"] } },
      { contracts: { workerProviders: ["policy-worker"] } },
      { activation: { onCapabilities: ["hook"] } },
      { activation: { onConfigPaths: ["browser"] } },
      { kind: "memory" },
      { kind: "context-engine", contextEngineIds: ["policy-engine"] },
      { setup: { providers: [{ id: "policy-provider" }] } },
    ].map((manifest) => ({
      name: `another declared trigger ${JSON.stringify(manifest)}`,
      manifest,
      warns: false,
    })),
  ])("with $name: $warns", ({ manifest, plugins = enabled, directory, warns }) => {
    const { root, source, env } = createFixture(manifest);
    const warnings = startupWarnings(
      {
        plugins: {
          ...plugins,
          slots: { memory: "none", ...plugins.slots },
          load: { paths: [directory ? root : source] },
        },
      },
      env,
    );
    expect(warnings).toEqual(
      warns
        ? [
            expect.objectContaining({
              level: "warn",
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
