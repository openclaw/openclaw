import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { inspectBundleLspRuntimeSupport, loadEnabledBundleLspConfig } from "./bundle-lsp.js";
import { writeBundleTextFiles } from "./bundle-mcp.test-support.js";
import { mkdirSafeDir, usePluginTempDir } from "./test-helpers/fs-fixtures.js";

const makeRoot = usePluginTempDir(afterEach, "openclaw-bundle-lsp");
const manifest = ".claude-plugin/plugin.json";
const args = ["--stdio"];
const working = { command: "working", args };
const defaults = {
  ".lsp.json": JSON.stringify({ ts: working, incomplete: { args }, blank: { command: " " } }),
};
const inspect = (rootDir: string) =>
  inspectBundleLspRuntimeSupport({ pluginId: "demo", rootDir, bundleFormat: "claude" });

it.each(["", ","])("keeps file commands and fills gaps (trailing %j)", async (suffix) => {
  const rootDir = makeRoot();
  const inline = {
    ts: { command: "other", args: ["--inline"], env: { EXTRA: "1" } },
    incomplete: { command: "ts-lsp" },
    blank: { command: "fallback" },
    lspServers: { command: "other" },
    remote: {},
  };
  const plugin = `{"name":"demo","lspServers":${JSON.stringify(inline)}${suffix}}`;
  await writeBundleTextFiles(rootDir, { ...defaults, [manifest]: plugin });
  const cfg = { plugins: { load: { paths: [rootDir] }, entries: { demo: { enabled: true } } } };
  const loaded = loadEnabledBundleLspConfig({ workspaceDir: rootDir, cfg });
  const incomplete = { command: "ts-lsp", args };
  expect(loaded.config.lspServers).toEqual({ ...inline, ts: working, incomplete });
  expect(inspect(rootDir)).toEqual({
    supportedServerNames: ["ts", "incomplete", "blank", "lspServers"],
    unsupportedServerNames: ["remote"],
    diagnostics: [],
  });
});

it("allows an absent Claude manifest but reports a directory in its place", async () => {
  const rootDir = makeRoot();
  await writeBundleTextFiles(rootDir, defaults);
  expect(inspect(rootDir)).toMatchObject({ supportedServerNames: ["ts"], diagnostics: [] });
  const invalidRoot = makeRoot();
  await writeBundleTextFiles(invalidRoot, defaults);
  mkdirSafeDir(path.join(invalidRoot, manifest));
  const diagnostics = [expect.stringContaining(path.normalize(manifest))];
  expect(inspect(invalidRoot)).toMatchObject({ supportedServerNames: [], diagnostics });
});
