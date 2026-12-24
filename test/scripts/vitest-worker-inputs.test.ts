import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { planAdaptiveSelection } from "../../scripts/lib/ci-adaptive-selection.mjs";
import {
  collectTestObservations,
  decodeTestObservations,
} from "../../scripts/lib/ci-test-observations.mjs";
import { vitestWorkerRuntimeAssets } from "../../scripts/lib/package-root-modules.mts";
import { collectRuntimeImportClosure } from "../../scripts/lib/runtime-import-closure.mts";
import { createFixtureLifetime } from "../helpers/fixture-lifetime.js";
import { runNodeScript } from "../helpers/run-node-script.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import { createObservationContext } from "./ci-observation-context.test-support.js";
import { writeFixture } from "./vitest-worker-artifacts.test-support.js";

const context = createObservationContext();
const sql = "src/state/openclaw-state-schema.sql";
const catalog = "src/state/postgres-schema.generated/sqlite-state-catalogs.json";
const locale = "ui/src/i18n/.i18n/fr.tm.jsonl";
const owner = { file: "src/fixture.test.ts", project: "fixture", pool: "forks" };

const run = "scripts/lib/vitest-worker-run.mts";
const compilerCacheEnv = {
  CI: "1",
  GITHUB_ACTIONS: "",
  OPENCLAW_VITEST_WORKER_CACHE: "1",
  OPENCLAW_VITEST_COMPILER_TRACE_DIR: "",
  NODE_OPTIONS: "",
  NODE_PATH: "",
  NAPI_RS_NATIVE_LIBRARY_PATH: "",
  NAPI_RS_WASI_FLAVOR: "",
  NAPI_RS_FORCE_WASI: "",
};

function prepareCompilerFixture(directory: string, extraEntries: string[] = []) {
  const root = path.join(directory, "project");
  const sourceRoot = process.cwd();
  const compiler = "scripts/lib/vitest-worker-compiler.mts";
  const inputs = collectRuntimeImportClosure(
    sourceRoot,
    [compiler, run, "scripts/lib/vitest-cli-mode.mts", ...extraEntries],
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
  // Resolve real tools from an ancestor without scanning unrelated workspace packages
  // that can change between the cold build and the warm cache lookup.
  fs.symlinkSync(
    fs.realpathSync("node_modules"),
    path.join(directory, "node_modules"),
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
  return root;
}

it("rebuilds watched SQL and arriving locale inputs through the compiler cache and shadow graph", async ({
  signal,
  onTestFinished,
}) => {
  const lifetime = createFixtureLifetime();
  onTestFinished(() => lifetime.cleanup());
  return lifetime.run(async () => {
    const root = prepareCompilerFixture(lifetime.createTempDir("vitest-worker-inputs-"));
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
        runNodeScript(probe, { ...process.env, ...compilerCacheEnv }, undefined, {
          cwd: root,
          signal,
          maxBuffer: 2 * 1024 * 1024,
          requireProcessTreeExit: process.platform !== "win32",
        }),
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

it("never caches old code for a source edited during its build", async ({
  signal,
  onTestFinished,
}) => {
  const lifetime = createFixtureLifetime();
  onTestFinished(() => lifetime.cleanup());
  return lifetime.run(async () => {
    const root = prepareCompilerFixture(lifetime.createTempDir("vitest-worker-edited-input-"));
    const source = writeFixture(root, "fixture.ts", 'export const value = "before";');
    // buildEnd runs after the compiler read the source and before it writes its outputs.
    writeFixture(
      root,
      "scripts/lib/public-session-card-assets.mts",
      `import fs from 'node:fs';
export const createPublicSessionCardAssetsPlugin = () => ({
  name: 'edit-during-build',
  buildEnd() {fs.writeFileSync(${JSON.stringify(source)}, 'export const value = "after";');},
});`,
    );
    const probe = writeFixture(
      root,
      "probe.mjs",
      `import {spawn} from 'node:child_process';
import {once} from 'node:events';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createVitestWorkerRun} from './${run}';
const owner = createVitestWorkerRun(process.env, undefined, 'runtime');
try {
  const child = spawn(process.execPath, ['--input-type=module','-e', ${JSON.stringify(`import {requestVitestWorkerArtifacts} from './scripts/lib/vitest-worker-artifacts.mts';
try {await requestVitestWorkerArtifacts();}
catch (error) {console.error(error);process.exitCode = 1;}
finally {process.disconnect();}`)}], {stdio:['ignore','ignore','inherit','ipc']});
  const [code] = await owner.borrow(child, once(child,'close'));
  process.exitCode = code;
  if (code === 0) {
    const output = pathToFileURL(path.join(owner.descriptor.directory,'dist/fixture.js')).href;
    console.log((await import(output)).value);
  }
} finally {await owner.dispose();}`,
    );
    const execute = () =>
      lifetime.track(
        runNodeScript(probe, { ...process.env, ...compilerCacheEnv }, undefined, {
          cwd: root,
          signal,
          maxBuffer: 2 * 1024 * 1024,
          requireProcessTreeExit: process.platform !== "win32",
        }),
      );
    const edited = await execute();
    const next = await execute();
    expect(next.stdout.trim(), next.stderr).toBe("after");
    expect(edited.status).not.toBe(0);
    expect(edited.stderr).toContain("Source changed during compiled subprocess invocation");
  });
}, 60_000);

it("keeps compiler evidence distinct from runtime file coverage in a real shadow miss", async ({
  signal,
  onTestFinished,
}) => {
  const lifetime = createFixtureLifetime();
  onTestFinished(() => lifetime.cleanup());
  return lifetime.run(async () => {
    const directory = lifetime.createTempDir("vitest-runtime-inputs-");
    fs.mkdirSync(path.join(process.cwd(), ".artifacts"), { recursive: true });
    const selectorDirectory = lifetime.createTempDir(
      "vitest-parent-inputs-",
      path.join(process.cwd(), ".artifacts"),
    );
    const selector = path.relative(
      process.cwd(),
      writeFixture(
        selectorDirectory,
        "include.json",
        JSON.stringify(["test/scripts/vitest-worker-inputs.test.ts"]),
      ),
    );
    const env = {
      ...createNestedGitEnv(),
      OPENCLAW_VITEST_INCLUDE_FILE: selector,
      OPENCLAW_VITEST_POST_SHARD_INCLUDE_FILE: selector,
    };
    const root = prepareCompilerFixture(directory, [
      "scripts/lib/vitest-resource-reporter.mts",
      "scripts/lib/vitest-worker-bootstrap.mts",
      "test/helpers/vitest-shutdown-command.ts",
    ]);
    for (const name of ["pnpm-workspace.yaml", ".npmrc"]) {
      fs.copyFileSync(path.join(process.cwd(), name), path.join(root, name));
    }
    const runtimeInput = "src/runtime-input.json";
    const valuesFile = path.join(root, "worker-values.jsonl");
    writeFixture(root, runtimeInput, JSON.stringify({ value: 1, kind: "fixture" }));
    writeFixture(
      root,
      "fixture.ts",
      `import fs from 'node:fs';
import {isMainThread,parentPort,workerData} from 'node:worker_threads';
export const marker = 'compiled';
if (!isMainThread) parentPort.postMessage(JSON.parse(fs.readFileSync(workerData, 'utf8')).value);`,
    );
    writeFixture(
      root,
      "src/worker.test.ts",
      `import fs from 'node:fs';
import {once} from 'node:events';
import {Worker} from 'node:worker_threads';
import {expect,it,inject} from 'vitest';
import {marker} from '#compiled-worker';
it('checks the value read inside the compiled worker',async()=>{
  expect(marker).toBe('compiled');
  const worker = new Worker(inject('workerPath'), {workerData:inject('runtimeInput'),execArgv:[]});
  try {
    const [value] = await once(worker,'message');
    fs.appendFileSync(${JSON.stringify(valuesFile)},JSON.stringify(value)+'\\n');
    expect(value).toBe(1);
  }
  finally {await worker.terminate();}
});`,
    );
    writeFixture(
      root,
      "src/import.test.ts",
      `import {expect,it} from 'vitest';
import input from './runtime-input.json';
it('checks the independent static import',()=>expect(input.kind).toBe('fixture'));`,
    );
    writeFixture(
      root,
      "vitest.config.mts",
      `import path from 'node:path';
import {getVitestWorkerDescriptor} from './scripts/lib/vitest-worker-descriptor.mts';
const workerPath = path.join(getVitestWorkerDescriptor().directory,'dist/fixture.js');
export default {
  root:process.cwd(),cacheDir:path.resolve('.artifacts/vite'),
  resolve:{alias:{'#compiled-worker':workerPath}},
  test:{name:'fixture',include:['src/*.test.ts'],pool:'forks',maxWorkers:1,
    experimental:{recordDependencies:true},
    provide:{workerPath,runtimeInput:path.resolve('${runtimeInput}')}}
};`,
    );
    const cli = writeFixture(
      root,
      "observed-cli.mts",
      `import {requestVitestWorkerArtifacts} from './scripts/lib/vitest-worker-artifacts.mts';
await requestVitestWorkerArtifacts();
await import('../node_modules/vitest/vitest.mjs');`,
    );
    const probe = writeFixture(
      root,
      "observed-run.mts",
      `import fs from 'node:fs';
import path from 'node:path';
import {createVitestWorkerRun} from './${run}';
import {runVitestShutdownCommand} from './test/helpers/vitest-shutdown-command.ts';
const owner = createVitestWorkerRun(process.env,undefined,'runtime');
try {
  const result = await runVitestShutdownCommand({workerRun:owner,env:process.env,cwd:process.cwd(),
    args:[${JSON.stringify(cli)},'run','--config','vitest.config.mts','--configLoader','runner',
      '--experimental.recordDependencies','--reporter=default',
      '--reporter=./scripts/lib/vitest-resource-reporter.mts']});
  let manifest;
  try {manifest = JSON.parse(fs.readFileSync(path.join(owner.descriptor.directory,'manifest.json'),'utf8'));}
  catch (cause) {throw new Error(result.stdout + result.stderr, {cause});}
  console.log(JSON.stringify({code:result.code,inputs:Object.keys(manifest.inputs),
    outputs:manifest.outputs,stdout:result.stdout,stderr:result.stderr,
    values:fs.readFileSync(${JSON.stringify(valuesFile)},'utf8').trim().split('\\n').map(value=>JSON.parse(value))}));
} finally {await owner.dispose();}`,
    );
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, stdio: "pipe" });
    writeFixture(root, ".gitignore", "/node_modules\n/.artifacts\n");
    git("init", "-q");
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "runtime dependency fixture",
    );
    const observationDirectory = path.join(root, ".artifacts/observations");
    fs.mkdirSync(observationDirectory, { recursive: true });
    const execute = async () => {
      const result = await lifetime.track(
        runNodeScript(
          probe,
          {
            ...env,
            CI: "1",
            GITHUB_ACTIONS: "",
            GITHUB_REPOSITORY: "example/project",
            OPENCLAW_VITEST_WORKER_CACHE: "1",
            OPENCLAW_VITEST_COMPILER_TRACE_DIR: "",
            OPENCLAW_VITEST_OBSERVATION_DIR: observationDirectory,
            OPENCLAW_VITEST_OBSERVATION_AUDIT_ONLY: "",
            OPENCLAW_VITEST_OBSERVATION_AUDIT_CONFIG: "",
            OPENCLAW_VITEST_INCLUDE_FILE: "",
            OPENCLAW_VITEST_POST_SHARD_INCLUDE_FILE: "",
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
      expect(result.status, result.stderr).toBe(0);
      const observed: {
        code: number;
        inputs: string[];
        outputs: Record<string, string>;
        stdout: string;
        stderr: string;
        values: number[];
      } = JSON.parse(result.stdout.trim());
      const capture = JSON.parse(
        fs.readFileSync(path.join(observationDirectory, "observations.json"), "utf8"),
      );
      return {
        ...observed,
        compilerLog: result.stderr,
        observations: decodeTestObservations(capture.observations),
      };
    };
    const before = await execute();
    expect(before.code, before.stdout + before.stderr).toBe(0);
    expect(before.values).toEqual([1]);
    const rows: (typeof owner & {
      complete: boolean;
      outcome: string;
      dependencies: string[] | null;
      dependencySource?: string;
    })[] = before.observations.invocations[0]!.files;
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.complete && row.outcome === "passed")).toBe(true);
    const worker = rows.find((row) => row.file === "src/worker.test.ts");
    const imported = rows.find((row) => row.file === "src/import.test.ts");
    if (!worker || !imported) {
      throw new Error("Missing fixture observations");
    }
    expect(worker.dependencySource).toBe("vitest-with-compiler-build-inputs");
    expect(imported.dependencySource).toBe("vitest-module-graph");
    expect(worker.dependencies).not.toContain(runtimeInput);
    expect(imported.dependencies).toContain(runtimeInput);
    expect(before.inputs).not.toContain(path.join(root, runtimeInput));
    const files = rows.map(({ file, project, pool }) => ({ file, project, pool }));
    const proposal = planAdaptiveSelection(before.observations, {
      version: 1,
      context: before.observations.context,
      baselineRevision: before.observations.context.revision,
      baselineTree: before.observations.context.tree,
      files,
      changedFiles: [runtimeInput],
      audit: false,
    });
    expect(proposal.fallbackReasons).toEqual([]);
    expect(proposal.candidateFiles).toEqual([
      { ...files.find((file) => file.file === imported.file), reasons: ["dependency-change"] },
    ]);
    expect(proposal.scheduledFiles).toEqual(files);
    writeFixture(root, runtimeInput, JSON.stringify({ value: 2, kind: "fixture" }));
    const after = await execute();
    expect(after.compilerLog).toContain("reused local compiler outputs");
    expect(before.outputs).toHaveProperty("fixture.js", expect.any(String));
    expect(after.outputs["fixture.js"]).toBe(before.outputs["fixture.js"]);
    expect(after.values, "worker must return the changed value").toEqual([1, 2]);
    expect(after.code, after.stdout + after.stderr).toBe(1);
    expect(after.observations.invocations[0]!.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: worker.file, complete: true, outcome: "failed" }),
        expect.objectContaining({ file: imported.file, complete: true, outcome: "passed" }),
      ]),
    );
  });
}, 60_000);
