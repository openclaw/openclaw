import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadPluginManifestRegistryCore } from "./manifest-registry.js";
import { usePluginTempDir } from "./test-helpers/fs-fixtures.js";

const makePluginDir = usePluginTempDir(afterEach, "openclaw-manifest-notices");

function load(notices: unknown) {
  const rootDir = makePluginDir();
  fs.writeFileSync(
    path.join(rootDir, "openclaw.plugin.json"),
    JSON.stringify({ id: "notes", configSchema: {}, notices }),
  );
  const source = path.join(rootDir, "index.js");
  fs.writeFileSync(source, 'throw new Error("plugin runtime must not load");');
  return loadPluginManifestRegistryCore({
    installRecords: {},
    candidates: [{ rootDir, source, idHint: "notes", origin: "global" as const }],
  });
}

const page = { id: "notes", params: { view: "setup" } };

it("loads setup and update notes without running the plugin", () => {
  const registry = load({
    setup: { title: " Choose\n a folder ", page },
    whatsNew: [{ version: "1.1.0", title: "Search", body: "Find notes faster.", page }],
  });
  expect(registry.plugins[0]?.notices).toEqual({
    setup: { title: "Choose a folder", page },
    whatsNew: [{ version: "1.1.0", title: "Search", body: "Find notes faster.", page }],
  });
  expect(registry.diagnostics).toEqual([]);
});

it.each([
  { notices: { setup: { title: "", page } }, field: "setup.title" },
  { notices: { setup: { title: "Set up" } }, field: "setup.page" },
  {
    notices: { setup: { title: "Set up", page: { id: "notes", params: { "view.name": "x" } } } },
    field: "setup.page.params",
  },
  {
    notices: { whatsNew: [{ version: "soon", title: "Search", page }] },
    field: "whatsNew.0.version",
  },
])("keeps the plugin but ignores invalid notices: $field", ({ notices, field }) => {
  const registry = load(notices);
  expect(registry.plugins.map(({ id, notices: loaded }) => [id, loaded])).toEqual([
    ["notes", undefined],
  ]);
  expect(registry.diagnostics.map(({ level, message }) => [level, message])).toEqual([
    ["warn", expect.stringContaining(`ignoring invalid plugin manifest notices: ${field}`)],
  ]);
});
