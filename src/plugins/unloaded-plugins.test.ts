import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import {
  cleanupPluginLoaderFixturesForTest,
  loadOpenClawPlugins,
  makePluginLoaderTempDir,
  resetPluginLoaderTestStateForTest,
  useNoBundledPlugins,
  writeMultiEntryPluginPack,
  writePlugin,
  writePluginMetadata,
} from "./loader.test-fixtures.js";
import { listEnabledPluginsNotLoaded } from "./unloaded-plugins.js";

afterEach(() => {
  resetPluginLoaderTestStateForTest();
  vi.unstubAllEnvs();
});
afterAll(cleanupPluginLoaderFixturesForTest);

type Refusal =
  | "api range"
  | "api metadata"
  | "host version"
  | "manifest"
  | "entries"
  | "entry file";

function writeRefusedPlugin(refusal?: Refusal) {
  const plugin = writePlugin({ id: "linked", filename: "index.cjs", registration: "" });
  writePluginMetadata({
    ...plugin,
    packageJson: {
      name: "linked",
      version: "1.0.0",
      openclaw: {
        extensions: refusal === "entries" ? [] : ["./index.cjs"],
        ...(refusal === "api range" ? { compat: { pluginApi: "<2026.1.1" } } : {}),
        ...(refusal === "api metadata" ? { compat: { pluginApi: 1 } } : {}),
        ...(refusal === "host version" ? { install: { minHostVersion: ">=2999.1.1" } } : {}),
      },
    },
  });
  if (refusal === "manifest") {
    fs.writeFileSync(path.join(plugin.dir, "openclaw.plugin.json"), "{");
  }
  if (refusal === "entry file") {
    fs.rmSync(plugin.file);
  }
  return plugin;
}

function listAfterLoading(refusal: Refusal | undefined, plugins: Record<string, unknown>) {
  useNoBundledPlugins();
  vi.stubEnv("OPENCLAW_COMPATIBILITY_HOST_VERSION", "2026.12.20");
  const linked = writeRefusedPlugin(refusal);
  const working = writePlugin({ id: "working", registration: "" });
  loadOpenClawPlugins({
    config: {
      plugins: {
        load: { paths: [linked.dir, working.file] },
        slots: { memory: "none" },
        ...plugins,
      },
    },
    cache: false,
  });
  return listEnabledPluginsNotLoaded();
}

it.each([
  "api range",
  "api metadata",
  "host version",
  "manifest",
  "entries",
  "entry file",
] as const)("lists an enabled plugin refused before registration for its %s", (refusal) => {
  expect(listAfterLoading(refusal, {})).toEqual(["linked"]);
});

it.each([
  { name: "plugins off", plugins: { enabled: false } },
  { name: "denied", plugins: { deny: ["linked"] } },
  { name: "not allowed", plugins: { allow: ["working"] } },
  { name: "entry off", plugins: { entries: { linked: { enabled: false } } } },
])("leaves out a refused plugin that is not enabled: $name", ({ plugins }) => {
  expect(listAfterLoading("api range", plugins)).toEqual([]);
});

it("names only the missing entry of a package with several plugins", () => {
  useNoBundledPlugins();
  const dir = makePluginLoaderTempDir();
  writeMultiEntryPluginPack(dir);
  fs.rmSync(path.join(dir, "two.cjs"));
  loadOpenClawPlugins({
    config: { plugins: { load: { paths: [dir] }, slots: { memory: "none" } } },
    cache: false,
  });
  expect(listEnabledPluginsNotLoaded()).toEqual(["pack/two"]);
});

it("lists nothing when every plugin loads", () => {
  expect(listAfterLoading(undefined, {})).toEqual([]);
});
