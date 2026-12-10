import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { setGatewayPluginMetadataSnapshot } from "./current-plugin-metadata-snapshot.js";
import { clearCurrentPluginMetadataSnapshot } from "./current-plugin-metadata-state.js";
import {
  cleanupPluginLoaderFixturesForTest,
  makePluginLoaderTempDir,
  resetPluginLoaderTestStateForTest,
  useNoBundledPlugins,
  writePlugin,
} from "./loader.test-fixtures.js";
import { loadPluginMetadataSnapshot } from "./plugin-metadata-snapshot.js";
import { createPluginRuntime } from "./runtime/index.js";

afterEach(() => {
  resetPluginLoaderTestStateForTest();
  clearCurrentPluginMetadataSnapshot();
  clearRuntimeConfigSnapshot();
});
afterAll(cleanupPluginLoaderFixturesForTest);

it("lists active plugins' recipes from the host's published inventory only", () => {
  useNoBundledPlugins();
  const root = makePluginLoaderTempDir();
  const plugin = (id: string, manifest: Record<string, unknown>) => {
    const written = writePlugin({
      id,
      dir: path.join(root, id),
      body: `throw new Error("listing recipes must not run ${id}");`,
    });
    const file = path.join(written.dir, "openclaw.plugin.json");
    const current = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
    fs.writeFileSync(file, JSON.stringify({ ...current, ...manifest }));
    return written;
  };
  const recipe = (id: string, kind = "knowledge.scribe") => ({
    kind,
    version: 1,
    id,
    spec: { title: id },
  });
  const plugins = [
    plugin("notes-a", { name: "Notes A", recipes: [recipe("daily"), recipe("other", "x.y")] }),
    plugin("notes-denied", { recipes: [recipe("denied")] }),
    plugin("notes-off", { recipes: [recipe("off")] }),
    plugin("notes-memory", { kind: "memory", recipes: [recipe("memory")] }),
    plugin("notes-bad", { recipes: [{ kind: "Bad kind", version: 1, id: "bad", spec: {} }] }),
  ];
  const config: OpenClawConfig = {
    plugins: {
      load: { paths: plugins.map((entry) => entry.file) },
      deny: ["notes-denied"],
      slots: { memory: "none" },
      entries: { "notes-off": { enabled: false } },
    },
  };
  const list = () => createPluginRuntime().plugins.listRecipes("knowledge.scribe");
  expect(list()).toEqual([]);
  setRuntimeConfigSnapshot(config);
  expect(list()).toEqual([]);
  setGatewayPluginMetadataSnapshot(
    loadPluginMetadataSnapshot({ config, workspaceDir: root, env: process.env }),
    { config, env: process.env },
  );

  const recipes = list();
  expect(recipes).toEqual([{ pluginId: "notes-a", pluginName: "Notes A", ...recipe("daily") }]);
  expect(Object.isFrozen(recipes) && Object.isFrozen(recipes[0]!.spec)).toBe(true);
});
