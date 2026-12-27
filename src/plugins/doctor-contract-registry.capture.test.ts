import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { collectPluginDoctorStateMigrationPlans } from "../infra/state-migrations.plugin-doctor.js";
import {
  captureRetainedNativeWorkerSource,
  closeDefaultRetainedNativeWorkerSource,
} from "../infra/worker-native-lifecycle.js";
import { readPluginDoctorContracts } from "./doctor-contract-registry.js";
import { createDoctorGenerationFixture } from "./doctor-generation.test-support.js";
import { createPluginCache, withPluginCache } from "./plugin-cache.js";
import {
  createPluginGenerationMetrics,
  withPluginGenerationMetrics,
} from "./plugin-generation-metrics.js";
import { withPluginGenerationSourceCustody } from "./plugin-generation-source-lookup.js";
import { createPluginManifestRecordFixture } from "./plugin-metadata.test-support.js";
import { writeArtifacts as writeTree } from "./public-surface.test-support.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(async () => {
  vi.restoreAllMocks();
  await closeDefaultRetainedNativeWorkerSource();
});

const migrationInput = (root: string) => createDoctorGenerationFixture(root, "fixture").input;

it("prepares manifest-owned session routes without capturing broken runtime source", async () => {
  const rootDir = dirs.make("doctor-manifest-routes-");
  writeTree(rootDir, {
    "package.json": { type: "module" },
    "index.mjs": "this is not valid JavaScript",
    "doctor-contract-api.mjs": "throw new Error('manifest routes must not load this module');",
  });
  const owner = { id: "manifest-owner", label: "Manifest owner" };
  const manifestRegistry = {
    plugins: [
      createPluginManifestRecordFixture({
        id: "manifest-routes",
        rootDir,
        source: path.join(rootDir, "index.mjs"),
        origin: "config",
        doctorContract: { sessionRouteStateOwners: true },
        sessionRouteStateOwners: [owner],
      }),
    ],
    diagnostics: [],
  };
  const metrics = createPluginGenerationMetrics();
  await using cache = createPluginCache();
  await withPluginGenerationMetrics(metrics, () =>
    withPluginCache(cache, async () => {
      const owners = await readPluginDoctorContracts({
        manifestRegistry,
        surface: "sessionRouteStateOwners",
      });
      expect(owners).toEqual([owner]);
    }),
  );
  expect(metrics.captures).toBe(0);
  expect(metrics.originalBytes).toBe(0);
});

it("retains direct dependency resource reads for dedicated Doctor callbacks", async () => {
  const rootDir = fs.realpathSync(dirs.make("doctor-dependency-resource-"));
  writeTree(rootDir, {
    "package.json": { type: "module", dependencies: { "data-package": "1.0.0" } },
    "node_modules/data-package/package.json": {
      name: "data-package",
      type: "module",
      main: "index.mjs",
    },
    "node_modules/data-package/index.mjs":
      "throw new Error('resource access must not execute the dependency');",
    "node_modules/data-package/schema.json": { version: "captured-before" },
    "doctor-contract-api.mjs": `import { readFileSync } from 'node:fs';
    export const stateMigrations = [{
      id: 'resource-state', label: 'Dependency resource',
      detectLegacyState() {
        return { preview: [readFileSync(new URL('./node_modules/data-package/schema.json', import.meta.url), 'utf8')] };
      },
      migrateLegacyState() { return { changes: [], warnings: [] }; },
    }];`,
  });
  const record = createPluginManifestRecordFixture({
    id: "resource-fixture",
    rootDir,
    source: path.join(rootDir, "doctor-contract-api.mjs"),
    origin: "config",
    doctorContract: { stateMigrations: [{ id: "resource-state" }] },
  });
  await using cache = createPluginCache();
  const entries = await withPluginCache(cache, () =>
    readPluginDoctorContracts({
      surface: "stateMigrations",
      manifestRegistry: { plugins: [record], diagnostics: [] },
    }),
  );
  const entry = expectDefined(entries[0], "dedicated Doctor migration");
  writeTree(rootDir, { "node_modules/data-package/schema.json": { version: "installed-after" } });
  expect(await entry.migration.detectLegacyState(migrationInput(rootDir))).toEqual({
    preview: ['{"version":"captured-before"}'],
  });
});

it.skipIf(Boolean(process.versions.bun))(
  "captures package files without declared dependencies the contract never imports",
  async () => {
    const rootDir = fs.realpathSync(dirs.make("doctor-declared-dependency-"));
    writeTree(rootDir, {
      "package.json": { type: "module", dependencies: { "unused-runtime": "1.0.0" } },
      "node_modules/unused-runtime/package.json": { name: "unused-runtime", main: "index.mjs" },
      "node_modules/unused-runtime/index.mjs": "export const runtime = true;",
      "runtime.mjs": "import 'unused-runtime';",
      "asset.txt": "packaged",
      "doctor-contract-api.mjs": `import { readFileSync } from 'node:fs';
    export const stateMigrations = [{
      id: 'asset-state', label: 'Package asset',
      detectLegacyState() {
        return { preview: [readFileSync(new URL('./asset.txt', import.meta.url), 'utf8')] };
      },
      migrateLegacyState() { return { changes: [], warnings: [] }; },
    }];`,
    });
    const record = createPluginManifestRecordFixture({
      id: "declared-dependency-fixture",
      rootDir,
      source: path.join(rootDir, "doctor-contract-api.mjs"),
      origin: "config",
      doctorContract: { stateMigrations: [{ id: "asset-state" }] },
    });
    const metrics = createPluginGenerationMetrics();
    await using cache = createPluginCache();
    const entries = await withPluginGenerationMetrics(metrics, () =>
      withPluginCache(cache, () =>
        readPluginDoctorContracts({
          surface: "stateMigrations",
          manifestRegistry: { plugins: [record], diagnostics: [] },
        }),
      ),
    );
    const entry = expectDefined(entries[0], "Doctor migration");
    expect(await entry.migration.detectLegacyState(migrationInput(rootDir))).toEqual({
      preview: ["packaged"],
    });
    expect(metrics.dependencyFiles).toBe(0);
  },
);

it("keeps other plugin migrations available after a dependency link cannot be created", async () => {
  const roots = [dirs.make("doctor-link-failure-"), dirs.make("doctor-link-healthy-")];
  const dependency = dirs.make("doctor-link-dependency-");
  writeTree(dependency, {
    "package.json": { name: "broken-dependency", main: "index.cjs" },
    "index.cjs": "module.exports = true;",
  });
  const records = roots.map((rootDir, index) => {
    writeTree(rootDir, {
      "package.json": {
        type: "module",
        ...(index === 0 ? { dependencies: { "broken-dependency": "*" } } : {}),
      },
      "doctor-contract-api.mjs": `${index === 0 ? "import 'broken-dependency';\n" : ""}export const stateMigrations = [{
        id: 'repair', label: 'Repair fixture',
        detectLegacyState() { return { preview: ['fixture'] }; },
        migrateLegacyState() { return { changes: ['healthy migration ran'], warnings: [] }; }
      }];`,
    });
    return createPluginManifestRecordFixture({
      id: index === 0 ? "unprepared-plugin" : "healthy-plugin",
      rootDir,
      source: path.join(rootDir, "doctor-contract-api.mjs"),
      origin: "config",
      doctorContract: { stateMigrations: [{ id: "repair" }] },
    });
  });
  fs.mkdirSync(path.join(roots[0]!, "node_modules"));
  fs.symlinkSync(dependency, path.join(roots[0]!, "node_modules", "broken-dependency"), "junction");
  const nativeSource = captureRetainedNativeWorkerSource({ runtimeGeneration: undefined });
  const create = nativeSource.create.bind(nativeSource);
  vi.spyOn(nativeSource, "create").mockImplementation((filename, options = {}, ...rest) =>
    create(
      new URL("./doctor-capture-probe.test-support.ts", import.meta.url),
      {
        ...options,
        workerData: {
          ...options.workerData,
          doctorDependencyLinkFailure: "broken-dependency",
          doctorCaptureWorkerUrl: String(filename),
        },
      },
      ...rest,
    ),
  );
  const warnings: string[] = [];
  await using cache = createPluginCache();
  const collected = await withPluginCache(cache, () =>
    collectPluginDoctorStateMigrationPlans(
      { config: {}, env: {}, stateDir: roots[1]!, oauthDir: roots[1]! },
      {
        inventory: {
          records,
          knownPluginIds: records.map((record) => record.id),
          descriptors: records.map((record) => ({ pluginId: record.id, id: "repair" })),
          sessionStoreOwnerPluginIds: [],
          unresolvedPluginIds: [],
        },
        plannedActions: records.map((record) => ({ pluginId: record.id, id: "repair" })),
        warnings,
      },
    ),
  );
  expect([...collected.inspectedPluginIds]).toEqual(["healthy-plugin"]);
  expect(collected.requiredPluginIds).toEqual(new Set(["unprepared-plugin", "healthy-plugin"]));
  expect(collected.plans.map((plan) => plan.pluginId)).toEqual(["healthy-plugin"]);
  expect(warnings).toEqual([]);
  expect(collected.unavailablePlugins.get("unprepared-plugin")).toMatchObject({
    requiresStateMigration: true,
    reason: expect.stringContaining("Cannot prepare dependency broken-dependency"),
  });
  expect(await collected.plans[0]!.migration.migrateLegacyState(migrationInput(roots[1]!))).toEqual(
    { changes: ["healthy migration ran"], warnings: [] },
  );
});

it("prepares selected diagnostic sources before returning their contracts", async () => {
  const records = ["first", "second"].map((id) => {
    const rootDir = dirs.make(`doctor-raw-${id}-`);
    writeTree(rootDir, {
      "package.json": { type: "module" },
      "doctor-contract-api.mjs": `export const legacyConfigRules = [{
        path: ["${id}"], message: "${id} legacy value"
      }];`,
    });
    return createPluginManifestRecordFixture({
      id,
      rootDir,
      source: path.join(rootDir, "doctor-contract-api.mjs"),
      origin: "config",
      doctorContract: { configRepair: true },
    });
  });
  await using cache = createPluginCache();
  await withPluginCache(cache, () =>
    withPluginGenerationSourceCustody(async () => {
      const read = () =>
        readPluginDoctorContracts({
          manifestRegistry: { plugins: records, diagnostics: [] },
          surface: "configRepair",
        });
      const rules = (await read()).legacyConfigRules();
      expect(rules.map((rule) => rule.path)).toEqual([["first"], ["second"]]);
      expect(cache.setupModules.size).toBe(2);
      expect((await read()).legacyConfigRules()).toEqual(rules);
    }),
  );
});

it.skipIf(Boolean(process.versions.bun)).each([
  { scope: "official lazy state", official: true, eager: false },
  { scope: "official config dependency", official: true, eager: true },
  { scope: "third-party lazy state", official: false, eager: false },
  { scope: "official dynamic config dependency", official: true, eager: false, dynamic: true },
])(
  "pins dependencies at the owning Doctor surface: $scope",
  async ({ official, eager, dynamic }) => {
    const modules = fs.realpathSync(dirs.make("doctor-config-repair-"));
    const rootDir = path.join(modules, "node_modules", "@openclaw", "fixture");
    const dependency = "node_modules/state-only/schema.json";
    writeTree(modules, {
      "node_modules/state-only/package.json": {
        name: "state-only",
        type: "module",
        main: "index.js",
      },
      "node_modules/state-only/index.js": `import fs from "node:fs";
        export const read = () => fs.readFileSync(new URL("./schema.json", import.meta.url), "utf8");`,
      [dependency]: "before",
    });
    writeTree(rootDir, {
      "package.json": { type: "module", dependencies: { "state-only": "1.0.0" } },
      "dist/doctor-contract-api.js": `import { rule } from "./.setup/rule.mjs";
        export const legacyConfigRules = [rule];
        export const stateMigrations = [{
          id: "state", label: "State",
          async detectLegacyState() { return {preview: [(await import("./.setup/state.mjs")).read()]}; },
          migrateLegacyState() { return {changes: [], warnings: []}; },
        }];`,
      "dist/.setup/rule.mjs": eager
        ? `import { read } from "state-only"; export const rule = {path: ["obsolete"], message: read()};`
        : dynamic
          ? `export const rule = {path: ["obsolete"], message: "retired", match(callback) {
          import("./state.mjs").then(m => callback(m.read()), callback); return true;
        }};`
          : `export const rule = {path: ["obsolete"], message: "retired"};`,
      "dist/.setup/state.mjs": `export { read } from "state-only";`,
    });
    const record = createPluginManifestRecordFixture({
      id: "fixture",
      rootDir,
      source: path.join(rootDir, "dist/index.js"),
      origin: "global",
      trustedOfficialInstall: official,
      doctorContract: { configRepair: true, stateMigrations: [{ id: "state" }] },
    });
    const manifestRegistry = { plugins: [record], diagnostics: [] };
    const metrics = createPluginGenerationMetrics();
    await using cache = createPluginCache();
    await withPluginGenerationMetrics(metrics, () =>
      withPluginCache(cache, () =>
        withPluginGenerationSourceCustody(async () => {
          const config = await readPluginDoctorContracts({
            surface: "configRepair",
            manifestRegistry,
          });
          expect(config.legacyConfigRules()).toMatchObject([
            { path: ["obsolete"], message: eager ? "before" : "retired" },
          ]);
          const configCopies = metrics.dependencyFiles;
          const entries = await readPluginDoctorContracts({
            surface: "stateMigrations",
            manifestRegistry,
          });
          const entry = expectDefined(entries[0], "migration");
          writeTree(modules, { [dependency]: "after" });
          expect(await entry.migration.detectLegacyState(migrationInput(rootDir))).toEqual({
            preview: ["before"],
          });
          if (dynamic) {
            const match = expectDefined(config.legacyConfigRules()[0]?.match, "config callback");
            expect(
              await new Promise((resolve) => {
                match(resolve, {});
              }),
            ).toBe("before");
          }
          if (official && !eager && !dynamic) {
            expect(configCopies).toBe(0);
          } else {
            expect(configCopies).toBeGreaterThan(0);
          }
        }),
      ),
    );
  },
);
