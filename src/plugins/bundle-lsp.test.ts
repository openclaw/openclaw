import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { inspectBundleLspRuntimeSupport, loadEnabledBundleLspConfig } from "./bundle-lsp.js";
import { writeBundleTextFiles } from "./bundle-mcp.test-support.js";
import { mkdirSafeDir, usePluginTempDir } from "./test-helpers/fs-fixtures.js";

const makeRoot = usePluginTempDir(afterEach, "openclaw-bundle-lsp");
const manifest = ".claude-plugin/plugin.json";
const defaults = { ".lsp.json": JSON.stringify({ ts: { command: "old", args: ["--stdio"] } }) };
const inspect = (rootDir: string) =>
  inspectBundleLspRuntimeSupport({ pluginId: "demo", rootDir, bundleFormat: "claude" });

it("merges inline Claude LSP servers over file defaults and reports unsupported entries", async () => {
  const rootDir = makeRoot();
  const inline = { ts: { command: "ts-lsp" }, lspServers: { command: "other" }, remote: {} };
  const plugin = JSON.stringify({ name: "demo", lspServers: inline });
  await writeBundleTextFiles(rootDir, { ...defaults, [manifest]: plugin });
  const cfg = { plugins: { load: { paths: [rootDir] }, entries: { demo: { enabled: true } } } };
  const loaded = loadEnabledBundleLspConfig({ workspaceDir: rootDir, cfg });
  expect(loaded.config.lspServers).toEqual({ ...inline, ts: { ...inline.ts, args: ["--stdio"] } });
  expect(inspect(rootDir)).toEqual({
    supportedServerNames: ["ts", "lspServers"],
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
  const diagnostics = [expect.stringContaining(manifest)];
  expect(inspect(invalidRoot)).toMatchObject({ supportedServerNames: [], diagnostics });
});
