import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { build } from "tsdown";
import { expect, it } from "vitest";
import {
  createSqliteSchemaAssetsPlugin,
  resolvePostgresSchemaAssetInputs,
  resolveSqliteSchemaAssetInputs,
} from "../../scripts/lib/sqlite-schema-assets.mts";
import { createStateSchemaInlinePlugin } from "../../scripts/lib/state-schema-inline-plugin.mts";
import { createWorkerDeployBuildPlugin } from "../../scripts/lib/worker-deploy-build-plugin.mts";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();

it.each([
  { name: "installed assets", workerChunks: false },
  { name: "sealed worker chunks", workerChunks: true },
])("retains cold diagnostic catalogs from relocated $name", async ({ workerChunks }) => {
  const root = fs.realpathSync(createTempDir("sqlite-schema-assets-"));
  fs.symlinkSync(path.resolve("node_modules"), path.join(root, "node_modules"), "junction");
  const entry = path.join(root, "entry.ts");
  fs.writeFileSync(
    entry,
    `import { readGeneratedSqliteFingerprint, readGeneratedSqliteCatalog } from ${JSON.stringify(path.resolve("src/state/postgres-schema.generated/sqlite-catalogs.ts"))};
import { OPENCLAW_STATE_SCHEMA_SQL } from ${JSON.stringify(path.resolve("src/state/openclaw-state-schema.ts"))};
import { OPENCLAW_AGENT_SCHEMA_SQL } from ${JSON.stringify(path.resolve("src/state/openclaw-agent-schema.ts"))};
import { DAEMON_RUNTIME_PIN_SCHEMA_SQL } from ${JSON.stringify(path.resolve("src/daemon/runtime-pin-schema.ts"))};
const schemas = [OPENCLAW_STATE_SCHEMA_SQL, OPENCLAW_AGENT_SCHEMA_SQL, DAEMON_RUNTIME_PIN_SCHEMA_SQL];
export const fingerprints = () => schemas.map(readGeneratedSqliteFingerprint);
export const catalogs = () => schemas.map(readGeneratedSqliteCatalog);
export { retainUpdateRuntimeImports } from ${JSON.stringify(path.resolve("src/infra/update-retained-runtime-imports.ts"))};
`,
  );
  const outDir = path.join(root, "build");
  const { bundles } = await build({
    config: false,
    entry: workerChunks ? { "worker/worker": entry } : entry,
    outDir,
    platform: "node",
    format: "esm",
    dts: false,
    outExtensions: () => ({ js: ".mjs" }),
    outputOptions: workerChunks
      ? { codeSplitting: false, chunkFileNames: "worker/worker-chunk-[hash].mjs" }
      : undefined,
    plugins: [
      createStateSchemaInlinePlugin(),
      createSqliteSchemaAssetsPlugin(undefined, undefined, { workerChunks }),
      workerChunks ? createWorkerDeployBuildPlugin() : undefined,
    ],
    logLevel: "silent",
  });
  try {
    const installed = path.join(root, "relocated");
    if (workerChunks) {
      expect(fs.readdirSync(outDir)).toEqual(["worker"]);
    }
    fs.renameSync(workerChunks ? path.join(outDir, "worker") : outDir, installed);
    const result = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import fs from 'node:fs';
import path from 'node:path';
const files = ${workerChunks ? "fs.readdirSync('.').filter(name => name.startsWith('worker-chunk-sqlite-'))" : "['assets']"};
if (files.length === 0) throw new Error('No diagnostic files were emitted');
for (const file of files) fs.renameSync(file, file + '.held');
const owner = await import(${JSON.stringify(workerChunks ? "./worker.mjs" : "./entry.mjs")});
const fingerprints = owner.fingerprints();
for (const file of files) fs.renameSync(file + '.held', file);
const root = process.cwd();
const retained = root + '.retained';
const inventory = fs.readdirSync(root, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name))
  .map(file => ({ sourcePath: file, identityPath: file }));
fs.cpSync(root, retained, { recursive: true });
owner.retainUpdateRuntimeImports([{ sourceRoot: root, destinationRoot: retained }], inventory);
const replacement = JSON.stringify({ tables: [], catalogs: {} });
for (const file of files) {
  if (fs.statSync(file).isDirectory()) {
    for (const entry of fs.readdirSync(file, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) fs.writeFileSync(path.join(entry.parentPath, entry.name), replacement);
    }
  } else {
    fs.writeFileSync(file, 'export default ' + JSON.stringify(replacement) + ';');
  }
}
const catalogs = owner.catalogs();
console.log(JSON.stringify(fingerprints.map((fingerprint, index) => ({
  fingerprint: fingerprint.fingerprint,
  tables: catalogs[index].tables.map(table => table.name),
  expected: fingerprint.tableNames,
}))));`,
      ],
      { cwd: installed, encoding: "utf8" },
    );
    const observed = JSON.parse(result) as {
      fingerprint: string;
      tables: string[];
      expected: string[];
    }[];
    expect(observed).toHaveLength(3);
    for (const store of observed) {
      expect(store.fingerprint).toMatch(/^[a-f0-9]{64}$/u);
      expect(store.tables).toEqual(store.expected);
      expect(store.tables.length).toBeGreaterThan(0);
    }
  } finally {
    for (const bundle of bundles) {
      await bundle[Symbol.asyncDispose]();
    }
  }
});

it("resolves SQLite and PostgreSQL schema catalog asset inputs separately", () => {
  expect(resolveSqliteSchemaAssetInputs().map((file) => path.basename(file))).toEqual([
    "sqlite-agent-catalogs.json",
    "sqlite-client-catalogs.json",
    "sqlite-daemon-catalogs.json",
    "sqlite-memory-catalogs.json",
    "sqlite-state-catalogs.json",
  ]);
  expect(resolvePostgresSchemaAssetInputs().map((file) => path.basename(file))).toEqual([
    "postgres-agent-catalog.json",
    "postgres-state-catalog.json",
  ]);
});

it.each([
  { name: "installed assets", workerChunks: false },
  { name: "sealed worker chunks", workerChunks: true },
])(
  "keeps PostgreSQL expectedCatalog assets lazy from relocated $name",
  async ({ workerChunks }) => {
    const root = fs.realpathSync(createTempDir("postgres-schema-assets-"));
    fs.symlinkSync(path.resolve("node_modules"), path.join(root, "node_modules"), "junction");
    const entry = path.join(root, "entry.ts");
    fs.writeFileSync(
      entry,
      `import { statePostgresRuntime } from ${JSON.stringify(path.resolve("src/state/postgres-schema.generated/runtime.ts"))};
import { agentPostgresRuntime } from ${JSON.stringify(path.resolve("src/state/postgres-schema.generated/agent-runtime.ts"))};
export const sqls = () => [statePostgresRuntime.eagerSql, agentPostgresRuntime.sql];
export const catalogs = () => ({
  state: statePostgresRuntime.expectedCatalog,
  clientCredential: statePostgresRuntime.clientCredentialSource.expectedCatalog,
  agent: agentPostgresRuntime.expectedCatalog,
  memoized:
    statePostgresRuntime.expectedCatalog === statePostgresRuntime.expectedCatalog &&
    statePostgresRuntime.clientCredentialSource.expectedCatalog ===
      statePostgresRuntime.clientCredentialSource.expectedCatalog &&
    agentPostgresRuntime.expectedCatalog === agentPostgresRuntime.expectedCatalog,
});
export { retainUpdateRuntimeImports } from ${JSON.stringify(path.resolve("src/infra/update-retained-runtime-imports.ts"))};
`,
    );
    const outDir = path.join(root, "build");
    const { bundles } = await build({
      config: false,
      entry: workerChunks ? { "worker/worker": entry } : entry,
      outDir,
      platform: "node",
      format: "esm",
      dts: false,
      outExtensions: () => ({ js: ".mjs" }),
      outputOptions: workerChunks
        ? { codeSplitting: false, chunkFileNames: "worker/worker-chunk-[hash].mjs" }
        : undefined,
      plugins: [
        createSqliteSchemaAssetsPlugin(undefined, undefined, { workerChunks }),
        workerChunks ? createWorkerDeployBuildPlugin() : undefined,
      ],
      logLevel: "silent",
    });
    try {
      const installed = path.join(root, "relocated");
      if (workerChunks) {
        expect(fs.readdirSync(outDir)).toEqual(["worker"]);
        expect(
          fs
            .readdirSync(path.join(outDir, "worker"))
            .filter((name) => name.startsWith("worker-chunk-postgres-"))
            .toSorted(),
        ).toEqual([
          "worker-chunk-postgres-agent-catalog.mjs",
          "worker-chunk-postgres-state-catalog.mjs",
        ]);
      } else {
        expect(fs.readdirSync(path.join(outDir, "assets"))).toEqual(["postgres-schema"]);
        expect(fs.readdirSync(path.join(outDir, "assets/postgres-schema")).toSorted()).toEqual([
          "postgres-agent-catalog.json",
          "postgres-state-catalog.json",
        ]);
      }
      fs.renameSync(workerChunks ? path.join(outDir, "worker") : outDir, installed);
      const result = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import fs from 'node:fs';
import path from 'node:path';
const files = ${workerChunks ? "fs.readdirSync('.').filter(name => name.startsWith('worker-chunk-postgres-'))" : "['assets']"};
if (files.length === 0) throw new Error('No PostgreSQL catalog files were emitted');
for (const file of files) fs.renameSync(file, file + '.held');
const owner = await import(${JSON.stringify(workerChunks ? "./worker.mjs" : "./entry.mjs")});
const sqlLengths = owner.sqls().map(sql => sql.length);
for (const file of files) fs.renameSync(file + '.held', file);
const root = process.cwd();
const retained = root + '.retained';
const inventory = fs.readdirSync(root, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name))
  .map(file => ({ sourcePath: file, identityPath: file }));
fs.cpSync(root, retained, { recursive: true });
owner.retainUpdateRuntimeImports([{ sourceRoot: root, destinationRoot: retained }], inventory);
const replacement = JSON.stringify({ expectedCatalog: [], clientCredentialExpectedCatalog: [] });
for (const file of files) {
  if (fs.statSync(file).isDirectory()) {
    for (const entry of fs.readdirSync(file, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) fs.writeFileSync(path.join(entry.parentPath, entry.name), replacement);
    }
  } else {
    fs.writeFileSync(file, 'export default ' + JSON.stringify(replacement) + ';');
  }
}
const catalogs = owner.catalogs();
console.log(JSON.stringify({
  sqlLengths,
  stateCount: catalogs.state.length,
  clientCredentialCount: catalogs.clientCredential.length,
  agentCount: catalogs.agent.length,
  memoized: catalogs.memoized,
}));`,
        ],
        { cwd: installed, encoding: "utf8" },
      );
      const observed = JSON.parse(result) as {
        sqlLengths: number[];
        stateCount: number;
        clientCredentialCount: number;
        agentCount: number;
        memoized: boolean;
      };
      expect(observed.sqlLengths).toHaveLength(2);
      expect(observed.sqlLengths[0]).toBeGreaterThan(0);
      expect(observed.sqlLengths[1]).toBeGreaterThan(0);
      expect(observed.stateCount).toBeGreaterThan(0);
      expect(observed.clientCredentialCount).toBeGreaterThan(0);
      expect(observed.agentCount).toBeGreaterThan(0);
      expect(observed.memoized).toBe(true);
    } finally {
      for (const bundle of bundles) {
        await bundle[Symbol.asyncDispose]();
      }
    }
  },
);
