import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { planAdaptiveSelection } from "../../scripts/lib/ci-adaptive-selection.mjs";
import { collectTestObservations } from "../../scripts/lib/ci-test-observations.mjs";
import { vitestWorkerRuntimeAssets } from "../../scripts/lib/package-root-modules.mts";
import { collectRuntimeImportClosure } from "../../scripts/lib/runtime-import-closure.mts";
import { createFixtureLifetime } from "../helpers/fixture-lifetime.js";
import { runNodeScript } from "../helpers/run-node-script.js";
import { writeFixture } from "./vitest-worker-artifacts.test-support.js";

const context = {
  repository: "example/project",
  revision: "a".repeat(40),
  tree: "b".repeat(40),
  configDigest: "c".repeat(64),
  lockDigest: "d".repeat(64),
  environmentDigest: "e".repeat(64),
};
const sql = "src/state/openclaw-state-schema.sql";
const catalog = "src/state/postgres-schema.generated/sqlite-state-catalogs.json";
const locale = "ui/src/i18n/.i18n/fr.tm.jsonl";
const owner = { file: "src/fixture.test.ts", project: "fixture", pool: "forks" };

it("rebuilds watched SQL and arriving locale inputs through the compiler cache and shadow graph", async ({
  signal,
  onTestFinished,
}) => {
  const lifetime = createFixtureLifetime();
  onTestFinished(() => lifetime.cleanup());
  return lifetime.run(async () => {
    const root = lifetime.createTempDir("vitest-worker-inputs-");
    const sourceRoot = process.cwd();
    const compiler = "scripts/lib/vitest-worker-compiler.mts";
    const run = "scripts/lib/vitest-worker-run.mts";
    const inputs = collectRuntimeImportClosure(
      sourceRoot,
      [compiler, run, "scripts/lib/vitest-cli-mode.mts"],
      {
        includeDynamicImports: true,
      },
    );
    for (const name of new Set([
      ...inputs,
      ...vitestWorkerRuntimeAssets,
      "package.json",
      "pnpm-lock.yaml",
      "tsconfig.json",
      "src/cli/daemon-cli.ts",
      "src/gateway/control-ui-public-session-card-render.ts",
      "src/agents/prepared-model-catalog.worker.ts",
      "src/infra/sqlite-store.worker.ts",
      "src/state/openclaw-state.worker.ts",
      "src/commands/doctor-database-engine-inspection.worker.ts",
      "src/snapshot/database-backup.worker.ts",
      "src/infra/database-engine/port-command.entry.worker.ts",
    ])) {
      const target = path.join(root, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(sourceRoot, name), target);
    }
    fs.symlinkSync(
      fs.realpathSync("node_modules"),
      path.join(root, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
    writeFixture(
      root,
      "scripts/lib/runtime-process-build-entries.mts",
      'export const runtimeProcessBuildEntries = { fixture: "fixture.ts" };',
    );
    writeFixture(
      root,
      "scripts/lib/vitest-worker-build-entries.mts",
      "export const vitestWorkerBuildEntries = {}; export const preservedModuleBuildSources = []; export const preservedModuleBuildAssets = [];",
    );
    writeFixture(
      root,
      "scripts/lib/vitest-worker-declarations.mts",
      "export const runtimeProcessDeclarationEntries = {}; export const vitestWorkerDeclarationEntries = {};",
    );
    writeFixture(
      root,
      "scripts/lib/managed-handoff-build-config.mts",
      "export const createManagedHandoffBuildConfigs = () => [];",
    );
    writeFixture(
      root,
      "src/state/openclaw-state-schema.ts",
      "export const OPENCLAW_STATE_SCHEMA_SQL = '';",
    );
    writeFixture(
      root,
      "src/gateway/control-ui-public-session-locales.ts",
      "export const PUBLIC_SESSION_LOCALES = {};",
    );
    writeFixture(
      root,
      "src/state/postgres-schema.generated/sqlite-state-catalogs.ts",
      `import {createRequire} from 'node:module';
export const catalog = createRequire(import.meta.url)('./sqlite-state-catalogs.json');`,
    );
    writeFixture(root, sql, "SELECT 'first';");
    writeFixture(root, catalog, JSON.stringify({ version: 1 }));
    writeFixture(
      root,
      "fixture.ts",
      `import {parentPort} from 'node:worker_threads';
import {OPENCLAW_STATE_SCHEMA_SQL} from './src/state/openclaw-state-schema.ts';
import {PUBLIC_SESSION_LOCALES} from './src/gateway/control-ui-public-session-locales.ts';
import {catalog} from './src/state/postgres-schema.generated/sqlite-state-catalogs.ts';
parentPort.postMessage({sql:OPENCLAW_STATE_SCHEMA_SQL,locale:PUBLIC_SESSION_LOCALES.fr,catalog});`,
    );
    const probe = writeFixture(
      root,
      "probe.mjs",
      `import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {createVitestWorkerRun} from './${run}';
const owner = createVitestWorkerRun(process.env, undefined, 'runtime');
try {
  const child = spawn(process.execPath, ['--input-type=module','-e', ${JSON.stringify(`import {once} from 'node:events';
import path from 'node:path';
import {Worker} from 'node:worker_threads';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {VITEST_WORKER_PREPARE_REQUEST,VITEST_WORKER_PREPARE_REPLY} from './scripts/lib/vitest-worker-artifacts.mts';
const response = new Promise(resolve=>{
  const onMessage = message=>{
    if (message?.type !== VITEST_WORKER_PREPARE_REPLY) return;
    process.off('message',onMessage);
    resolve(message);
  };
  process.on('message',onMessage);
});
process.send({type:VITEST_WORKER_PREPARE_REQUEST,sourceDependencies:true});
const reply = await response;
if (reply.error) throw new Error(reply.error);
const workerUrl = pathToFileURL(process.argv[1]);
const worker = new Worker(workerUrl, {execArgv:[]});
try {
  const [value] = await once(worker, 'message');
  console.log(JSON.stringify({value,output:path.relative(process.cwd(),fileURLToPath(workerUrl)).split(path.sep).join('/'),sourceDependencies:reply.sourceDependencies}));
} finally {await worker.terminate();process.disconnect();}`)}, path.join(owner.descriptor.directory,'dist/fixture.js')], {stdio:['ignore','inherit','inherit','ipc']});
  const [code] = await owner.borrow(child, once(child,'close'));
  assert.equal(code,0);
  const manifest = JSON.parse(fs.readFileSync(path.join(owner.descriptor.directory,'manifest.json'),'utf8'));
  console.log(JSON.stringify({inputs:Object.fromEntries(${JSON.stringify([sql, catalog, locale])}.map(file=>[path.join(process.cwd(),file),manifest.inputs[path.join(process.cwd(),file)]]))}));
} finally {await owner.dispose();}`,
    );
    const execute = async () => {
      const result = await lifetime.track(
        runNodeScript(
          probe,
          {
            ...process.env,
            CI: "1",
            GITHUB_ACTIONS: "",
            OPENCLAW_VITEST_WORKER_CACHE: "1",
            OPENCLAW_VITEST_COMPILER_TRACE_DIR: "",
            NODE_OPTIONS: "",
            NODE_PATH: "",
            NAPI_RS_NATIVE_LIBRARY_PATH: "",
            NAPI_RS_WASI_FLAVOR: "",
            NAPI_RS_FORCE_WASI: "",
          },
          undefined,
          {
            cwd: root,
            signal,
            maxBuffer: 2 * 1024 * 1024,
            requireProcessTreeExit: process.platform !== "win32",
          },
        ),
      );
      expect(result.error, result.stderr).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      const [observed, manifest] = result.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      return { ...observed, ...manifest, stderr: result.stderr };
    };
    const first = await execute();
    expect(first.value).toEqual({ sql: "SELECT 'first';", locale: {}, catalog: { version: 1 } });
    expect(first.inputs[path.join(root, locale)]).toBeNull();
    const restored = await execute();
    expect(restored.stderr).toContain("reused local compiler outputs");
    expect(restored.value).toEqual(first.value);
    expect(restored.sourceDependencies).toEqual(first.sourceDependencies);
    let baseline = restored;
    for (const [changed, bytes, expected] of [
      [
        locale,
        JSON.stringify({
          cache_key: "publicReader.copy",
          segment_id: "publicReader.copy",
          source_path: "fixture.ts",
          src_lang: "en",
          tgt_lang: "fr",
          text: "Copy",
          text_hash: createHash("sha256").update("Copy").digest("hex"),
          translated: "Copier",
          updated_at: "2026-01-01T00:00:00Z",
        }) + "\n",
        { sql: "SELECT 'first';", locale: { copy: "Copier" }, catalog: { version: 1 } },
      ],
      [
        sql,
        "SELECT 'second';",
        { sql: "SELECT 'second';", locale: { copy: "Copier" }, catalog: { version: 1 } },
      ],
      [
        catalog,
        JSON.stringify({ version: 2 }),
        { sql: "SELECT 'second';", locale: { copy: "Copier" }, catalog: { version: 2 } },
      ],
    ] as const) {
      const inventory = {
        version: 1,
        invocation: "fixture",
        runtime: "node",
        runtimeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        dependencyRoot: "",
        files: [owner],
      };
      const observations = collectTestObservations(
        [
          `[vitest:inventory] ${JSON.stringify(inventory)}`,
          `[vitest:module] ${JSON.stringify({ invocation: "fixture", ...owner, observationFile: owner.file, state: "passed", cases: { passed: 1, failed: 0, skipped: 0, pending: 0 } })}`,
          `[vitest:run] ${JSON.stringify({ invocation: "fixture", reason: "passed", files: 1, unhandledErrors: 0 })}`,
        ].join("\n"),
        context,
        {
          version: 1,
          projects: { fixture: { modules: [baseline.output], files: { [owner.file]: [0] } } },
        },
        baseline.sourceDependencies,
      );
      expect(observations.invocations[0]?.files[0]?.dependencies).toEqual(
        expect.arrayContaining([sql, catalog, locale]),
      );
      const plan = planAdaptiveSelection(observations, {
        version: 1,
        context,
        baselineRevision: context.revision,
        baselineTree: context.tree,
        files: [owner],
        changedFiles: [changed],
        audit: false,
      });
      expect(plan.fallbackReasons).toEqual([]);
      expect(plan.candidateFiles).toEqual([{ ...owner, reasons: ["dependency-change"] }]);
      writeFixture(root, changed, bytes);
      const updated = await execute();
      expect(updated.stderr).toContain("cache miss reason: input-validation");
      expect(updated.value).toEqual(expected);
      expect(updated.inputs[path.join(root, changed)]).toBe(
        createHash("sha256").update(bytes).digest("hex"),
      );
      baseline = updated;
    }
  });
}, 60_000);
