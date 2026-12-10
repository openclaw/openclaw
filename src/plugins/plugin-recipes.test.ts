import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  cleanupPluginLoaderFixturesForTest,
  loadOpenClawPlugins,
  makePluginLoaderTempDir,
  resetPluginLoaderTestStateForTest,
  useNoBundledPlugins,
  writePlugin,
} from "./loader.test-fixtures.js";
import type { PluginRuntime } from "./runtime/types.js";

afterEach(resetPluginLoaderTestStateForTest);
afterAll(cleanupPluginLoaderFixturesForTest);

type Fixture = { ran: string[]; runtime?: PluginRuntime };

it("lists active plugins' recipes to another plugin without running them", () => {
  useNoBundledPlugins();
  const root = makePluginLoaderTempDir();
  const seen: Fixture = { ran: [] };
  (globalThis as typeof globalThis & { recipeFixture?: Fixture }).recipeFixture = seen;
  const plugin = (id: string, manifest: Record<string, unknown>, register = "") => {
    const written = writePlugin({
      id,
      dir: path.join(root, id),
      body: `module.exports = { id: ${JSON.stringify(id)}, register(api) {
        globalThis.recipeFixture.ran.push(${JSON.stringify(id)});
        ${register}
      } };`,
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
    plugin("reader", {}, "globalThis.recipeFixture.runtime = api.runtime;"),
  ];
  const config: OpenClawConfig = {
    plugins: {
      load: { paths: plugins.map((entry) => entry.file) },
      deny: ["notes-denied"],
      slots: { memory: "none" },
      entries: { "notes-off": { enabled: false } },
    },
  };
  loadOpenClawPlugins({ cache: false, workspaceDir: root, config, onlyPluginIds: ["reader"] });

  const recipes = seen.runtime!.plugins.listRecipes("knowledge.scribe", { config });
  expect(recipes).toEqual([{ pluginId: "notes-a", pluginName: "Notes A", ...recipe("daily") }]);
  expect(Object.isFrozen(recipes) && Object.isFrozen(recipes[0]!.spec)).toBe(true);
  expect(seen.ran).toEqual(["reader"]);
});
