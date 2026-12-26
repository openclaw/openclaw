import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnOwnedVitestProcess } from "../../scripts/lib/vitest-process.mts";
import type { VitestWorkerRun } from "../../scripts/lib/vitest-worker-run.mts";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import {
  fixtureReceiptClientSource,
  type FixtureReceiptChannel,
} from "../helpers/fixture-receipts.js";
import { withinTest } from "../helpers/promise.js";
import { packageContractTestFiles } from "../vitest/vitest.package-contract-paths.mjs";
import { testRunnerFixtureEnv } from "./prepared-script-wrapper.test-support.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const configs = [
  "test/vitest/vitest.unit-fast-isolated.config.ts",
  "test/vitest/vitest.agents-embedded-agent.config.ts",
];
export const reportChunkTestFiles: readonly string[] = Array.from(
  { length: 11 },
  (_, index) => `extensions/telegram/src/owned-${String(index).padStart(2, "0")}.test.ts`,
);

export type ReportFixtureMode =
  | "overlap"
  | "serial"
  | "file-list"
  | "mixed-list"
  | "invalid-list"
  | "bench-filter"
  | "parallel"
  | "automatic"
  | "grouped"
  | "grouped-conflict"
  | "nested-shared-leaf"
  | "nested-shared-leaf-name-drift"
  | "nested-shared-leaf-root-drift"
  | "batch"
  | "batch-real-home"
  | "batch-parallel"
  | "batch-failure"
  | "batch-fail-fast"
  | "batch-cancel"
  | "failure"
  | "fail-fast"
  | "unhandled"
  | "ignored-unhandled"
  | "empty"
  | "empty-selection"
  | "changed-selection"
  | "changed-package"
  | "retry"
  | "watchdog"
  | "cancel"
  | "missing"
  | "corrupt"
  | "merge-failure"
  | "child-write"
  | "final-write"
  | "publish-write"
  | "identity"
  | "config-load-once"
  | "async-plugin"
  | "batch-async-plugin"
  | "pool-identity"
  | "config-error"
  | "suite-error"
  | "metadata"
  | "coverage-missing"
  | "teardown-timeout"
  | "single"
  | "tuple"
  | "dotted"
  | "chunks";

export function createVitestReportFixture(
  root: string,
  observation: { receipts: FixtureReceiptChannel; signal: AbortSignal },
  evidence = path.join(root, "reports"),
  compileCache = path.join(root, "node-compile-cache"),
  workers?: VitestWorkerRun,
) {
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(evidence, { recursive: true });
  const write = (file: string, contents: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  };
  const writeConfig = (file: string, name: string, source: string, fsModuleCache = false) => {
    write(
      file,
      `${source}
config.cacheDir = ${JSON.stringify(path.join(root, "vite-" + name))};
Object.assign(config.test, {cache:false, fsModuleCache:${fsModuleCache}, fsModuleCachePath:${JSON.stringify(path.join(root, "fs-cache-" + name))}});
export default config;`,
    );
  };
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: path.join(root, "home"),
    OPENCLAW_HOME: path.join(root, "home"),
    OPENCLAW_STATE_DIR: path.join(root, "state"),
    OPENCLAW_CONFIG_PATH: path.join(root, "config/openclaw.json"),
    OPENCLAW_WORKSPACE_DIR: path.join(root, "workspace"),
    TMPDIR: path.join(root, "tmp"),
    TMP: path.join(root, "tmp"),
    TEMP: path.join(root, "tmp"),
    XDG_CONFIG_HOME: path.join(root, "xdg/config"),
    XDG_CACHE_HOME: path.join(root, "xdg/cache"),
    XDG_DATA_HOME: path.join(root, "xdg/data"),
    XDG_STATE_HOME: path.join(root, "xdg/state"),
    XDG_RUNTIME_DIR: path.join(root, "xdg/runtime"),
    TSX_TSCONFIG_PATH: path.join(repoRoot, "tsconfig.json"),
    TSX_DISABLE_CACHE: "1",
    NODE_COMPILE_CACHE: compileCache,
    COREPACK_ENABLE_NETWORK: "0",
    GIT_OPTIONAL_LOCKS: "0",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    TZ: "UTC",
    OPENCLAW_TEST_PROJECTS_TIMINGS: "0",
    OPENCLAW_VITEST_RUNTIME: process.versions.bun ? "bun" : "node",
    ...(process.versions.bun ? { OPENCLAW_BUN_PATH: process.execPath } : {}),
    OPENCLAW_VITEST_MAX_WORKERS: "1",
    OPENCLAW_VITEST_FS_MODULE_CACHE_PATH: path.join(root, "cache"),
    OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS: "20000",
  };
  for (const [key, value] of Object.entries(env)) {
    if (value?.startsWith(root) && key !== "OPENCLAW_CONFIG_PATH") {
      fs.mkdirSync(value, { recursive: true });
    }
  }
  write(env.OPENCLAW_CONFIG_PATH!, "{}");

  return async (
    mode: ReportFixtureMode,
    options: {
      nativeArgs?: string[];
      implicitRun?: boolean;
      wrapperArgs?: string[];
      entry?: "projects" | "batch-cli";
      report?: boolean;
      configOutput?: boolean;
      crashSignal?: "SIGABRT" | "SIGKILL";
      finalIndexFailure?: boolean;
      validatorOutput?: boolean;
      env?: NodeJS.ProcessEnv;
    } = {},
  ) => {
    const deadline = performance.now() + 45000;
    if (
      [
        "config-load-once",
        "async-plugin",
        "batch-async-plugin",
        "serial",
        "grouped",
        "grouped-conflict",
      ].includes(mode) ||
      mode.startsWith("nested-shared-leaf")
    ) {
      const modules = path.join(root, "node_modules");
      fs.mkdirSync(modules);
      fs.symlinkSync(
        path.join(repoRoot, "node_modules/vitest"),
        path.join(modules, "vitest"),
        "junction",
      );
      write(path.join(root, "package.json"), '{"private":true,"type":"module"}');
      write(path.join(modules, ".vitest-cache/canary"), "another cache owner");
      write(path.join(modules, ".vite/canary"), "another result-cache owner");
      write(
        path.join(modules, ".vitest-cache/_metadata.json"),
        '{"lockfileHash":"unrelated-owner"}',
      );
    } else {
      fs.symlinkSync(
        path.join(repoRoot, "node_modules"),
        path.join(root, "node_modules"),
        "junction",
      );
    }
    const output = path.join(evidence, "result.json");
    const entryHooks: string[] = [];
    const entrySetup: string[] = [];
    if (options.finalIndexFailure) {
      const preload = path.join(root, "final-index-failure.mjs");
      write(
        preload,
        `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const write = fs.writeFileSync;
fs.writeFileSync = (file, data, ...args) => {
  if (String(file).endsWith("/index.json") && typeof data === "string" && JSON.parse(data).complete) {
    write(String(file) + ".final-write-attempt", data);
    throw new Error("owned final index write failure");
  }
  return write(file, data, ...args);
};
syncBuiltinESMExports();`,
      );
      entryHooks.push(preload);
    }
    const ready = path.join(root, "ready");
    if (options.configOutput) {
      write(path.join(root, "config-coverage/canary"), "retained");
    }
    if (mode === "watchdog") {
      const preload = path.join(root, "watchdog-startup.mjs");
      write(
        preload,
        `import fs from 'node:fs';import path from 'node:path';
const output=process.argv.find(arg=>arg.startsWith('--outputFile.json='))?.slice('--outputFile.json='.length);
if(output&&path.basename(path.dirname(output))==='1'&&process.argv.some(arg=>arg.endsWith(${JSON.stringify(configs[0])}))){fs.writeFileSync(${JSON.stringify(path.join(root, "cold-started"))},'started');await new Promise(resolve=>setTimeout(resolve,3000));}`,
      );
      env.NODE_OPTIONS = `--import=${pathToFileURL(preload).href}`;
    }
    const done = path.join(root, "beta.done");
    const events = path.join(evidence, "executed.jsonl");
    const configLoads = path.join(evidence, "config-loads.txt");
    const realHomeReplay = mode === "batch-real-home";
    if (realHomeReplay) {
      env.USERPROFILE = env.HOME;
      env.OPENCLAW_LIVE_TEST = "1";
      env.OPENCLAW_LIVE_USE_REAL_HOME = "1";
      env.OPENCLAW_LIVE_TEST_QUIET = "1";
      env.OPENCLAW_VITEST_INCLUDE_FILE = path.join(root, "includes.json");
      write(
        env.OPENCLAW_VITEST_INCLUDE_FILE,
        JSON.stringify([path.join(root, "alpha.test.ts"), path.join(root, "beta.test.ts")]),
      );
      write(path.join(env.HOME!, "canary"), "synthetic caller home\n");
    }
    const isParallel = ["parallel", "batch-parallel", "failure", "overlap"].includes(mode);
    const releaseAfterBeta = ["parallel", "batch-parallel", "automatic"].includes(mode);
    const testFiles =
      mode === "automatic"
        ? [
            "src/utils.test.ts",
            "src/agents/embedded-agent-runner/model-resolution-consistency.test.ts",
          ]
        : mode === "changed-package"
          ? packageContractTestFiles
          : mode === "file-list" || mode === "changed-selection"
            ? ["src/commands/models.set.e2e.test.ts", "beta.test.ts"]
            : mode === "bench-filter"
              ? ["bench.test.ts", "beta.test.ts"]
              : ["alpha.test.ts", "beta.test.ts"];
    const mergeAfterJoins = path.join(evidence, "merge-after-joins");
    const asyncPlugin = mode.endsWith("async-plugin");
    if (asyncPlugin) {
      write(path.join(root, "async-plugin-name.mjs"), "export const suffix = 'fixture';");
      write(
        path.join(root, "async-plugin.mjs"),
        `import fs from 'node:fs';import {suffix} from './async-plugin-name.mjs';export function pluginFor(name){return {name:'async-'+suffix,configResolved(){fs.appendFileSync(${JSON.stringify(path.join(evidence, "async-plugin-loads.txt"))},name+'\\n');}};}`,
      );
    }
    for (const [index, name] of ["alpha", "beta"].entries()) {
      const prelude = `import fs from 'node:fs';
${mode === "watchdog" ? "import path from 'node:path';" : ""}
${mode === "teardown-timeout" && index === 0 ? "setInterval(()=>{},1000);" : ""}
const merging = process.argv.includes('--mergeReports');
${mode === "automatic" ? `if(merging){for(const line of fs.readFileSync(${JSON.stringify(events)},'utf8').trim().split('\\n')){const {pid}=JSON.parse(line);try{process.kill(pid,0);}catch(error){if(error.code==='ESRCH')continue;throw error;}throw new Error('report replay began before test worker joined');}fs.writeFileSync(${JSON.stringify(mergeAfterJoins)},'joined');}` : ""}
${mode === "config-load-once" ? `if(merging)fs.appendFileSync(${JSON.stringify(configLoads)},${JSON.stringify(name + "\n")});` : ""}
${options.crashSignal && index === 0 ? `if(!merging){process.kill(process.pid,${JSON.stringify(options.crashSignal)});await new Promise(()=>setInterval(()=>{},1000));}` : ""}
const output = process.argv.find(arg => arg.startsWith('--outputFile.json='))?.slice('--outputFile.json='.length);
${mode === "coverage-missing" && index === 0 ? `if(!merging)process.once('exit',()=>{const dir=process.argv.find(arg=>arg.startsWith('--coverage.reportsDirectory='))?.split('=').slice(1).join('=');if(dir&&fs.existsSync(dir+'/lcov.info')){fs.copyFileSync(dir+'/lcov.info',dir+'/lcov.info.native-original');fs.unlinkSync(dir+'/lcov.info');}});` : ""}
${mode === "merge-failure" ? `if(merging)throw new Error('owned native merge failure');` : ""}
${mode === "config-error" && index === 1 ? "throw new Error('owned configuration failure');" : ""}
${mode === "final-write" ? `if(merging&&output)fs.mkdirSync(output);` : ""}
${mode === "child-write" && index === 0 ? `if(!merging&&output)fs.mkdirSync(output);` : ""}
${mode === "watchdog" && index === 0 ? "if(!merging&&output&&path.basename(path.dirname(output))==='1'){await new Promise(()=>setInterval(()=>{},1000));}" : ""}
${["missing", "corrupt"].includes(mode) && index === 0 ? `if(!merging)process.once('exit',()=>{const file=${mode === "missing" ? "output" : "process.argv.find(arg=>arg.startsWith('--outputFile.blob='))?.slice('--outputFile.blob='.length)"};if(file&&fs.existsSync(file)){fs.copyFileSync(file,file+'.native-original');${mode === "missing" ? "fs.unlinkSync(file)" : "fs.writeFileSync(file,'owned corruption')"};}});` : ""}
`;
      writeConfig(
        path.join(root, configs[index]!),
        name,
        prelude +
          `const config = {root:${JSON.stringify(root)},${asyncPlugin ? `plugins:[import('../../async-plugin.mjs').then(({pluginFor})=>pluginFor(${JSON.stringify(name)}))],` : mode === "config-load-once" ? `plugins:[{name:'derive-project-name',config(){return {test:{name:${JSON.stringify(name)}}}}}],` : ""}test:{name:${mode === "config-load-once" ? "undefined" : mode === "identity" ? `merging?'changed-${name}':'${name}'` : JSON.stringify(name)},include:[${mode === "empty" ? "'absent.test.ts'" : JSON.stringify(testFiles[index])}],${mode === "empty" ? "passWithNoTests:true," : ""}${mode === "ignored-unhandled" ? "dangerouslyIgnoreUnhandledErrors:true," : ""}pool:${mode === "pool-identity" ? "merging?'threads':'forks'" : "'forks'"},maxWorkers:1,fileParallelism:false,teardownTimeout:1000,${["metadata", "coverage-missing"].includes(mode) ? "coverage:{provider:'v8',include:['covered.ts'],reporter:['json','lcov']}," : ""}${options.configOutput ? `coverage:{enabled:true,provider:'v8',reportsDirectory:${JSON.stringify(path.join(root, "config-coverage"))}},reporters:[['json',{outputFile:${JSON.stringify(path.join(evidence, "config-output.json"))}}]],` : ""}${mode === "tuple" ? `reporters:[['json',{outputFile:${JSON.stringify(path.join(evidence, "tuple.json"))}}]],` : ""}}};`,
        mode === "config-load-once",
      );
      const failure =
        (["failure", "batch-failure"].includes(mode) && index === 1) ||
        (["fail-fast", "batch-fail-fast"].includes(mode) && index === 0);
      const body = `import fs from 'node:fs';import {test,expect,describe,afterAll} from 'vitest';
${releaseAfterBeta || (["cancel", "batch-cancel"].includes(mode) && index === 0) ? fixtureReceiptClientSource(observation.receipts.endpoint) : ""}
${realHomeReplay ? "import {homedir} from 'node:os';" : ""}
${["metadata", "coverage-missing"].includes(mode) ? "import {classify} from './covered';" : ""}
let attempt=0;
test('${name}/one',${mode === "retry" && index === 0 ? "{retry:1}," : ""}async()=>{
 fs.appendFileSync(${JSON.stringify(events)},JSON.stringify({name:'${name}/one',pid:process.pid})+'\\n');
 ${mode === "automatic" ? `expect(fs.existsSync(${JSON.stringify(output)})).toBe(false);` : ""}
 ${realHomeReplay ? `expect(process.env.HOME).toBe(${JSON.stringify(env.HOME)});expect(homedir()).toBe(${JSON.stringify(env.HOME)});` : ""}
 ${releaseAfterBeta && index === 0 ? `await awaitRelease(${JSON.stringify(ready)},'beta-done');` : ""}
 ${["cancel", "batch-cancel"].includes(mode) && index === 0 ? `fs.writeFileSync(${JSON.stringify(ready)},String(process.pid));sendReceipt(${JSON.stringify(ready)},'ready');await new Promise(()=>setInterval(()=>{},1000));` : ""}
 ${["unhandled", "ignored-unhandled"].includes(mode) && index === 1 ? "void Promise.reject(new Error('owned unhandled rejection'));await new Promise(resolve=>setImmediate(resolve));" : ""}
 ${["metadata", "coverage-missing"].includes(mode) ? `expect(classify(${index})).toMatchInlineSnapshot(${JSON.stringify(index === 0 ? '"zero"' : '"one"')});` : mode === "overlap" ? "expect(0, 'independent failure pid='+process.pid).toBe(1);" : mode === "retry" && index === 0 ? "expect(++attempt).toBe(2);" : `expect(1).toBe(${failure ? 2 : 1});`}
 ${index === 1 ? `fs.writeFileSync(${JSON.stringify(done)},'done');${releaseAfterBeta ? `sendReceipt(${JSON.stringify(done)},'done');` : ""}` : ""}
});
${index === 0 ? "test('alpha/two',()=>expect(2).toBe(2));" : "test.skip('beta/skip',()=>{});test.todo('beta/todo');"}`;
      write(path.join(root, testFiles[index]!), body);
      if (mode === "suite-error" && index === 1) {
        fs.appendFileSync(
          path.join(root, `${name}.test.ts`),
          "\ndescribe('broken suite',()=>{test('body',()=>{});afterAll(()=>{throw new Error('owned suite failure')});});",
        );
      }
    }
    write(
      path.join(root, "covered.ts"),
      "export function classify(n:number){return n===0?'zero':'one'}",
    );
    if (mode === "file-list" || mode === "changed-selection") {
      write(
        path.join(root, "test/vitest/vitest.e2e.config.ts"),
        fs.readFileSync(path.join(root, configs[0]!), "utf8"),
      );
    }
    if (mode === "mixed-list" || mode === "invalid-list") {
      write(
        path.join(root, "test/vitest/vitest.ui-e2e.config.ts"),
        fs.readFileSync(path.join(root, configs[0]!), "utf8"),
      );
    }
    let targets =
      mode === "automatic"
        ? testFiles
        : mode === "file-list"
          ? [testFiles[0]!]
          : mode === "single" || mode === "bench-filter"
            ? [configs[0]!]
            : [...configs];
    if (mode === "mixed-list") {
      targets.push("test/vitest/vitest.ui-e2e.config.ts");
    }
    if (mode === "invalid-list") {
      targets = [configs[0]!, "test/vitest/vitest.ui-e2e.config.ts"];
    }
    if (mode === "empty-selection" || mode === "changed-selection" || mode === "changed-package") {
      targets = [];
      write(path.join(root, ".gitignore"), "*\n");
      for (const gitArgs of [
        ["init", "--quiet"],
        ["add", "--force", ".gitignore", ...(mode === "empty-selection" ? [] : [testFiles[0]!])],
        [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "--quiet",
          "--allow-empty",
          "-m",
          "fixture",
        ],
      ]) {
        const result = spawnSync("git", gitArgs, {
          cwd: root,
          env: { ...env, GIT_CONFIG_NOSYSTEM: "1" },
          encoding: "utf8",
        });
        if (result.status !== 0) {
          throw new Error(result.stderr || String(result.error));
        }
      }
      if (mode !== "empty-selection") {
        fs.appendFileSync(path.join(root, testFiles[0]!), "\n// changed fixture\n");
        const config =
          mode === "changed-package"
            ? "test/vitest/vitest.package-contract.config.ts"
            : "test/vitest/vitest.e2e.config.ts";
        if (mode === "changed-selection") {
          write(
            path.join(root, "src/commands/unchanged.e2e.test.ts"),
            "import {test} from 'vitest';test('unchanged',()=>{});",
          );
        }
        for (const selectedConfig of mode === "changed-package"
          ? ["test/vitest/vitest.e2e.config.ts", config]
          : [config]) {
          writeConfig(
            path.join(root, selectedConfig),
            path.basename(selectedConfig),
            `import ownedConfig from ${JSON.stringify(pathToFileURL(path.join(repoRoot, selectedConfig)).href)};const config = {...ownedConfig,root:${JSON.stringify(root)},test:{...ownedConfig.test,root:${JSON.stringify(root)},dir:${JSON.stringify(root)},globalSetup:[],setupFiles:[],maxWorkers:1}};`,
          );
        }
      }
    }
    const originalSource =
      mode === "file-list" ? fs.readFileSync(path.join(root, testFiles[0]!)) : undefined;
    if (mode === "grouped" || mode === "grouped-conflict") {
      const leaf = "test/vitest/vitest.alpha.config.ts";
      writeConfig(
        path.join(root, leaf),
        "grouped-alpha",
        `const config = {test:{name:'alpha',include:[${JSON.stringify(path.join(root, "alpha.test.ts"))}],pool:'threads',maxWorkers:1}};`,
      );
      writeConfig(
        path.join(root, configs[1]!),
        "beta",
        `const config = {test:{name:'beta',include:[${JSON.stringify(mode === "grouped-conflict" ? path.join(root, "beta.test.ts") : "beta.test.ts")}],pool:'forks',maxWorkers:1}};`,
      );
      writeConfig(
        path.join(root, configs[0]!),
        "alpha",
        `const config = {root:${JSON.stringify(root)},test:{projects:${JSON.stringify([leaf, configs[1]])}}};`,
      );
    }
    if (mode.startsWith("nested-shared-leaf")) {
      const alpha = path.join(root, "test/vitest/vitest.alpha.config.ts");
      const beta = path.join(root, "test/vitest/vitest.beta.config.ts");
      const inner = path.join(root, "test/vitest/vitest.inner.config.ts");
      const outer = path.join(root, "test/vitest/vitest.outer.config.ts");
      const other = path.join(root, "test/vitest/vitest.other.config.ts");
      const changedRoot = path.join(root, "changed-root");
      fs.mkdirSync(changedRoot);
      writeConfig(
        alpha,
        "nested-alpha",
        `import fs from 'node:fs';const merging=process.argv.includes('--mergeReports');if(merging)fs.appendFileSync(${JSON.stringify(configLoads)},'alpha\\n');const config = {root:${JSON.stringify(root)},plugins:[{name:'derive-alpha-identity',enforce:'post',config(){const root=merging&&${JSON.stringify(mode === "nested-shared-leaf-root-drift")}?${JSON.stringify(changedRoot)}:${JSON.stringify(root)};return {root,test:{root,name:merging&&${JSON.stringify(mode === "nested-shared-leaf-name-drift")}?'changed-alpha':'alpha',pool:'threads'}}}}],test:{include:[${JSON.stringify(path.join(root, "alpha.test.ts"))}],maxWorkers:1,fileParallelism:false}};`,
      );
      writeConfig(
        beta,
        "nested-beta",
        `import fs from 'node:fs';const merging=process.argv.includes('--mergeReports');if(merging)fs.appendFileSync(${JSON.stringify(configLoads)},'beta\\n');const config = {root:${JSON.stringify(root)},test:{name:'beta',include:[${JSON.stringify(path.join(root, "beta.test.ts"))}],projects:[${JSON.stringify(beta)}],pool:'forks',maxWorkers:1,fileParallelism:false}};`,
      );
      writeConfig(
        inner,
        "nested-inner",
        `const config = {root:${JSON.stringify(root)},test:{name:'inner',projects:[${JSON.stringify(alpha)}]}};`,
      );
      writeConfig(
        outer,
        "nested-outer",
        `const config = {root:${JSON.stringify(root)},test:{name:'outer',projects:[${JSON.stringify(inner)}]}};`,
      );
      writeConfig(
        other,
        "nested-other",
        `const config = {root:${JSON.stringify(root)},test:{name:'other',projects:[${JSON.stringify(alpha)}]}};`,
      );
      writeConfig(
        path.join(root, configs[0]!),
        "alpha",
        `const config = {root:${JSON.stringify(root)},test:{projects:[${JSON.stringify(outer)}]}};`,
      );
      writeConfig(
        path.join(root, configs[1]!),
        "beta",
        `const config = {root:${JSON.stringify(root)},test:{projects:[${JSON.stringify(other)},${JSON.stringify(beta)}]}};`,
      );
    }
    if (mode === "chunks") {
      const files = reportChunkTestFiles;
      for (const [i, file] of files.entries()) {
        write(
          path.join(root, file),
          `import {test,expect} from 'vitest';test('chunk/${String(i).padStart(2, "0")}',()=>expect(1).toBe(1));`,
        );
      }
      writeConfig(
        path.join(root, "test/vitest/vitest.extension-telegram.config.ts"),
        "chunks",
        `import fs from 'node:fs';const file=process.env.OPENCLAW_VITEST_INCLUDE_FILE;const config = {root:${JSON.stringify(root)},test:{name:'chunks',include:file?JSON.parse(fs.readFileSync(file,'utf8')):${JSON.stringify(files)},pool:'forks',maxWorkers:1}};`,
      );
      env.OPENCLAW_VITEST_INCLUDE_FILE = path.join(root, "includes.json");
      write(env.OPENCLAW_VITEST_INCLUDE_FILE, JSON.stringify(files));
      targets = ["test/vitest/vitest.extension-telegram.config.ts"];
    }
    const configLoader = `--configLoader=${realHomeReplay ? "runner" : "native"}`;
    const args = [
      "--reporter=verbose",
      "--reporter=json",
      configLoader,
      mode === "dotted" ? `--outputFile.json=${output}` : `--outputFile=${output}`,
    ];
    if (options.report === false) {
      args.splice(0, args.length, configLoader);
    }
    args.push(...(options.nativeArgs ?? []));
    if (mode === "dotted") {
      args.push("--reporter", "json");
    }
    if (["metadata", "coverage-missing"].includes(mode)) {
      args.push("--coverage");
    }
    if (mode === "publish-write") {
      fs.mkdirSync(output);
      write(path.join(output, "old"), "old");
    } else if (
      [
        "missing",
        "corrupt",
        "merge-failure",
        "final-write",
        "identity",
        "pool-identity",
        "nested-shared-leaf-name-drift",
        "nested-shared-leaf-root-drift",
        "config-error",
      ].includes(mode)
    ) {
      write(output, "old report");
    }
    if (options.validatorOutput) {
      for (const relative of [
        ".oxfmtrc.jsonc",
        "pnpm-lock.yaml",
        "packages/gateway-protocol/src/schema/protocol-schemas.ts",
        "packages/normalization-core/src/index.ts",
        "packages/plugin-package-contract/src/recommended-prompts.ts",
        "scripts/lib/bundled-plugin-source-utils.mts",
        "scripts/lib/generated-output-utils.mts",
        "scripts/lib/typebox-standalone.mts",
        "scripts/prepare-protocol-validators.mjs",
        "scripts/runtime-postbuild-shared.mjs",
        "scripts/tsx.mjs",
      ]) {
        write(path.join(root, relative), "");
      }
      write(
        path.join(root, "scripts/generate-gateway-validators.mts"),
        "import fs from 'node:fs';const out='packages/gateway-protocol/src/compiled/protocol.generated';fs.mkdirSync(out,{recursive:true});fs.writeFileSync(out+'/index.js','export {};');console.log('[gateway:validators] fixture generated');",
      );
    }
    let command = [
      path.join(repoRoot, "scripts/run-vitest.mjs"),
      ...(options.implicitRun ? [] : ["run"]),
      ...targets,
      ...args,
    ];
    if (options.entry === "projects" || mode === "overlap" || mode === "automatic") {
      if (mode === "overlap") {
        targets = [configs[0]!, `./${configs[0]}`];
      }
      command = [
        "--import",
        path.join(repoRoot, "node_modules/tsx/dist/loader.mjs"),
        path.join(repoRoot, "scripts/test-projects.mts"),
        ...targets,
        ...(options.wrapperArgs ?? []),
        "--",
        ...args,
      ];
    }
    if (options.entry === "batch-cli" && options.finalIndexFailure) {
      const plan = {
        extensionCount: 2,
        extensionIds: ["alpha", "beta"],
        estimatedCost: 2,
        hasTests: true,
        testFileCount: 2,
        planGroups: configs.map((config, i) => ({
          config: path.join(root, config),
          estimatedCost: 1,
          extensionIds: [i ? "beta" : "alpha"],
          roots: [path.join(root, i ? "beta.test.ts" : "alpha.test.ts")],
          testFileCount: 1,
        })),
      };
      const owner = pathToFileURL(path.join(repoRoot, "scripts/lib/extension-test-plan.mts")).href;
      entrySetup.push(`const planModule = await import(${JSON.stringify(owner)});
mockNativeModuleExports(${JSON.stringify(owner)}, {
  ...planModule,
  resolveExtensionBatchPlan() {
    fs.writeFileSync(${JSON.stringify(path.join(root, "batch-plan-used"))}, "used");
    return ${JSON.stringify(plan)};
  },
});`);
    }
    if (options.entry === "batch-cli") {
      command = [
        path.join(repoRoot, "scripts/test-extension-batch.mts"),
        "alpha,beta",
        "--",
        ...args,
      ];
    } else if (mode.startsWith("batch")) {
      const plan = {
        extensionCount: 2,
        extensionIds: ["alpha", "beta"],
        estimatedCost: 2,
        hasTests: true,
        testFileCount: 2,
        planGroups: configs.map((config, i) => ({
          config: realHomeReplay
            ? path.join(repoRoot, "test/vitest/vitest.tooling-isolated.config.ts")
            : path.join(root, config),
          estimatedCost: 1,
          extensionIds: [i ? "beta" : "alpha"],
          roots: [path.join(root, i ? "beta.test.ts" : "alpha.test.ts")],
          testFileCount: 1,
        })),
      };
      const entry = path.join(root, "batch.mts");
      write(
        entry,
        `import {runExtensionBatchPlan} from ${JSON.stringify(path.join(repoRoot, "scripts/test-extension-batch-run.mts"))};process.exitCode=await runExtensionBatchPlan(${JSON.stringify(plan)},{vitestArgs:${JSON.stringify(args)}});`,
      );
      command = ["--import", path.join(repoRoot, "node_modules/tsx/dist/loader.mjs"), entry];
    }
    if (options.finalIndexFailure) {
      const sourceEntry = path.join(
        repoRoot,
        options.entry === "projects"
          ? "scripts/test-projects.mts"
          : options.entry === "batch-cli"
            ? "scripts/test-extension-batch.mts"
            : "scripts/run-vitest.mjs",
      );
      const entry = path.join(root, "report-entry.mjs");
      const importHooks = entryHooks
        .map((hook) => `await import(${JSON.stringify(pathToFileURL(hook).href)});`)
        .join("\n");
      if (!options.entry) {
        const childEntry = path.join(root, "report-child-entry.mjs");
        const childSource = path.join(repoRoot, "scripts/run-vitest-child.mts");
        write(
          childEntry,
          `process.argv[1] = ${JSON.stringify(childSource)};
${importHooks}
await import(${JSON.stringify(pathToFileURL(childSource).href)});`,
        );
        const shimUrl = pathToFileURL(path.join(repoRoot, "scripts/lib/tsx-cli-shim.mjs")).href;
        entrySetup.push(`const shim = await import(${JSON.stringify(shimUrl)});
const runNodeCliShim = shim.runNodeCliShim;
mockNativeModuleExports(${JSON.stringify(shimUrl)}, {
  ...shim,
  runNodeCliShim: (url, options) => {
    fs.writeFileSync(${JSON.stringify(path.join(root, "shim-entry-used"))}, "used");
    return runNodeCliShim(url, {
      ...options, implementation: ${JSON.stringify(pathToFileURL(childEntry).href)},
    });
  },
});`);
      }
      write(
        entry,
        `import fs from "node:fs";
import { mockNativeModuleExports } from ${JSON.stringify(pathToFileURL(path.join(repoRoot, "test/helpers/native-module-mock.ts")).href)};
process.argv[1] = ${JSON.stringify(sourceEntry)};
${options.entry ? importHooks : ""}
${entrySetup.join("\n")}
await import(${JSON.stringify(pathToFileURL(sourceEntry).href)});`,
      );
      command = [
        "--experimental-test-module-mocks",
        ...command.map((argument) => (argument === sourceEntry ? entry : argument)),
      ];
    }
    if (mode === "automatic") {
      const preload = path.join(root, "automatic-host.mjs");
      write(
        preload,
        `import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { mockNativeModuleExports } from ${JSON.stringify(pathToFileURL(path.join(repoRoot, "test/helpers/native-module-mock.ts")).href)};
os.availableParallelism = () => 8;
os.totalmem = () => 24 * 1024 ** 3;
syncBuiltinESMExports();
const memoryUrl = ${JSON.stringify(pathToFileURL(path.join(repoRoot, "scripts/lib/process-memory.mts")).href)};
const memory = await import(memoryUrl);
mockNativeModuleExports(memoryUrl, {
  ...memory,
  readProcessMemoryCapacity: () => ({ capacityBytes: 24 * 1024 ** 3 }),
});`,
      );
      command.unshift("--experimental-test-module-mocks", "--import", preload);
    }
    const childEnv = testRunnerFixtureEnv(
      {
        NODE_DISABLE_COMPILE_CACHE: ["metadata", "coverage-missing"].includes(mode)
          ? "1"
          : undefined,
        OPENCLAW_TEST_PROJECTS_PARALLEL: mode === "automatic" ? "" : isParallel ? "2" : "1",
        OPENCLAW_TEST_PROJECTS_SERIAL: mode === "automatic" ? "" : isParallel ? "0" : "1",
        OPENCLAW_EXTENSION_BATCH_PARALLEL: isParallel ? "2" : "1",
        OPENCLAW_VITEST_FS_MODULE_CACHE_PATH:
          mode === "automatic" ? "" : env.OPENCLAW_VITEST_FS_MODULE_CACHE_PATH,
        OPENCLAW_VITEST_FS_MODULE_CACHE_ROOT:
          mode === "automatic" ? path.join(root, "automatic-cache") : undefined,
        OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS:
          mode === "watchdog" ? "1500" : env.OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS,
        ...options.env,
      },
      env,
    );
    const nodeExecutable = resolveTestNodeExecPath();
    let executable = nodeExecutable;
    if (realHomeReplay && workers) {
      command.splice(
        2,
        0,
        path.join(repoRoot, "scripts/lib/vitest-worker-bootstrap.mts"),
        workers.descriptor.directory,
        ...(workers.descriptor.preset && workers.descriptor.preset !== "full"
          ? [`--worker-preset=${workers.descriptor.preset}`]
          : []),
      );
    }
    if (process.platform === "linux" && options.crashSignal === "SIGABRT") {
      const hasZeroHardCoreLimit = /^Max core file size\s+\S+\s+0\s/mu.test(
        fs.readFileSync("/proc/self/limits", "utf8"),
      );
      if (!hasZeroHardCoreLimit) {
        executable = "prlimit";
        command = ["--core=1:1", "--", nodeExecutable, ...command];
      }
    }
    const { child, completion: childCompletion } = spawnOwnedVitestProcess({
      command: executable,
      args: command,
      homeMode: realHomeReplay ? "live-aware" : undefined,
      options: {
        cwd: root,
        env: childEnv,
        stdio:
          realHomeReplay && workers
            ? ["ignore", "pipe", "pipe", "ipc"]
            : ["ignore", "pipe", "pipe"],
      },
    });
    const completion =
      realHomeReplay && workers ? workers.borrow(child, childCompletion) : childCompletion;
    let stdout = "",
      stderr = "";
    child.stdout!.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr!.on("data", (chunk) => {
      stderr += chunk;
    });
    const timeout = setTimeout(
      () => child.kill("SIGTERM"),
      Math.max(0, deadline - performance.now()),
    );
    try {
      if (releaseAfterBeta) {
        await withinTest(
          Promise.race([observation.receipts.waitFor(done, "done"), completion]),
          observation.signal,
        );
        if (fs.existsSync(done)) {
          observation.receipts.release(ready, "beta-done");
        }
      }
      if (["cancel", "batch-cancel"].includes(mode)) {
        const readyWasWritten = () => {
          const pid = fs.existsSync(ready)
            ? Number.parseInt(fs.readFileSync(ready, "utf8"), 10)
            : Number.NaN;
          return Number.isInteger(pid) && pid > 0;
        };
        const settled = completion.then(
          () => {
            if (!readyWasWritten()) {
              throw new Error(`timeout waiting for pid in ${ready}`);
            }
          },
          (error: unknown) => {
            if (!readyWasWritten()) {
              throw error;
            }
          },
        );
        await withinTest(
          Promise.race([observation.receipts.waitFor(ready, "ready"), settled]),
          observation.signal,
        );
        child.kill("SIGTERM");
      }
      const result = await withinTest(completion, observation.signal);
      write(path.join(evidence, "stdout.log"), stdout);
      write(path.join(evidence, "stderr.log"), stderr);
      write(
        path.join(evidence, "run.json"),
        JSON.stringify(
          {
            command: [executable, ...command],
            cwd: root,
            env: childEnv,
            ...result,
            pid: child.pid,
            joined: true,
          },
          null,
          2,
        ),
      );
      const reportSet = stderr.match(/\[test\] native report set: (.+)/u)?.[1];
      return { ...result, stdout, stderr, output, reportSet, originalSource };
    } finally {
      if (releaseAfterBeta) {
        observation.receipts.release(ready, "beta-done");
      }
      clearTimeout(timeout);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
      await completion;
    }
  };
}
