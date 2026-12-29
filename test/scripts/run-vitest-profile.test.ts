import fs from "node:fs";
import type { HeapProfiler } from "node:inspector";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { formatErrorMessage } from "../../scripts/lib/error-format.mts";
import {
  buildVitestProfileCommandWithArgs,
  parseArgs,
  resolveVitestProfileDir,
} from "../../scripts/run-vitest-profile.mts";
import { createFixtureLifetime } from "../helpers/fixture-lifetime.js";
import { createDeferred } from "../helpers/promise.js";
import { runNodeScript } from "../helpers/run-node-script.js";
import { repoRoot, scriptFiles, waitAtGate } from "./run-vitest.test-support.js";
import { createScriptTestHarness } from "./test-helpers.js";

describe("scripts/run-vitest-profile", () => {
  const controlUiSettingsTestName = "resolves items and other anchors";
  const { trackTempDir } = createScriptTestHarness();
  const lifetime = createFixtureLifetime();
  const { createTempDir } = lifetime;
  afterEach(() => lifetime.cleanup());

  function createProject(prefix: string) {
    const root = createTempDir(prefix);
    const files = scriptFiles(root);
    files.write("package.json", '{"private":true,"type":"module"}');
    files.linkModules();
    return root;
  }

  function profileArgs(root: string, mode: string, ...args: string[]) {
    return [
      path.join(repoRoot, "scripts/run-vitest-profile.mts"),
      mode,
      "--output-dir",
      path.join(root, "profiles"),
      "--",
      ...args,
    ];
  }

  async function runProfileProcess(
    args: string[],
    root: string,
    signal: AbortSignal,
    env?: NodeJS.ProcessEnv,
    observeOutput?: (stdout: string) => void,
  ) {
    const result = await lifetime.track(
      runNodeScript(
        args,
        { PATH: process.env.PATH, HOME: root, USERPROFILE: root, CI: "1", ...env },
        undefined,
        {
          cwd: root,
          signal,
          maxBuffer: 1024 * 1024,
          requireProcessTreeExit: process.platform !== "win32",
          onReady(child, readOutput) {
            if (observeOutput) {
              child.stdout?.on("data", () => observeOutput(readOutput().stdout));
            }
          },
        },
      ),
    );
    const output = result.stdout + result.stderr;
    if (result.error) {
      throw new Error(`${formatErrorMessage(result.error)}\n${output}`, { cause: result.error });
    }
    return { code: result.status, output };
  }

  it("defaults profile output outside the repo", () => {
    const outputDir = trackTempDir(resolveVitestProfileDir({ mode: "main", outputDir: "" }));

    expect(outputDir.startsWith(os.tmpdir())).toBe(true);
    expect(outputDir.startsWith(process.cwd())).toBe(false);
  });

  it("keeps explicit output directories", () => {
    expect(
      resolveVitestProfileDir({ mode: "runner", outputDir: ".artifacts/custom-profile" }),
    ).toBe(path.resolve(".artifacts/custom-profile"));
  });

  it("profiles the owning repository project through owned workers", ({ signal }) =>
    lifetime.run(async () => {
      const root = createTempDir("oc-profile-project-");
      const report = path.join(root, "report.json");
      const owners = path.join(root, "owners.jsonl");
      const timings = path.join(root, "timings.json");
      const priorTimings = '{"version":1,"configs":{}}\n';
      fs.writeFileSync(timings, priorTimings);
      const preload = path.join(root, "observe-owner.mjs");
      fs.writeFileSync(
        preload,
        `import fs from 'node:fs';
import {getVitestWorkerDescriptor} from ${JSON.stringify(pathToFileURL(path.join(repoRoot, "scripts/lib/vitest-worker-descriptor.mts")).href)};
if(process.argv[1]?.endsWith('run-vitest-profile-child.mts')){
  fs.writeFileSync(${JSON.stringify(path.join(root, "native.json"))},JSON.stringify([
    process.env.RAYON_NUM_THREADS,process.env.TOKIO_WORKER_THREADS
  ]));
}
process.on('exit',()=>{
  const owner=getVitestWorkerDescriptor();
  if(owner) fs.appendFileSync(${JSON.stringify(owners)},JSON.stringify(owner)+'\\n');
});`,
      );
      const result = await runProfileProcess(
        profileArgs(
          root,
          "runner",
          "--api.port",
          "0",
          "--expect.requireAssertions",
          "src/shared/control-ui-settings/index.test.ts",
          "-ut",
          controlUiSettingsTestName,
          "--maxWorkers",
          "1",
          "--reporter",
          "json",
          "--outputFile",
          report,
        ),
        repoRoot,
        signal,
        {
          HOME: root,
          USERPROFILE: root,
          OPENCLAW_VITEST_RUNTIME: "bun",
          OPENCLAW_TEST_PROJECTS_TIMINGS: "1",
          OPENCLAW_TEST_PROJECTS_TIMINGS_PATH: timings,
          NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
        },
      );
      expect(result.code, result.output).toBe(0);
      expect(result.output).toContain("[vitest] test runtime: Node ");
      expect(scriptFiles(root).json("report.json")).toMatchObject({
        numPassedTests: 1,
        numFailedTests: 0,
      });
      expect(scriptFiles(root).json("native.json")).toEqual(["1", "1"]);
      const descriptors: Array<{ directory: string }> = scriptFiles(root).jsonLines("owners.jsonl");
      expect(descriptors.length).toBeGreaterThan(0);
      for (const owner of descriptors) {
        expect(fs.existsSync(owner.directory)).toBe(false);
      }
      const profiles = fs.readdirSync(path.join(root, "profiles"));
      expect(profiles.some((file) => file.endsWith(".cpuprofile"))).toBe(true);
      expect(profiles.some((file) => file.endsWith(".heapprofile"))).toBe(true);
      expect(fs.readFileSync(timings, "utf8")).toBe(priorTimings);
    }));

  it.runIf(process.platform !== "win32").for(["validator", "worker"])(
    "joins %s work when a routed profile is interrupted",
    (stage, { signal }) =>
      lifetime.run(async () => {
        const root = createTempDir("oc-profile-interrupted-");
        const preload = path.join(root, "hold-profile.mjs");
        const generatorPid = path.join(root, "generator-pid");
        const stopped = path.join(root, "generator-stopped");
        const generator = `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(generatorPid)}, String(process.pid));
process.on('SIGINT',()=>{fs.writeFileSync(${JSON.stringify(stopped)},'stopped');${stage === "worker" ? "" : "process.exit(0)"}});
fs.writeSync(1,'routed-profile-ready\\n');
fs.closeSync(1);fs.closeSync(2);
setInterval(()=>{},10_000);`;
        const preparation = `import {execFileSync} from 'node:child_process';
export const protocolValidatorOutputs=[];
export function prepareProtocolValidators(){execFileSync(process.execPath,['--input-type=module','--eval',${JSON.stringify(generator)}],{stdio:'inherit'})}`;
        fs.writeFileSync(
          preload,
          stage === "validator"
            ? `import {registerHooks} from 'node:module';
registerHooks({load(url,context,next){
  if(url===${JSON.stringify(pathToFileURL(path.join(repoRoot, "scripts/prepare-protocol-validators.mjs")).href)}) return {format:'module',shortCircuit:true,source:${JSON.stringify(preparation)}};
  return next(url,context);
}});`
            : `if(process.argv.includes('--profile-defaults')) await import(${JSON.stringify(`data:text/javascript,${encodeURIComponent(generator + "\nawait new Promise(()=>{});")}`)});`,
        );
        let interrupted = false;
        try {
          const result = await lifetime.track(
            runNodeScript(
              profileArgs(root, "runner", "src/shared/control-ui-settings/index.test.ts"),
              {
                PATH: process.env.PATH,
                HOME: root,
                USERPROFILE: root,
                CI: "1",
                NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
              },
              undefined,
              {
                cwd: repoRoot,
                signal,
                maxBuffer: 1024 * 1024,
                requireProcessTreeExit: stage === "worker",
                onReady(child, readOutput) {
                  child.stdout?.on("data", () => {
                    if (!interrupted && readOutput().stdout.includes("routed-profile-ready")) {
                      interrupted = true;
                      child.kill("SIGINT");
                    }
                  });
                },
              },
            ),
          );
          expect(result.error, result.stdout + result.stderr).toBeUndefined();
          expect(interrupted, result.stdout + result.stderr).toBe(true);
          expect(result.stderr).toContain("[run-vitest-profile] FAILED (exit 130)");
          expect(fs.existsSync(stopped), result.stdout + result.stderr).toBe(true);
          if (stage === "worker") {
            const pid = Number(fs.readFileSync(generatorPid, "utf8"));
            expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
          }
        } finally {
          if (fs.existsSync(generatorPid)) {
            try {
              process.kill(Number(fs.readFileSync(generatorPid, "utf8")), "SIGKILL");
            } catch {}
          }
        }
      }),
  );

  it("lets quiet routed profiles outlive the ordinary test silence deadline", ({ signal }) =>
    lifetime.run(async () => {
      const root = createTempDir("oc-profile-quiet-");
      const preload = path.join(root, "quiet-profile.mjs");
      fs.writeFileSync(
        preload,
        `if(process.argv.includes('--profile-defaults')) await new Promise(resolve=>setTimeout(resolve,1500));`,
      );
      const result = await runProfileProcess(
        profileArgs(
          root,
          "runner",
          "src/shared/control-ui-settings/index.test.ts",
          `--testNamePattern=${controlUiSettingsTestName}`,
        ),
        repoRoot,
        signal,
        {
          HOME: root,
          USERPROFILE: root,
          OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS: "1000",
          NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
        },
      );
      expect(result.code, result.output).toBe(0);
      expect(result.output).toContain("1 passed");
      expect(result.output).not.toContain("exceeded no-output timeout");
      expect(
        fs.readdirSync(path.join(root, "profiles")).some((file) => file.endsWith(".cpuprofile")),
      ).toBe(true);
    }));

  it("preserves file pairs covered by the native unit config", ({ signal }) =>
    lifetime.run(async () => {
      const root = createTempDir("oc-profile-native-pair-");
      const report = path.join(root, "report.json");
      const targets = ["packages/net-policy/src/ip.test.ts", "src/acp/runtime/errors.test.ts"];
      const result = await runProfileProcess(
        profileArgs(root, "runner", ...targets, "--reporter=json", `--outputFile=${report}`),
        repoRoot,
        signal,
        { HOME: root, USERPROFILE: root },
      );
      expect(result.code, result.output).toBe(0);
      expect(result.output).not.toContain("[test] starting");
      const results = JSON.parse(fs.readFileSync(report, "utf8"));
      expect(
        results.testResults
          .map((item: { name: string }) => path.relative(repoRoot, item.name))
          .toSorted(),
      ).toEqual(targets.toSorted());
      expect(results.numPassedTests).toBeGreaterThan(0);
    }));

  it.for([
    "ui/src/pages/logs/filter-status.e2e.test.ts",
    "test/e2e/gateway-transcripts-discord-capture.e2e.test.ts",
  ])("keeps native exclusions when %s belongs to another project", (target, { signal }) =>
    lifetime.run(async () => {
      const root = createTempDir("oc-profile-effective-project-");
      const result = await runProfileProcess(
        profileArgs(
          root,
          "runner",
          "packages/net-policy/src/ip.test.ts",
          target,
          `--exclude=${target}`,
        ),
        repoRoot,
        signal,
        { HOME: root, USERPROFILE: root },
      );
      expect(result.code, result.output).toBe(0);
      expect(result.output).toMatch(/[1-9]\d* passed/u);
      expect(result.output).not.toContain("[test] starting");
      expect(
        fs.readdirSync(path.join(root, "profiles")).some((file) => file.endsWith(".cpuprofile")),
      ).toBe(true);
    }),
  );

  it("normalizes native backslash file filters before planning", ({ signal }) =>
    lifetime.run(async () => {
      const root = createTempDir("oc-profile-backslash-");
      const result = await runProfileProcess(
        profileArgs(
          root,
          "runner",
          "src\\shared\\control-ui-settings\\index.test.ts",
          `--testNamePattern=${controlUiSettingsTestName}`,
        ),
        repoRoot,
        signal,
        { HOME: root, USERPROFILE: root },
      );
      expect(result.code, result.output).toBe(0);
      expect(result.output).toContain("[test] starting");
      expect(result.output).toMatch(/[1-9]\d* passed/u);
      const profiles = fs.readdirSync(path.join(root, "profiles"));
      expect(profiles.some((file) => file.endsWith(".cpuprofile"))).toBe(true);
      expect(profiles.some((file) => file.endsWith(".heapprofile"))).toBe(true);
    }));

  it("prints targeted help without preparing validators", ({ signal }) =>
    lifetime.run(async () => {
      const root = createTempDir("oc-profile-help-preparation-");
      const preload = path.join(root, "reject-preparation.mjs");
      fs.writeFileSync(
        preload,
        `import crypto from 'node:crypto';
import {registerHooks,syncBuiltinESMExports} from 'node:module';
let enumerated=false;
const getHashes=crypto.getHashes;
crypto.getHashes=function(){enumerated=true;return getHashes();};
syncBuiltinESMExports();
registerHooks({load(url,context,next){
  if(url.endsWith('/vitest/dist/node.js')&&!enumerated) throw new Error('Vitest loaded before hash enumeration');
  if(url===${JSON.stringify(pathToFileURL(path.join(repoRoot, "scripts/prepare-protocol-validators.mjs")).href)}) throw new Error('Help tried to prepare validators');
  return next(url,context);
}});`,
      );
      const result = await runProfileProcess(
        profileArgs(
          root,
          "runner",
          "src/shared/control-ui-settings/index.test.ts",
          "src/commands/health-format.test.ts",
          "missing-profile-target.test.ts",
          "--help",
        ),
        repoRoot,
        signal,
        { HOME: root, USERPROFILE: root, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
      );
      expect(result.code, result.output).toBe(0);
      expect(result.output).toContain("Usage:");
      expect(result.output.match(/Usage:/gu)).toHaveLength(1);
      expect(result.output).not.toContain("Help tried to prepare validators");
    }));

  it("keeps native config aliases on the standalone path", ({ signal }) =>
    lifetime.run(async () => {
      const root = createProject("oc-profile-alias-");
      const files = scriptFiles(root);
      files.write(
        "custom.config.mjs",
        'export default {test:{include:["*.test.ts"],pool:"forks",maxWorkers:1}};',
      );
      files.write(
        "workload.test.ts",
        'import {it,expect} from "vitest"; it("profiles the selected alias",()=>expect(2+2).toBe(4));',
      );
      const result = await runProfileProcess(
        profileArgs(
          root,
          "runner",
          files.path("workload.test.ts"),
          `--c=${files.path("custom.config.mjs")}`,
        ),
        root,
        signal,
      );
      expect(result.code, result.output).toBe(0);
      expect(result.output).toContain("1 passed");
      expect(
        fs.readdirSync(files.path("profiles")).some((file) => file.endsWith(".cpuprofile")),
      ).toBe(true);
    }));

  it.for([
    { flag: "--passWithNoTests", code: 0 },
    { flag: "--passWithNoTests=false", code: 1 },
  ])("honors native $flag for a missing file", ({ flag, code }, { signal }) =>
    lifetime.run(async () => {
      const root = createTempDir("oc-profile-no-tests-");
      const result = await runProfileProcess(
        profileArgs(root, "runner", "packages/net-policy/src/missing-profile-target.test.ts", flag),
        repoRoot,
        signal,
        { HOME: root, USERPROFILE: root },
      );
      expect(result.code, result.output).toBe(code);
      expect(result.output).toContain("No test files found");
      expect(result.output).not.toContain("[test] explicit test target matched no test files");
    }),
  );

  it("preserves the native success policy for an excluded selection", ({ signal }) =>
    lifetime.run(async () => {
      const root = createTempDir("oc-profile-empty-selection-");
      const target = "src/node-host/node-worker-bundle-installer.test.ts";
      const exclude = path.join(root, "exclude.json");
      fs.writeFileSync(exclude, JSON.stringify([target]));
      const result = await runProfileProcess(
        profileArgs(root, "runner", target),
        repoRoot,
        signal,
        {
          HOME: root,
          USERPROFILE: root,
          OPENCLAW_VITEST_EXTRA_EXCLUDE_FILE: exclude,
        },
      );
      expect(result.code, result.output).toBe(0);
      expect(result.output).toContain("No test files found");
    }));

  it("keeps inherited include files authoritative", ({ signal }) =>
    lifetime.run(async () => {
      const root = createTempDir("oc-profile-include-selection-");
      const include = path.join(root, "include.json");
      fs.writeFileSync(include, JSON.stringify(["packages/net-policy/src/ip.test.ts"]));
      const result = await runProfileProcess(
        profileArgs(root, "runner", "src/acp/runtime/errors.test.ts"),
        repoRoot,
        signal,
        { HOME: root, USERPROFILE: root, OPENCLAW_VITEST_INCLUDE_FILE: include },
      );
      expect(result.code, result.output).toBe(1);
      expect(result.output).toContain("No test files found");
      expect(result.output).not.toContain("[test] starting");
    }));

  it("requires explicit config before browser environment setup", ({ signal }) =>
    lifetime.run(async () => {
      const root = createTempDir("oc-profile-browser-setup-");
      const preload = path.join(root, "reject-browser-setup.mjs");
      fs.writeFileSync(
        preload,
        `import {registerHooks} from 'node:module';
registerHooks({load(url,context,next){
  if(url.endsWith('/scripts/ensure-playwright-chromium.mts')) return {format:'module',shortCircuit:true,source:"throw new Error('unexpected browser setup')"};
  return next(url,context);
}});`,
      );
      const result = await runProfileProcess(
        profileArgs(root, "runner", "ui/src/pages/logs/filter-status.e2e.test.ts"),
        repoRoot,
        signal,
        { HOME: root, USERPROFILE: root, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
      );
      expect(result.code, result.output).toBe(1);
      expect(result.output).toContain("use an explicit --config");
      expect(result.output).not.toContain("unexpected browser setup");
    }));

  it.runIf(process.platform !== "win32")(
    "loads a compiled subprocess declaration in a routed profile",
    ({ signal }) =>
      lifetime.run(async () => {
        const root = createTempDir("oc-profile-compiled-declaration-");
        const observations = path.join(root, "declarations.jsonl");
        const preload = path.join(root, "observe-subprocess.mjs");
        fs.writeFileSync(
          preload,
          `import fs from 'node:fs';
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
const spawn=cp.spawn;
cp.spawn=function(command,args,options){
  if(Array.isArray(args)&&args.includes('--eval')) {
    const source=args[args.indexOf('--eval')+1];
    if(source?.includes('captureDiagnosticCpuProfile')) fs.appendFileSync(${JSON.stringify(observations)},JSON.stringify({compiled:source.includes('/dist/logging/diagnostic-cpu-profile.js')})+${JSON.stringify("\n")});
  }
  return spawn.call(this,command,args,options);
};
syncBuiltinESMExports();
if(process.argv[1]===${JSON.stringify(path.join(repoRoot, "scripts/lib/vitest-worker-compiler.mts"))}) {
  const {fixtureSourceFileFilter,registerFixtureSourceTransform}=await import(${JSON.stringify(new URL("./fixtures/ci-fixture-runtime.cjs", import.meta.url).href)});
  const entries=${JSON.stringify(pathToFileURL(path.join(repoRoot, "scripts/lib/vitest-worker-build-entries.mts")).href)};
  const declarations=${JSON.stringify(pathToFileURL(path.join(repoRoot, "scripts/lib/vitest-worker-declarations.mts")).href)};
  registerFixtureSourceTransform({
    name:'routed-profile-compiler',
    filter:fixtureSourceFileFilter([entries,declarations]),
    transform(url) {
      const original=JSON.stringify(url+'?fixture-original');
      return 'export * from '+original+';import * as original from '+original+';'+(url===entries
        ? 'export const vitestWorkerBuildEntries={"logging/diagnostic-cpu-profile":original.vitestWorkerBuildEntries["logging/diagnostic-cpu-profile"]};'+
          'export const preservedModuleBuildSources=original.preservedModuleBuildSources.filter(source=>source==="src/infra/runtime-process-entrypoints.ts");'
        : 'export const vitestWorkerDeclarationEntries={"infra/runtime-process-entrypoints":original.vitestWorkerDeclarationEntries["infra/runtime-process-entrypoints"],"logging/diagnostic-profile-runtime.test-support":original.vitestWorkerDeclarationEntries["logging/diagnostic-profile-runtime.test-support"]};');
    }
  });
}`,
        );
        const result = await runProfileProcess(
          profileArgs(
            root,
            "runner",
            "src/logging/diagnostic-cpu-profile.test.ts",
            "--testNamePattern",
            "captures a real profile with the current runtime without opening a listener",
            "--maxWorkers",
            "1",
          ),
          repoRoot,
          signal,
          {
            HOME: root,
            USERPROFILE: root,
            NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
          },
        );
        expect(result.code, result.output).toBe(0);
        expect(scriptFiles(root).jsonLines("declarations.jsonl")).toEqual([{ compiled: true }]);
      }),
  );

  it("merges project defaults with native caller options", ({ signal }) =>
    lifetime.run(async () => {
      const root = createProject("oc-profile-defaults-");
      const files = scriptFiles(root);
      fs.mkdirSync(files.path("profiles"));
      files.write(
        "custom.config.mjs",
        'export default {test:{include:["*.test.ts"],pool:"forks",maxWorkers:1}};',
      );
      files.write(
        "workload.test.ts",
        'import {it,expect} from "vitest"; it("loads one config",()=>expect(2+2).toBe(4));',
      );
      const defaults = [
        "run",
        "--config",
        files.path("custom.config.mjs"),
        "--configLoader=runner",
      ];
      const result = await runProfileProcess(
        [
          path.join(repoRoot, "scripts/run-vitest-profile-child.mts"),
          "runner",
          files.path("profiles"),
          "--profile-defaults",
          String(defaults.length),
          ...defaults,
          "run",
          files.path("workload.test.ts"),
          "--configLoader=runner",
        ],
        root,
        signal,
      );
      expect(result.code, result.output).toBe(0);
      expect(result.output).toContain("1 passed");
    }));

  it("preserves mixed file and line selectors in the native unit profile", ({ signal }) =>
    lifetime.run(async () => {
      const root = createTempDir("oc-profile-line-");
      const report = path.join(root, "report.json");
      const result = await runProfileProcess(
        profileArgs(
          root,
          "runner",
          "packages/net-policy/src/ip.test.ts",
          "packages/net-policy/src/ipv4.test.ts:5",
          "--maxWorkers",
          "1",
          "--reporter",
          "json",
          "--outputFile",
          report,
        ),
        repoRoot,
        signal,
        { HOME: root, USERPROFILE: root },
      );
      expect(result.code, result.output).toBe(0);
      const results = scriptFiles(root).json("report.json").testResults as Array<{
        name: string;
        assertionResults: Array<{ status: string }>;
      }>;
      expect(results.some((file) => file.name.replaceAll("\\", "/").endsWith("/ip.test.ts"))).toBe(
        true,
      );
      expect(
        results
          .find((file) => file.name.replaceAll("\\", "/").endsWith("/ipv4.test.ts"))
          ?.assertionResults.filter((test) => test.status === "passed"),
      ).toHaveLength(1);
      expect(
        fs.readdirSync(path.join(root, "profiles")).some((file) => file.endsWith(".cpuprofile")),
      ).toBe(true);
    }));

  it("preserves the native end-of-options separator", ({ signal }) =>
    lifetime.run(async () => {
      const root = createTempDir("oc-profile-separator-");
      const report = path.join(root, "report.json");
      fs.writeFileSync(report, "previous report");
      const result = await runProfileProcess(
        profileArgs(
          root,
          "runner",
          "packages/net-policy/src/ip.test.ts",
          "--",
          "--reporter=json",
          `--outputFile=${report}`,
        ),
        repoRoot,
        signal,
        { HOME: root, USERPROFILE: root },
      );
      expect(result.code, result.output).toBe(0);
      expect(fs.readFileSync(report, "utf8")).toBe("previous report");
    }));

  it.for(["--inspectBrk=127.0.0.1:0", "--standalone", "--changed=HEAD", "--related"])(
    "keeps %s on the native profiler path",
    (option, { signal }) =>
      lifetime.run(async () => {
        const root = createTempDir("oc-profile-native-mode-");
        const preload = path.join(root, "observe-native-launch.mjs");
        const child = path.join(repoRoot, "scripts/run-vitest-profile-child.mts");
        fs.writeFileSync(
          preload,
          `if(process.argv.includes(${JSON.stringify(child)})) {
  if(process.argv[1]!==${JSON.stringify(child)}) throw new Error('Native profile entered the watched runner');
  if(process.argv.includes('--profile-projects')) throw new Error('Native selection entered project routing');
  console.log('native-profile-child');
  process.exit(0);
}`,
        );
        const result = await runProfileProcess(
          profileArgs(root, "runner", "src/shared/control-ui-settings/index.test.ts", option),
          repoRoot,
          signal,
          {
            HOME: root,
            USERPROFILE: root,
            NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
          },
        );
        expect(result.code, result.output).toBe(0);
        expect(result.output).toContain("native-profile-child");
        expect(result.output).not.toContain("[test] starting");
      }),
  );

  it.for([
    { pool: "forks", failRun: true },
    { pool: "openclaw-forks", custom: true },
    { pool: "threads", isolate: true, custom: true },
    { pool: "forks", isolate: true, custom: true, projects: true },
    { pool: "threads", failRun: true, failProfile: true },
    {
      pool: "forks",
      failProfile: true,
      unhandled: true,
      errorPolicy: "ignore",
    },
    {
      pool: "threads",
      failProfile: true,
      unhandled: true,
      errorPolicy: "filter",
    },
  ])(
    "profiles selected runner %j",
    (
      {
        pool,
        isolate = false,
        custom = false,
        failRun = false,
        projects = false,
        failProfile = false,
        unhandled = false,
        errorPolicy = "default",
      },
      { signal },
    ) =>
      lifetime.run(async () => {
        const root = createProject("oc-profile-sibling-");
        const files = scriptFiles(root);
        const environment = custom && pool === "threads" ? "jsdom" : "node";
        const outputDir = path.join(root, "profiles with spaces");
        const configPath = path.join(root, "custom.config.ts");
        const configLoads = path.join(root, "config-loads");
        files.write(
          "custom.config.ts",
          `import fs from "node:fs";
${pool === "openclaw-forks" ? `import { diagnosticForksPool } from ${JSON.stringify(pathToFileURL(path.join(repoRoot, "test/vitest/vitest.forks-pool.ts")).href)};` : ""}
fs.appendFileSync(${JSON.stringify(configLoads)}, "loaded\\n");
export default { test: {
  ${pool === "openclaw-forks" ? "pool: diagnosticForksPool," : ""}
  include: ["*.test.ts"], exclude: ["config-excluded.test.ts"], reporters: ["default", "json"], outputFile: "report.json",
  globalSetup: "./custom-setup.ts",
  ${custom && !projects ? 'runner: "./custom-runner.ts",' : ""}
  dangerouslyIgnoreUnhandledErrors: ${errorPolicy === "ignore"},
  ${errorPolicy === "filter" ? 'onUnhandledError(error) { console.error("filtered workload error:", error.message); return false; },' : ""}
  ${projects ? `projects: ["first", "second"].map(name => ({ extends: false, test: { name, include: [name + ".test.ts"], exclude: ["config-excluded.test.ts"], runner: ${JSON.stringify(path.join(root, "custom-runner.ts"))} } })),` : ""}
} };`,
        );
        for (const name of ["config-excluded", "cli-excluded"]) {
          files.write(name + ".test.ts", 'throw new Error("excluded files must not run");');
        }
        files.write(
          "custom-setup.ts",
          `export function setup(project) {
  project.provide("customSetupCount", (project.getProvidedContext().customSetupCount ?? 0) + 1);
  project.provide("configuredPool", project.config.pool);
}`,
        );
        files.write(
          "custom-runner.ts",
          `import { TestRunner } from "vitest";
export default class extends TestRunner {
  onCollectStart(file) { super.onCollectStart(file); globalThis.profileCustomRunner = true; }
}`,
        );
        for (const name of ["first", "second"]) {
          files.write(
            `${name}.test.ts`,
            `import fs from "node:fs";
import process from "node:process";
import { isMainThread, threadId } from "node:worker_threads";
import { expect, inject, it, vi } from "vitest";
function retain_${name}_heap_workload() {
  const blocks = [];
  for (let index = 0; index < 64; index++) blocks.push(new Array(65_536).fill(index));
  return blocks;
}
it("retains the selected execution context", async () => {
  // Keep a real named allocation alive through the sampler's final GC and stop.
  process[Symbol.for("openclaw.test.heap-workload.${name}")] = retain_${name}_heap_workload();
  vi.resetModules();
  expect(inject("customSetupCount")).toBe(1);
  expect(isMainThread).toBe(${pool !== "threads"});
  expect(inject("configuredPool")).toBe(${JSON.stringify(pool)});
  expect(globalThis.profileCustomRunner === true).toBe(${custom});
  expect(typeof document).toBe(${JSON.stringify(environment === "jsdom" ? "object" : "undefined")});
  ${
    environment === "jsdom" && name === "first"
      ? `const unrelatedModule = ${JSON.stringify(path.join(repoRoot, "scripts/lib/error-format.mts"))};
  await expect(import(unrelatedModule)).rejects.toMatchObject({ code: "ERR_MODULE_NOT_FOUND" });`
      : ""
  }
  fs.writeFileSync(${JSON.stringify(path.join(root, name + ".json"))}, JSON.stringify({ pid: process.pid, threadId }));
  ${failProfile && name === "second" ? `fs.rmdirSync(${JSON.stringify(outputDir)});` : ""}
  ${unhandled && name === "second" ? 'process.emit("unhandledRejection", new Error("intentional unhandled profiling workload"), Promise.resolve());' : ""}
  ${failRun && name === "second" ? 'expect.fail("intentional profiling sibling failure");' : ""}
});`,
          );
        }
        const args = [
          path.join(repoRoot, "scripts/run-vitest-profile.mts"),
          "runner",
          "--output-dir",
          outputDir,
          "--",
          "--config",
          configPath,
          "--configLoader",
          "native",
          ...(pool === "openclaw-forks" ? [] : ["--pool", pool]),
          `--isolate=${isolate}`,
          "--maxWorkers",
          "1",
          "--environment",
          environment,
          "--exclude",
          "cli-excluded.test.ts",
        ];
        if (projects) {
          args.push("--reporter", "dot", "--reporter", "json");
        }
        const result = await runProfileProcess(args, root, signal);
        const reportText = fs.existsSync(files.path("report.json"))
          ? files.read("report.json")
          : "";
        const shouldFail = failRun || failProfile || (unhandled && errorPolicy === "default");
        expect(result.code, `${result.output}\n${reportText}`).toBe(shouldFail ? 1 : 0);
        expect(fs.readFileSync(configLoads, "utf8")).toBe("loaded\n");
        if (shouldFail) {
          expect(result.output.trimEnd()).toMatch(/\[run-vitest-profile\] FAILED \(exit 1\)$/u);
        }
        if (failRun) {
          expect(result.output).toContain("intentional profiling sibling failure");
        }
        if (unhandled) {
          expect(result.output).toContain("intentional unhandled profiling workload");
        }
        const report = JSON.parse(reportText);
        expect(report).toMatchObject({ numTotalTests: 2, numFailedTests: failRun ? 1 : 0 });
        if (failProfile) {
          expect(result.output).toContain("Failed to write Vitest profiles.");
          expect(result.output).toContain("ENOENT");
          expect(fs.existsSync(outputDir)).toBe(false);
          return;
        }
        const profiles = fs.readdirSync(outputDir);
        for (const name of ["first", "second"]) {
          const { pid, threadId } = files.json(name + ".json");
          const cpuFiles = profiles.filter((file) => file.startsWith(`CPU.${pid}.${threadId}.`));
          const heapFiles = profiles.filter((file) => file.startsWith(`Heap.${pid}.${threadId}.`));
          expect(cpuFiles, result.output).toHaveLength(1);
          expect(heapFiles, result.output).toHaveLength(1);
          const cpu = JSON.parse(fs.readFileSync(path.join(outputDir, cpuFiles[0]!), "utf8"));
          const heap = JSON.parse(
            fs.readFileSync(path.join(outputDir, heapFiles[0]!), "utf8"),
          ) as HeapProfiler.SamplingHeapProfile;
          expect(cpu.nodes.length).toBeGreaterThan(0);
          expect(cpu.samples.length).toBeGreaterThan(0);
          expect(cpu.endTime).toBeGreaterThan(cpu.startTime);
          expect(heap.head.children.length).toBeGreaterThan(0);
          const nodes = [heap.head];
          for (const node of nodes) {
            nodes.push(...node.children);
          }
          const workload = nodes.find(
            (node) => node.callFrame.functionName === `retain_${name}_heap_workload`,
          );
          expect(workload?.selfSize).toBeGreaterThan(0);
        }
      }),
  );

  it("cancels an admitted profiling workload before releasing its inputs", ({ signal }) =>
    lifetime.run(async () => {
      const root = createProject("oc-profile-cancellation-");
      const ready = createDeferred();
      const release = path.join(root, "release");
      const config = path.join(root, "vitest.config.mjs");
      fs.writeFileSync(
        config,
        'export default { test: { include: ["workload.test.ts"], pool: "threads", maxWorkers: 1 } };',
      );
      fs.writeFileSync(
        path.join(root, "workload.test.ts"),
        `import fs from "node:fs";
import { setTimeout as tick } from "node:timers/promises";
import { it } from "vitest";
it("holds admitted work until the caller releases it", async () => {
  console.log("profile-workload-ready");
  while (!fs.existsSync(${JSON.stringify(release)})) await tick(5);
});`,
      );
      const controller = new AbortController();
      const completion = runProfileProcess(
        profileArgs(root, "runner", "--config", config, "--configLoader", "native"),
        root,
        AbortSignal.any([signal, controller.signal]),
        undefined,
        (stdout) => {
          if (stdout.includes("profile-workload-ready")) {
            ready.resolve();
          }
        },
      );
      try {
        await waitAtGate(
          ready.promise,
          completion,
          signal,
          `Child exited before writing ${path.join(root, "ready")}`,
        );
        const aborted = expect(completion).rejects.toMatchObject({ cause: { code: "ABORT_ERR" } });
        controller.abort();
        fs.writeFileSync(release, "released");
        await aborted;
      } finally {
        controller.abort();
        fs.writeFileSync(release, "released");
        await completion.catch(() => {});
      }
    }));

  it("prints repeated main help without starting a test server", ({ signal }) =>
    lifetime.run(async () => {
      const root = createTempDir("oc-profile-help-");
      const ordering = path.join(root, "hash-order.jsonl");
      const drained = path.join(root, "event-loop-drained");
      const profiles = path.join(root, "profiles");
      const preload = path.join(root, "observe-hash-order.mjs");
      fs.writeFileSync(
        preload,
        `import crypto from "node:crypto";
import fs from "node:fs";
import inspector from "node:inspector/promises";
import { syncBuiltinESMExports } from "node:module";
if (process.argv[1] === ${JSON.stringify(path.join(repoRoot, "scripts/run-vitest-profile-child.mts"))}) {
  process.once("beforeExit", () => fs.writeFileSync(${JSON.stringify(drained)}, "drained"));
}
let profiling = false;
inspector.Session = class extends inspector.Session {
  async post(method, ...params) {
    const result = await super.post(method, ...params);
    if (method === "Profiler.start") profiling = true;
    return result;
  }
};
const getHashes = crypto.getHashes;
let recorded = false;
crypto.getHashes = function() {
  if (!recorded) {
    recorded = true;
    const tlsLoaded = process.moduleLoadList.includes("NativeModule tls");
    fs.appendFileSync(${JSON.stringify(ordering)}, JSON.stringify({ tlsLoaded, profiling }) + "\\n");
    // Fail before entering the native lock race, rather than waiting for it to hang.
    if (tlsLoaded) throw new Error("TLS initialized before hash enumeration");
  }
  return getHashes();
};
syncBuiltinESMExports();`,
      );
      const args = profileArgs(root, "main", "--help", "--help");
      const result = await runProfileProcess(args, root, signal, {
        NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      });
      expect(scriptFiles(root).jsonLines("hash-order.jsonl"), result.output).toEqual([
        { tlsLoaded: false, profiling: true },
      ]);
      expect(result.code, result.output).toBe(0);
      expect(result.output).toContain("Usage:");
      expect(fs.existsSync(drained), result.output).toBe(true);
      expect(fs.readdirSync(profiles)).toHaveLength(1);
    }));

  it.for([
    { mode: "main", flag: "--unknown-profile-test-option", error: "Unknown option" },
    { mode: "runner", flag: "--pool", error: "value is missing" },
  ])("rejects $mode $flag before evaluating config", ({ mode, flag, error }, { signal }) =>
    lifetime.run(async () => {
      const root = createTempDir("oc-profile-validation-");
      const config = path.join(root, "probe.config.mjs");
      const marker = path.join(root, "config-loaded");
      const uncaught = path.join(root, "uncaught-error");
      const preload = path.join(root, "observe-uncaught.mjs");
      fs.writeFileSync(
        preload,
        `import fs from "node:fs";
process.on("uncaughtExceptionMonitor", () => fs.writeFileSync(${JSON.stringify(uncaught)}, "uncaught"));`,
      );
      fs.writeFileSync(
        config,
        `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(marker)}, "loaded");
throw new Error("Invalid CLI options reached config loading");`,
      );
      const args = profileArgs(root, mode, "--config", config, "--configLoader", "native", flag);
      const result = await runProfileProcess(args, root, signal, {
        NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      });
      expect(result.code, result.output).toBe(1);
      expect(result.output).toContain(error);
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.existsSync(uncaught), result.output).toBe(false);
      expect(fs.readdirSync(path.join(root, "profiles"))).toHaveLength(mode === "main" ? 1 : 0);
      expect(result.output.trimEnd()).toMatch(/\[run-vitest-profile\] FAILED \(exit 1\)$/u);
    }),
  );

  it("retains the CLI startup error when profile output cannot be written", ({ signal }) =>
    lifetime.run(async () => {
      const root = createTempDir("oc-profile-errors-");
      const plan = buildVitestProfileCommandWithArgs({
        mode: "main",
        outputDir: path.join(root, "missing"),
        vitestArgs: ["--config", "first.config.ts", "--config", "second.config.ts"],
      });
      const result = await runProfileProcess(plan.args, root, signal);
      expect(result.code, result.output).toBe(1);
      expect(result.output).toContain("Expected a single value");
      expect(result.output).toContain("ENOENT");
    }));

  it.each([
    ["runner", ["--output-dir", "/tmp/out"], []],
    [
      "main",
      ["--output-dir", "/tmp/out", "--", "--config", "custom.ts"],
      ["--config", "custom.ts"],
    ],
    ["main", ["--", "--output-dir", "/tmp/out"], []],
  ] as const)("parses %s flags %j", (mode, flags, vitestArgs) => {
    expect(parseArgs([mode, ...flags])).toEqual({ mode, outputDir: "/tmp/out", vitestArgs });
  });

  it.each([[], ["-h"], ["--", "--config", "custom.ts"]])(
    "rejects missing profile directory before %j",
    (...args) => {
      expect(() => parseArgs(["runner", "--output-dir", ...args])).toThrow(
        "Expected --output-dir <dir>.",
      );
    },
  );
});
