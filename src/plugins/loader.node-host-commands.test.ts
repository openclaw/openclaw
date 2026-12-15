import { afterAll, afterEach, expect, it } from "vitest";
import {
  cleanupPluginLoaderFixturesForTest,
  loadOpenClawPlugins,
  resetPluginLoaderTestStateForTest,
  useNoBundledPlugins,
  writePlugin,
} from "./loader.test-fixtures.js";

afterEach(resetPluginLoaderTestStateForTest);
afterAll(cleanupPluginLoaderFixturesForTest);

it("registers static nodeHostCommands without activation", () => {
  useNoBundledPlugins();
  const plugin = writePlugin({
    id: "node-surface",
    body: `module.exports = {
      id: "node-surface",
      nodeHostCommands: [{
        command: "nodesurface.proxy",
        cap: "node-surface",
        handle: async () => "ok",
      }],
      register() {},
    };`,
  });

  const registry = loadOpenClawPlugins({
    cache: false,
    activate: false,
    workspaceDir: plugin.dir,
    config: {
      plugins: {
        load: { paths: [plugin.file] },
        allow: [plugin.id],
      },
    },
    onlyPluginIds: [plugin.id],
  });

  expect(registry.plugins.find((entry) => entry.id === plugin.id)?.status).toBe("loaded");
  expect(registry.nodeHostCommands.map((entry) => entry.command.command)).toContain(
    "nodesurface.proxy",
  );
});
