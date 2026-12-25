import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clearPluginRegistryLoadCache } from "../plugins/loader-cache.js";
import { loadOpenClawPlugins } from "../plugins/loader.js";
import { loadPluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import {
  bindPluginRegistryGatewayOwner,
  markPluginRegistryRetired,
} from "../plugins/registry-lifecycle.js";
import { clearActivePluginRegistry, setActivePluginRegistry } from "../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { getPluginRuntimeLoadContext } from "../plugins/runtime/load-context.js";
import {
  createPreparedInboundRegistryLoader,
  prepareWorkspacePluginRegistries,
} from "./prepared-model-runtime.inbound-registry.js";
import { loadSubagentRegistryPluginRuntimeHandle } from "./subagents/registry/subagent-registry-deps.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeCountedPlugin(params: {
  dir: string;
  id: string;
  counterFile: string;
  hookName?: string;
  kind?: string;
}): string {
  fs.mkdirSync(params.dir, { recursive: true });
  const entry = path.join(params.dir, "index.cjs");
  fs.writeFileSync(
    path.join(params.dir, "openclaw.plugin.json"),
    JSON.stringify(
      {
        id: params.id,
        ...(params.kind ? { kind: params.kind } : {}),
        configSchema: { type: "object", properties: {} },
      },
      null,
      2,
    ),
    "utf-8",
  );
  fs.writeFileSync(
    entry,
    `const fs = require("node:fs");
module.exports = {
  id: ${JSON.stringify(params.id)},
  register(api) {
    fs.appendFileSync(${JSON.stringify(params.counterFile)}, "1\\n");
    api.on(${JSON.stringify(params.hookName ?? "subagent_ended")}, () => {});
  },
};
`,
    "utf-8",
  );
  return entry;
}

function readRegisterCount(counterFile: string): number {
  if (!fs.existsSync(counterFile)) {
    return 0;
  }
  return fs
    .readFileSync(counterFile, "utf-8")
    .split("\n")
    .filter((line) => line.length > 0).length;
}

afterEach(async () => {
  await clearActivePluginRegistry();
  clearPluginRegistryLoadCache();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("worktree borrowed plugin cache across real entry points", () => {
  it("reuses borrowed plugins across distinct worktrees for prepareWorkspacePluginRegistries and loadSubagentRegistryPluginRuntimeHandle, while still loading workspace plugins", async () => {
    const root = makeTempDir("openclaw-wt-borrow-cache-");
    const globalCounter = path.join(root, "global-count.txt");
    const workspaceCounter = path.join(root, "workspace-count.txt");
    const pluginDir = path.join(root, "global-plugin");
    const pluginId = "counted-borrowed-plugin";
    writeCountedPlugin({ dir: pluginDir, id: pluginId, counterFile: globalCounter });

    const gatewayWorkspace = path.join(root, "gateway-ws");
    const wt1 = path.join(root, "wt-1");
    const wt2 = path.join(root, "wt-2");
    const wt3 = path.join(root, "wt-3");
    const wtWithWorkspacePlugin = path.join(root, "wt-with-ws-plugin");
    for (const dir of [gatewayWorkspace, wt1, wt2, wt3, wtWithWorkspacePlugin]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const workspacePluginId = "counted-workspace-plugin";
    writeCountedPlugin({
      dir: path.join(wtWithWorkspacePlugin, ".openclaw", "extensions", workspacePluginId),
      id: workspacePluginId,
      counterFile: workspaceCounter,
      kind: "context-engine",
    });

    const config = {
      plugins: {
        load: { paths: [pluginDir] },
        allow: [pluginId, workspacePluginId],
        slots: { contextEngine: workspacePluginId },
        entries: {
          [pluginId]: { enabled: true },
          [workspacePluginId]: { enabled: true },
        },
      },
    };

    let currentGateway = loadOpenClawPlugins({
      config,
      workspaceDir: gatewayWorkspace,
      onlyPluginIds: [pluginId],
      activate: true,
      cache: false,
    });
    const owner = { current: () => currentGateway };
    bindPluginRegistryGatewayOwner(currentGateway, owner);
    setActivePluginRegistry(currentGateway, undefined, "gateway-bindable", gatewayWorkspace);
    expect(readRegisterCount(globalCounter)).toBe(1);

    const loadInbound = createPreparedInboundRegistryLoader();
    const prepareForWorktree = async (workspaceDir: string, includeWorkspacePlugin = false) => {
      const metadataSnapshot = loadPluginMetadataSnapshot({ config, workspaceDir });
      return await withPluginRuntimeRegistryScope(currentGateway, () =>
        prepareWorkspacePluginRegistries(
          {
            agentDir: path.join(root, "agent"),
            config,
            workspaceDir,
            allowGatewaySubagentBinding: true,
          },
          metadataSnapshot,
          () => {},
          includeWorkspacePlugin ? undefined : loadInbound,
          true,
          undefined,
          undefined,
          includeWorkspacePlugin ? [pluginId, workspacePluginId] : undefined,
        ),
      );
    };

    const p1 = await prepareForWorktree(wt1);
    const afterWarmup = readRegisterCount(globalCounter);
    const p2 = await prepareForWorktree(wt2);
    const p3 = await prepareForWorktree(wt3);

    expect(readRegisterCount(globalCounter)).toBe(afterWarmup);
    expect(p1.inboundPluginRegistry?.plugins.map((plugin) => plugin.id)).toContain(pluginId);
    expect(p2.inboundPluginRegistry?.plugins.map((plugin) => plugin.id)).toContain(pluginId);
    expect(p3.inboundPluginRegistry?.plugins.map((plugin) => plugin.id)).toContain(pluginId);
    expect(getPluginRuntimeLoadContext(p1.inboundPluginRegistry!)?.workspaceDir).toBe(wt1);
    expect(getPluginRuntimeLoadContext(p2.inboundPluginRegistry!)?.workspaceDir).toBe(wt2);
    expect(getPluginRuntimeLoadContext(p3.inboundPluginRegistry!)?.workspaceDir).toBe(wt3);

    const pWs = await prepareForWorktree(wtWithWorkspacePlugin, true);
    expect(readRegisterCount(workspaceCounter)).toBe(1);
    expect(pWs.runtimePluginRegistry?.plugins.map((plugin) => plugin.id)).toContain(
      workspacePluginId,
    );

    const subagent1 = await loadSubagentRegistryPluginRuntimeHandle({
      config,
      workspaceDir: wt1,
      allowGatewaySubagentBinding: true,
    });
    const afterSubagentWarmup = readRegisterCount(globalCounter);
    const subagent2 = await loadSubagentRegistryPluginRuntimeHandle({
      config,
      workspaceDir: wt2,
      allowGatewaySubagentBinding: true,
    });
    const subagent3 = await loadSubagentRegistryPluginRuntimeHandle({
      config,
      workspaceDir: wt3,
      allowGatewaySubagentBinding: true,
    });

    expect(readRegisterCount(globalCounter)).toBe(afterSubagentWarmup);
    const expectedIds = [pluginId];
    for (const reg of [subagent1, subagent2, subagent3]) {
      expect(reg?.plugins.filter((p) => p.status === "loaded").map((p) => p.id)).toEqual(
        expectedIds,
      );
      expect(
        reg?.typedHooks.some(
          (hook) => hook.pluginId === pluginId && hook.hookName === "subagent_ended",
        ),
      ).toBe(true);
    }

    const subagentWs = await loadSubagentRegistryPluginRuntimeHandle({
      config,
      workspaceDir: wtWithWorkspacePlugin,
      allowGatewaySubagentBinding: true,
    });
    expect(readRegisterCount(workspaceCounter)).toBe(2);
    expect(subagentWs?.plugins.map((plugin) => plugin.id)).toContain(workspacePluginId);
    expect(
      subagentWs?.typedHooks.some(
        (hook) => hook.pluginId === workspacePluginId && hook.hookName === "subagent_ended",
      ),
    ).toBe(true);

    markPluginRegistryRetired(currentGateway);
    currentGateway = loadOpenClawPlugins({
      config,
      workspaceDir: gatewayWorkspace,
      onlyPluginIds: [pluginId],
      activate: true,
      cache: false,
    });
    bindPluginRegistryGatewayOwner(currentGateway, owner);
    setActivePluginRegistry(currentGateway, undefined, "gateway-bindable", gatewayWorkspace);

    const beforeReloadCount = readRegisterCount(globalCounter);
    const afterReload1 = await loadSubagentRegistryPluginRuntimeHandle({
      config,
      workspaceDir: wt1,
      allowGatewaySubagentBinding: true,
    });
    expect(afterReload1?.plugins.find((p) => p.id === pluginId)).not.toBe(
      subagent1?.plugins.find((p) => p.id === pluginId),
    );
    const afterReloadCount = readRegisterCount(globalCounter);
    expect(afterReloadCount).toBeGreaterThan(beforeReloadCount);
    const afterReload2 = await loadSubagentRegistryPluginRuntimeHandle({
      config,
      workspaceDir: wt2,
      allowGatewaySubagentBinding: true,
    });
    expect(readRegisterCount(globalCounter)).toBe(afterReloadCount);
    expect(afterReload2?.plugins.find((p) => p.id === pluginId)).toBe(
      afterReload1?.plugins.find((p) => p.id === pluginId),
    );
  });
});
