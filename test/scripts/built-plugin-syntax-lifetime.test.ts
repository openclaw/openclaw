import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  collectBuiltDoctorContractClosureViolations,
  listBuiltPluginControlPlaneModules,
} from "../../scripts/check-built-plugin-control-plane-modules.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const { stats, track, reset, close } = await vi.hoisted(async () => {
  const { createCompilerTracker } = await import("./compiler-lifetime.test-helpers.js");
  return createCompilerTracker();
});
vi.mock("typescript/sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("typescript/sync")>();
  return { ...actual, API: track(actual.API) };
});

const roots = useAutoCleanupTempDirTracker(afterEach);
beforeEach(reset);
afterEach(close);

function fixture(files: Record<string, string>) {
  const rootDir = roots.make("openclaw-built-syntax-");
  for (const [file, source] of Object.entries(files)) {
    const target = path.join(rootDir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source);
  }
  return rootDir;
}

it("keeps setup discovery and doctor closures without compiler projects or retained syntax", () => {
  const rootDir = fixture({
    "dist/extensions/demo/setup-entry.js":
      'export default { legacyStateMigrations: { specifier: "./legacy.js" } };',
    "dist/extensions/demo/legacy.js": "export {};",
    "dist/extensions/demo/doctor-contract-api.js": 'export * from "../../shared.js";',
    "dist/shared.js": 'import "execa"; export const ok = true;',
  });
  const modules = listBuiltPluginControlPlaneModules({ rootDir });
  expect(modules).toEqual([
    {
      pluginId: "demo",
      kind: "doctor-contract",
      relativePath: "dist/extensions/demo/doctor-contract-api.js",
    },
    {
      pluginId: "demo",
      kind: "channel-legacy-state-migrations",
      relativePath: "dist/extensions/demo/legacy.js",
    },
  ]);
  expect(collectBuiltDoctorContractClosureViolations(modules, { rootDir })).toEqual([
    { ...modules[0], dependency: "execa", importerPath: "dist/shared.js" },
  ]);
  expect(stats).toEqual({ snapshots: 0, created: 3, disposed: 3, live: 0, peak: 1, closed: 2 });
});

it("releases the setup parser when a legacy module escapes its plugin root", () => {
  const rootDir = fixture({
    "dist/extensions/demo/setup-entry.js":
      'export default { legacyStateMigrations: { specifier: "../../../outside.js" } };',
  });
  expect(() => listBuiltPluginControlPlaneModules({ rootDir })).toThrow("escapes the plugin root");
  expect(stats).toEqual({ snapshots: 0, created: 1, disposed: 1, live: 0, peak: 1, closed: 1 });
});
