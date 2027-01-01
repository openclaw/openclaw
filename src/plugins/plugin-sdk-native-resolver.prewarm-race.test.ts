import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPluginModuleLoader } from "./loader-module-runtime.js";
import { resetPluginCache } from "./plugin-cache.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import { installOpenClawPluginSdkNativeResolver } from "./plugin-sdk-native-resolver.js";
import { writeArtifact as writeFile } from "./public-surface.test-support.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import { createPluginRecord } from "./status.test-fixtures.js";

const roots: string[] = [];
const requireFixture = createRequire(import.meta.url);

beforeEach(() => resetPluginCache());
afterEach(() => {
  for (const root of roots.splice(0)) {
    for (const id of Object.keys(requireFixture.cache)) {
      if (id.startsWith(`${root}${path.sep}`)) {
        delete requireFixture.cache[id];
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(prefix: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(root);
  return root;
}

type SdkModule = { value: string };

function racingFixture(sdkSource: string, sdkImport: "alias" | "host") {
  const root = tempRoot("openclaw-prewarm-race-");
  fs.mkdirSync(path.join(root, "extensions"));
  writeFile(
    path.join(root, "package.json"),
    JSON.stringify({
      name: "openclaw",
      type: "module",
      bin: { openclaw: "./openclaw.mjs" },
      exports: { "./plugin-sdk/used": "./dist/plugin-sdk/used.js" },
    }),
  );
  writeFile(path.join(root, "dist/plugin-sdk/leaf.js"), 'export const value = "dist";');
  const used = writeFile(path.join(root, "dist/plugin-sdk/used.js"), sdkSource);
  writeFile(path.join(root, "src/plugin-sdk/used.ts"), 'export const value: string = "source";');
  const pluginDir = path.join(root, "external");
  writeFile(path.join(pluginDir, "package.json"), JSON.stringify({ name: "external-fixture" }));
  writeFile(
    path.join(pluginDir, "lazy.cjs"),
    'module.exports = require("openclaw/plugin-sdk/used");',
  );
  const entry = writeFile(
    path.join(pluginDir, "index.cjs"),
    'module.exports = { start: () => import("openclaw/plugin-sdk/used"), lazy: () => import("./lazy.cjs") };',
  );
  const record = createPluginRecord({
    id: "external",
    rootDir: pluginDir,
    source: entry,
    origin: "global",
  });
  const registry = createEmptyPluginRegistry();
  registry.plugins.push(record);
  const plugin = createPluginModuleLoader({ devSourceRoot: root, pluginSdkResolution: "dist" })(
    entry,
    { record, rootDir: pluginDir, registry },
  ) as { start: () => Promise<SdkModule>; lazy: () => Promise<{ default: SdkModule }> };
  let start = plugin.start;
  if (sdkImport === "host") {
    installOpenClawPluginSdkNativeResolver({
      pluginModulePath: entry,
      devSourceRoot: root,
      pluginSdkResolution: "dist",
    });
    const host = writeFile(
      path.join(root, "dist/catalog.cjs"),
      'module.exports = { start: () => import("./plugin-sdk/used.js") };',
    );
    start = (requireFixture(host) as { start: () => Promise<SdkModule> }).start;
  }
  const unrelated = writeFile(
    path.join(tempRoot("openclaw-prewarm-unrelated-"), "importer.cjs"),
    "module.exports = (url) => import(url);",
  );
  const importUnrelated = requireFixture(unrelated) as (url: string) => Promise<SdkModule>;
  return {
    record,
    lazy: plugin.lazy,
    race: () =>
      Promise.allSettled([importUnrelated(pathToFileURL(used).href), start()]).then((results) =>
        results.map((result) =>
          result.status === "fulfilled"
            ? result.value.value
            : (result.reason as { code?: string }).code,
        ),
      ),
  };
}

describe("plugin SDK prewarm during an unfinished import", () => {
  it.each(["alias", "host"] as const)(
    "lets the in-flight SDK import finish for %s consumers",
    async (sdkImport) => {
      const f = racingFixture('export { value } from "./leaf.js";', sdkImport);
      try {
        await expect(f.race()).resolves.toEqual(["dist", "dist"]);
        await expect(f.lazy().then((module) => module.default.value)).resolves.toBe("dist");
      } finally {
        await getPluginInstance(f.record)?.dispose();
      }
    },
  );

  it("still rejects a broken SDK module", async () => {
    const f = racingFixture('export { value } from "./missing.js";', "alias");
    try {
      await expect(f.race()).resolves.toEqual(["ERR_MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND"]);
    } finally {
      await getPluginInstance(f.record)?.dispose();
    }
  });
});
