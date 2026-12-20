import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, expect, it } from "vitest";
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
import { validatePluginManifestRecipes } from "./manifest-capability-normalizers.js";
import { loadPluginManifest } from "./manifest.js";
import { loadPluginMetadataSnapshot } from "./plugin-metadata-snapshot.js";
import { listPluginRecipes } from "./plugin-recipes.js";

afterEach(() => {
  resetPluginLoaderTestStateForTest();
  clearCurrentPluginMetadataSnapshot();
});
afterAll(cleanupPluginLoaderFixturesForTest);

it("lists active plugins' recipes from the host's published inventory only", () => {
  useNoBundledPlugins();
  const root = makePluginLoaderTempDir();
  const executed = path.join(root, "executed");
  const plugin = (id: string, manifest: Record<string, unknown>) => {
    const written = writePlugin({
      id,
      dir: path.join(root, id),
      body: `require("node:fs").writeFileSync(${JSON.stringify(executed)}, "ran");`,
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
  const list = () => listPluginRecipes({ config, kind: "knowledge.scribe" });
  expect(list()).toEqual([]);
  setGatewayPluginMetadataSnapshot(
    loadPluginMetadataSnapshot({ config, workspaceDir: root, env: process.env }),
    { config, env: process.env },
  );

  const recipes = list();
  expect(fs.existsSync(executed)).toBe(false);
  expect(recipes).toEqual([{ pluginId: "notes-a", pluginName: "Notes A", ...recipe("daily") }]);
  expect(Object.isFrozen(recipes) && Object.isFrozen(recipes[0]!.spec)).toBe(true);
});

it("includes recipes enabled by default on the current platform", () => {
  const root = makePluginLoaderTempDir();
  const id = "notes-platform";
  const { dir } = writePlugin({
    id,
    dir: path.join(root, id),
    filename: "index.js",
    body: "throw new Error('metadata only')",
  });
  const file = path.join(dir, "openclaw.plugin.json");
  const recipe = { kind: "knowledge.scribe", id: "daily", version: 1, spec: {} };
  fs.writeFileSync(
    file,
    JSON.stringify({
      id,
      configSchema: { type: "object", properties: {} },
      enabledByDefaultOnPlatforms: [process.platform],
      recipes: [recipe],
    }),
  );
  delete process.env.OPENCLAW_DISABLE_BUNDLED_PLUGINS;
  process.env.OPENCLAW_BUNDLED_PLUGINS_DIR = root;
  const config = {};
  const snapshot = loadPluginMetadataSnapshot({
    config,
    workspaceDir: makePluginLoaderTempDir(),
    env: process.env,
  });
  expect(snapshot.manifestRegistry.plugins.find((plugin) => plugin.id === id)?.origin).toBe(
    "bundled",
  );
  setGatewayPluginMetadataSnapshot(snapshot, { config, env: process.env });
  expect(listPluginRecipes({ config, kind: recipe.kind })).toMatchObject([
    { pluginId: id, ...recipe },
  ]);
});

it("rejects a non-finite number inside a recipe before transport", () => {
  const recipes: unknown = JSON.parse(
    '[{"kind":"garden.report","id":"daily","version":1,"spec":{"measurements":[1e400]}}]',
  );
  expect(validatePluginManifestRecipes(recipes).ok).toBe(false);
});

it("keeps plugin metadata when a recipe is too deeply nested to serialize", () => {
  const root = makePluginLoaderTempDir();
  const nested = "[".repeat(10_000) + "0" + "]".repeat(10_000);
  fs.writeFileSync(
    path.join(root, "openclaw.plugin.json"),
    `{"id":"notes","name":"Notes","configSchema":{},"recipes":[{"kind":"notes.daily","id":"summary","version":1,"spec":{"items":${nested}}}]}`,
  );
  const loaded = loadPluginManifest(root);
  expect(loaded).toMatchObject({
    ok: true,
    manifest: { id: "notes", name: "Notes" },
    warnings: [expect.stringContaining("ignoring invalid plugin manifest recipes")],
  });
  expect(loaded.ok && loaded.manifest.recipes).toBeUndefined();
});
