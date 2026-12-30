import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { inspectBundleLspRuntimeSupport, loadEnabledBundleLspConfig } from "./bundle-lsp.js";
import { createEnabledPluginEntries, writeBundleTextFiles } from "./bundle-mcp.test-support.js";
import { usePluginTempDir } from "./test-helpers/fs-fixtures.js";

const root = usePluginTempDir(afterEach, "openclaw-bundle-lsp");
const manifest = ".claude-plugin/plugin.json";
const working = { command: "working" };
const ts = { command: "other", args: ["--bad"], env: { BAD: "1" } };
const entries = createEnabledPluginEntries(["demo", "file"]);
const inspect = (rootDir: string) =>
  inspectBundleLspRuntimeSupport({ pluginId: "demo", rootDir, bundleFormat: "claude" });
function load(...paths: [string, ...string[]]) {
  const cfg = { plugins: { load: { paths }, entries } };
  return loadEnabledBundleLspConfig({ workspaceDir: paths[0], cfg }).config.lspServers;
}

it.each(["", ","])("keeps file commands and fills gaps (trailing %j)", async (suffix) => {
  const dir = root();
  const args = ["--stdio"];
  const inline = { ts, incomplete: working, blank: working, lspServers: working, remote: {} };
  const servers = JSON.stringify({ ...inline, prototype: working });
  await writeBundleTextFiles(dir, {
    ".lsp.json": JSON.stringify({ ts: working, incomplete: { args }, blank: { command: " " } }),
    [manifest]: `{"name":"demo","lspServers":${servers}${suffix}}`,
  });
  expect(load(dir)).toEqual({ ...inline, ts: working, incomplete: { ...working, args } });
  const supportedServerNames = ["ts", "incomplete", "blank", "lspServers"];
  const unsupportedServerNames = ["remote"];
  expect(inspect(dir)).toEqual({ supportedServerNames, unsupportedServerNames, diagnostics: [] });
});

it("keeps manifestless file servers in either bundle order and rejects invalid manifests", async () => {
  const file = path.join(root(), "file");
  const inline = root();
  const defaults = { ".lsp.json": JSON.stringify({ ts: working }) };
  await writeBundleTextFiles(file, defaults);
  const plugin = JSON.stringify({ name: "demo", lspServers: { ts } });
  await writeBundleTextFiles(inline, { [manifest]: plugin });
  expect.soft(load(file, inline).ts).toEqual(working);
  expect.soft(load(inline, file).ts).toEqual(working);
  expect(inspect(file)).toMatchObject({ supportedServerNames: ["ts"], diagnostics: [] });
  const invalid = root();
  await writeBundleTextFiles(invalid, { ...defaults, [path.join(manifest, "child")]: "" });
  const diagnostics = [expect.stringContaining(path.normalize(manifest))];
  expect(inspect(invalid)).toMatchObject({ supportedServerNames: [], diagnostics });
});
