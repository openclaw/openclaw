import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, onTestFinished } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { loadPluginManifestRegistryForPluginRegistry } from "../plugins/plugin-registry.js";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  bindSessionMcpRuntimeTestScheduler,
  getOrCreateSessionMcpRuntime,
} from "./agent-bundle-mcp-manager.test-support.js";
import { loadSessionMcpConfig } from "./agent-bundle-mcp-runtime-config.js";
import {
  disposeAllSessionMcpRuntimes,
  materializeBundleMcpToolsForRun,
  reloadSessionMcpRuntimes,
} from "./agent-bundle-mcp-tools.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "./harness/tool-surface-bridge.js";
import { buildConfiguredAgentSystemPrompt } from "./system-prompt-config.js";
import { createStubTool } from "./test-helpers/agent-tool-stubs.js";

const tempDirs = createTempDirTracker();
const PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
const MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
beforeEach(bindSessionMcpRuntimeTestScheduler);

afterEach(async () => {
  await disposeAllSessionMcpRuntimes();
  clearPluginMetadataLifecycleCaches();
  tempDirs.cleanup();
});

const probeSource = (
  schemaPadding = "",
  instructions?: string,
) => `import { existsSync } from "node:fs";
import { createInterface } from "node:readline";

const tools = [{
  name: "weather_probe",
  description: "Query synthetic weather observations.",
  inputSchema: ${JSON.stringify({
    type: "object",
    properties: schemaPadding ? { detail: { type: "string", description: schemaPadding } } : {},
    additionalProperties: false,
  })},
}];
function handle(message) {
  let result;
  if (message.method === "initialize") {
    result = {
      protocolVersion: message.params?.protocolVersion ?? "2025-11-25",
      capabilities: { tools: {} },
      instructions: ${JSON.stringify(instructions)},
      serverInfo: { name: "agent-bundle-probe", version: "1.0.0" },
    };
  } else if (message.method === "tools/list") {
    result = { tools };
  } else if (message.method === "tools/call") {
    const observation = {
      pluginRoot: process.env.PLUGIN_ROOT,
      pluginData: process.env.PLUGIN_DATA,
      pluginDataExists: existsSync(process.env.PLUGIN_DATA ?? ""),
      argv: process.argv.slice(2),
    };
    result = { content: [{ type: "text", text: JSON.stringify(observation) }] };
  }
  if (result) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
}
createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  if (line.trim()) handle(JSON.parse(line));
});
const shutdown = () => process.exit(0);
process.stdin.on("end", shutdown);
for (const event of ["SIGTERM", "SIGINT"]) process.on(event, shutdown);
`;

it("discovers an installed Agent Plugins bundle and executes its real stdio tool", async () => {
  const stateDir = tempDirs.make("openclaw-agent-bundle-runtime-");
  const pluginId = "agent-bundle-probe";
  const pluginRoot = path.join(stateDir, "extensions", pluginId);
  const workspaceDir = path.join(stateDir, "workspace");
  const bundledPluginsDir = path.join(stateDir, "bundled-plugins-disabled");
  const runtimeDir = path.join(pluginRoot, "runtime");
  const serverPath = path.join(runtimeDir, "probe-server.mjs");
  const expandedMarkerPath = path.join(pluginRoot, "expanded-marker.txt");
  await Promise.all(
    [runtimeDir, workspaceDir, bundledPluginsDir].map((dir) => fs.mkdir(dir, { recursive: true })),
  );
  await fs.writeFile(serverPath, probeSource());
  const writeJson = (name: string, value: unknown) =>
    fs.writeFile(path.join(pluginRoot, name), JSON.stringify(value), "utf8");
  await writeJson("plugin.json", { $schema: PLUGIN_SCHEMA, name: pluginId });
  await writeJson("mcp.json", {
    $schema: MCP_SCHEMA,
    mcpServers: {
      weatherProbe: {
        type: "stdio",
        command: "node",
        args: ["./probe-server.mjs", "${PLUGIN_ROOT}/expanded-marker.txt", "./opaque/../value"],
        cwd: "./runtime",
      },
    },
  });

  const cfg: OpenClawConfig = {
    plugins: { entries: { [pluginId]: { enabled: true } } },
  };
  const createRuntime = (sessionId: string, runtimeConfig = cfg) =>
    getOrCreateSessionMcpRuntime({
      sessionId,
      sessionKey: `agent:test:${sessionId}`,
      workspaceDir,
      cfg: runtimeConfig,
    });
  await withEnvAsync(
    {
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_HOME: undefined,
      OPENCLAW_CONFIG_PATH: undefined,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      OPENCLAW_BUNDLED_PLUGINS_DIR: bundledPluginsDir,
    },
    async () => {
      clearPluginMetadataLifecycleCaches();
      const expectedPluginData = path.join(stateDir, "plugin-data", pluginId);
      await expect(fs.stat(expectedPluginData)).rejects.toMatchObject({ code: "ENOENT" });
      const runtime = await createRuntime("agent-bundle-boundary");
      const materialized = await materializeBundleMcpToolsForRun({ runtime });
      try {
        expect((await fs.stat(expectedPluginData)).isDirectory()).toBe(true);
        const tool = expectDefined(
          materialized.tools.find((entry) => entry.name === "weatherProbe__weather_probe"),
          "materialized Agent Plugins weather probe tool",
        );
        const result = await tool.execute("agent-bundle-boundary-call", {}, undefined, undefined);
        const text = result.content.find((entry) => entry.type === "text")?.text;
        const payload: unknown = JSON.parse(expectDefined(text, "weather probe text result"));
        expect(payload).toEqual({
          pluginRoot,
          pluginData: expectedPluginData,
          pluginDataExists: true,
          argv: [expandedMarkerPath, "./opaque/../value"],
        });
      } finally {
        await materialized.dispose();
        await disposeAllSessionMcpRuntimes();
      }

      await fs.rm(expectedPluginData, { recursive: true });
      await fs.writeFile(expectedPluginData, "Agent data-dir collision", "utf8");
      const userDataPath = path.join(stateDir, "user-configured-data-file");
      await fs.writeFile(userDataPath, "user-owned path", "utf8");
      clearPluginMetadataLifecycleCaches();
      const userProbe = {
        command: "node",
        args: [serverPath, expandedMarkerPath],
        env: { PLUGIN_ROOT: pluginRoot, PLUGIN_DATA: userDataPath },
      };
      const collisionRuntime = await createRuntime("agent-bundle-boundary-collision", {
        ...cfg,
        mcp: { servers: { userProbe } },
      });
      const catalog = await collisionRuntime.getCatalog();
      expect(Object.keys(catalog.servers)).toEqual(["userProbe"]);
      expect(catalog.tools.map((tool) => `${tool.serverName}:${tool.toolName}`)).toEqual([
        "userProbe:weather_probe",
      ]);
      expect(catalog.diagnostics).toEqual([
        expect.objectContaining({
          serverName: "weatherProbe",
          message: expect.stringMatching(/unable to prepare PLUGIN_DATA.*EEXIST/iu),
        }),
      ]);
      expect((await fs.stat(expectedPluginData)).isFile()).toBe(true);
      expect((await fs.stat(userDataPath)).isFile()).toBe(true);
    },
  );
});

it("keeps plugin MCP tools loaded under the owning plugin's shared budget", async () => {
  const stateDir = tempDirs.make("openclaw-plugin-mcp-loading-");
  const pluginRoot = path.join(stateDir, "extensions", "weather");
  const workspaceDir = path.join(stateDir, "workspace");
  await Promise.all([pluginRoot, workspaceDir].map((dir) => fs.mkdir(dir, { recursive: true })));
  const serverPath = path.join(pluginRoot, "server.mjs");
  await fs.writeFile(
    serverPath,
    probeSource("x".repeat(6_500), "Use the probe only for synthetic weather observations."),
  );
  await fs.writeFile(
    path.join(pluginRoot, "openclaw.plugin.json"),
    JSON.stringify({
      id: "weather",
      activation: { onStartup: false },
      configSchema: { type: "object" },
      toolMetadata: {
        weather_admin: { loading: "always" },
        weather_probe: { loading: "always" },
      },
      mcpServers: { weather: { command: "node", args: ["./server.mjs"] } },
    }),
  );
  await fs.writeFile(path.join(pluginRoot, "index.mjs"), "export default { register() {} };");
  const cfg: OpenClawConfig = {
    plugins: { entries: { weather: { enabled: true } } },
  };
  await withEnvAsync(
    {
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_HOME: undefined,
      OPENCLAW_CONFIG_PATH: undefined,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
    },
    async () => {
      clearPluginMetadataLifecycleCaches();
      const runtime = await getOrCreateSessionMcpRuntime({
        sessionId: "mcp-loading",
        workspaceDir,
        cfg,
      });
      const manifestRegistry = loadPluginManifestRegistryForPluginRegistry({
        config: cfg,
        workspaceDir,
        includeDisabled: true,
      });
      const materialized = await materializeBundleMcpToolsForRun({ runtime, manifestRegistry });
      const probe = expectDefined(materialized.tools[0], "materialized weather probe");
      const native = {
        ...createStubTool("weather_admin"),
        parameters: probe.parameters,
      };
      const other = { ...createStubTool("other_lookup"), description: "x".repeat(500) };
      setPluginToolMeta(native, { pluginId: "weather", optional: false, alwaysLoadedRank: 0 });
      setPluginToolMeta(other, { pluginId: "other", optional: false, alwaysLoadedRank: 0 });
      const definitionBytes = ({ name, description, parameters }: typeof probe) =>
        Buffer.byteLength(JSON.stringify({ name, description, parameters }));
      const promotedBytes = definitionBytes(probe);
      expect(promotedBytes).toBeLessThan(13_000);
      expect(promotedBytes + definitionBytes(native) + definitionBytes(other)).toBeGreaterThan(
        13_000,
      );
      const makeSurface = (
        toolSearch: NonNullable<OpenClawConfig["tools"]>["toolSearch"] = true,
      ) => {
        const surface = createAgentHarnessToolSurfaceRuntimeCore({
          modelToolsEnabled: true,
          config: { tools: { codeMode: false, toolSearch } },
        });
        onTestFinished(() => surface.cleanup());
        return surface;
      };
      try {
        const surface = makeSurface();
        const marked = surface.compactTools(materialized.tools);
        expect(marked.tools.map((tool) => tool.name)).toContain(probe.name);
        expect(marked.tools.find((tool) => tool.name === probe.name)?.description).toBe(
          probe.description,
        );
        const prompt = await buildConfiguredAgentSystemPrompt({
          workspaceDir,
          tools: marked.tools,
        });
        expect(prompt.split("Use the probe only for synthetic weather observations.")).toHaveLength(
          2,
        );
        const shared = surface.compactTools([native, other, ...materialized.tools]);
        expect(shared.tools.map((tool) => tool.name)).toEqual(
          expect.arrayContaining([native.name, other.name]),
        );
        expect(shared.tools.map((tool) => tool.name)).not.toContain(probe.name);
        expect(
          surface.toolSearchCatalogRef?.current?.entries.find((entry) => entry.name === probe.name)
            ?.description,
        ).toBe(probe.description);
        const selected = makeSurface({ enabled: true, include: [{ source: "mcp" }] });
        expect(
          selected.compactTools(materialized.tools).tools.map((tool) => tool.name),
        ).not.toContain(probe.name);
        expect(
          selected.toolSearchCatalogRef?.current?.entries.some(
            (entry) => entry.name === probe.name,
          ),
        ).toBe(true);

        const overrideConfig: OpenClawConfig = {
          ...cfg,
          mcp: {
            servers: { weather: { command: "node", args: [serverPath], cwd: pluginRoot } },
          },
        };
        expect(loadSessionMcpConfig({ workspaceDir, cfg }).loaded.mcpServers).toEqual(
          overrideConfig.mcp?.servers,
        );
        await materialized.dispose();
        await reloadSessionMcpRuntimes({ cfg: overrideConfig });
        const overridden = await getOrCreateSessionMcpRuntime({
          sessionId: "mcp-loading",
          workspaceDir,
          cfg: overrideConfig,
        });
        const userTools = await materializeBundleMcpToolsForRun({
          runtime: overridden,
          manifestRegistry,
        });
        try {
          const overriddenSurface = makeSurface();
          expect(
            overriddenSurface.compactTools(userTools.tools).tools.map((tool) => tool.name),
          ).not.toContain(probe.name);
          expect(
            overriddenSurface.toolSearchCatalogRef?.current?.entries.some(
              (entry) => entry.name === probe.name,
            ),
          ).toBe(true);
        } finally {
          await userTools.dispose();
        }
      } finally {
        await materialized.dispose();
      }
    },
  );
});
