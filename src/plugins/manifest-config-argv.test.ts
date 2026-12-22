import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { loadPluginManifest } from "./manifest.js";

const roots = useAutoCleanupTempDirTracker(afterEach);

it("loads only well-formed plugin-relative argv contracts", () => {
  const root = roots.make("manifest-config-argv-");
  fs.writeFileSync(
    path.join(root, "openclaw.plugin.json"),
    JSON.stringify({
      id: "fixture",
      configSchema: { type: "object" },
      configContracts: {
        argvPaths: [
          " workers.*.args ",
          "appServer.args",
          "workers.*.args",
          "args",
          { path: " normalized.args ", normalization: "trim-drop-empty" },
          { path: "normalized.args", normalization: "trim-drop-empty" },
          { path: "missing.args" },
          { path: "unknown.args", normalization: "unknown" },
          { path: "invalid.command", normalization: "trim-drop-empty" },
          "workers..args",
          "workers. args",
          "workers.*.command",
          "__proto__.args",
          "constructor.args",
          1,
        ],
      },
    }),
  );
  expect(loadPluginManifest(root)).toMatchObject({
    ok: true,
    manifest: {
      configContracts: {
        argvPaths: [
          "workers.*.args",
          "appServer.args",
          "args",
          { path: "normalized.args", normalization: "trim-drop-empty" },
        ],
      },
    },
  });
});

it.each([
  ["acpx", ["mcpServers.*.args", "agents.*.args"]],
  [
    "codex",
    [{ path: "appServer.args", normalization: "trim-drop-empty" }, "supervision.endpoints.*.args"],
  ],
] as const)("loads bundled %s executable contracts", (id, argvPaths) => {
  expect(loadPluginManifest(path.resolve("extensions", id), false)).toMatchObject({
    ok: true,
    manifest: { configContracts: { argvPaths } },
  });
});
