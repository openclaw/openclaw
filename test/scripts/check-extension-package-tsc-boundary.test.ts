import assert from "node:assert/strict";
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, beforeEach, expect, it, type TestContext } from "vitest";
import {
  installCanaryArtifactCleanup,
  resolveCompileConcurrency,
  resolveCanaryArtifactPaths,
  runNodeStepAsync,
  runNodeStepsWithConcurrency,
} from "../../scripts/check-extension-package-tsc-boundary.mts";
import {
  fixturePidBeforeSettlement,
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
  type FixtureReceiptChannel,
} from "../helpers/fixture-receipts.js";
import { isProcessAlive } from "../helpers/process-wait.js";
import { startProcessWatchdogFixture } from "../helpers/process-watchdog.js";
import { withinTest } from "../helpers/promise.js";
import { createTempDirTracker } from "../helpers/temp-dir.js";
import { materializeNativeCompiler } from "./native-boundary-fixture.js";
import { resolveNativeDeclarationFixtureSources } from "./native-declaration-fixture-sources.js";
import { fixtureGit } from "./release-publish.test-support.js";

const tempRoots = createTempDirTracker();
let receipts: FixtureReceiptChannel;
beforeAll(async () => {
  receipts = await openFixtureReceiptChannel();
});
afterAll(async () => {
  await receipts.close();
});

async function waitForFixtureExit(pid: number, signal: AbortSignal) {
  while (isProcessAlive(pid)) {
    await delay(5, undefined, { signal }).catch((error: unknown) => {
      throw new Error(`process still alive: ${pid}`, { cause: error });
    });
  }
}

function expectCompile(result: SpawnSyncReturns<string>, status: number, ...output: string[]) {
  expect(result.status, result.stdout + result.stderr).toBe(status);
  for (const text of output) {
    expect(status === 0 ? result.stdout : result.stderr).toContain(text);
  }
}

async function failedStep(label: string, source: string) {
  const failure: unknown = await runNodeStepAsync(label, ["--eval", source], 20_000).then(
    () => {
      throw new Error("expected step to reject");
    },
    (error: unknown) => error,
  );
  assert(failure instanceof Error, "expected failed step to reject with an Error");
  return failure;
}

function descendantScript(childPidPath: string, atomic = false) {
  return [
    fixtureReceiptClientSource(receipts.endpoint),
    "import fs from 'node:fs';",
    "process.on('SIGTERM', () => {});",
    `const pidPath = ${JSON.stringify(childPidPath)};`,
    atomic
      ? "fs.writeFileSync(pidPath + '.tmp', String(process.pid)); fs.renameSync(pidPath + '.tmp', pidPath);"
      : "fs.writeFileSync(pidPath, String(process.pid));",
    "sendReceipt(pidPath, 'ready');",
    "setInterval(() => {}, 1000);",
  ].join("\n");
}

function parentScript(childScript: string, exitOnSignal = true) {
  return [
    "const { spawn } = require('node:child_process');",
    `spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(childScript)}], { stdio: ['ignore', 'ignore', 'inherit'] });`,
    exitOnSignal ? "process.on('SIGTERM', () => process.exit(0));" : "",
    "setInterval(() => {}, 1000);",
  ].join("");
}

async function runningGroup(
  context: Pick<TestContext, "signal" | "onTestFinished">,
  root: string,
  operation: PromiseLike<unknown>,
  settle: () => PromiseLike<unknown>,
) {
  let childPid = 0;
  context.onTestFinished(async () => {
    await settle();
    if (childPid && isProcessAlive(childPid)) {
      process.kill(childPid, "SIGKILL");
    }
  });
  childPid = await withinTest(
    fixturePidBeforeSettlement(receipts, path.join(root, "child.pid"), operation),
    context.signal,
  );
  expect(isProcessAlive(childPid)).toBe(true);
  return () => waitForFixtureExit(childPid, context.signal);
}

beforeEach(({ onTestFinished }) => {
  onTestFinished(tempRoots.cleanup);
});

it("compiles packaged roots and invalidates them when exports or inherited paths change", () => {
  let root = tempRoots.make("openclaw-boundary-canary-");
  const write = (file: string, contents: string) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
    fs.utimesSync(target, new Date(1000), new Date(1000));
  };
  const pathsConfig = "extensions/tsconfig.package-boundary.paths.json";
  const config = {
    extends: "../tsconfig.json",
    compilerOptions: {
      paths: { "openclaw/plugin-sdk/*": ["../packages/plugin-sdk/dist/src/plugin-sdk/*.d.ts"] },
    },
  };
  const demoPackage = {
    name: "@openclaw/demo",
    exports: { ".": "./dist/index.js" },
    openclaw: { extensions: ["./index.ts"], build: { workerEntries: ["./src/worker.ts"] } },
  };
  for (const [file, source] of Object.entries({
    "package.json": '{"type":"module"}',
    "pnpm-workspace.yaml": "packages: []\n",
    "tsconfig.json": '{"compilerOptions":{"module":"NodeNext","strict":true,"types":[]}}',
    [pathsConfig]: JSON.stringify(config),
    "extensions/tsconfig.package-boundary.base.json":
      '{"extends":"./tsconfig.package-boundary.paths.json","compilerOptions":{"rootDir":"${configDir}"},"include":["${configDir}/*.ts","${configDir}/src/**/*.ts"]}',
    "extensions/demo/tsconfig.json": '{"extends":"../tsconfig.package-boundary.base.json"}',
    "packages/plugin-sdk/dist/src/plugin-sdk/core.d.ts":
      "export type DemoContract = { ok: boolean };\n",
    "extensions/demo/index.ts":
      'import type { DemoContract } from "openclaw/plugin-sdk/core";\nexport const demo: DemoContract = { ok: true };\nexport const marker: "ambient" = boundaryMarker;\n',
    "extensions/demo/src/environment.d.ts": 'declare const boundaryMarker: "ambient";\n',
    "extensions/larger/tsconfig.json": '{"extends":"../tsconfig.package-boundary.base.json"}',
    "extensions/larger/index.ts": 'export { value } from "./src/value.js";\n',
    "extensions/larger/src/value.ts": `export const value = ${JSON.stringify("x".repeat(2000))};\n`,
    "extensions/demo/package.json": JSON.stringify(demoPackage),
    "extensions/demo/openclaw.plugin.json": '{"id":"demo"}',
    "extensions/larger/package.json": '{"name":"@openclaw/larger"}',
    "extensions/demo/src/worker.ts": "export const worker = true;\n",
    "extensions/demo/src/sorting-only.ts": "export const unused = true;\n",
    "extensions/demo/test-api.ts": 'export * from "./src/private.test-helper.js";\n',
    "extensions/demo/src/private.test-helper.ts": 'export const value: number = "invalid";\n',
  })) {
    write(file, source);
  }
  write(
    "scripts/prepare-extension-package-boundary-artifacts.mts",
    `console.log("preparation request: " + (process.argv.find(arg => arg.startsWith("--extensions=")) ?? "full"));\n`,
  );
  for (const file of [
    "check-extension-package-tsc-boundary.mts",
    "compile-extension-boundary.mts",
    "check-file-utils.ts",
    "tsx.mjs",
    "windows-cmd-helpers.mjs",
  ]) {
    write(`scripts/${file}`, fs.readFileSync(path.resolve("scripts", file), "utf8"));
  }
  materializeNativeCompiler(root);
  write(
    ".artifacts/sorting-stat-preload.cjs",
    `const fs = require("node:fs");
const path = require("node:path");
const watched = path.resolve("extensions/demo/src/sorting-only.ts");
const stat = fs.statSync;
let calls = 0;
fs.statSync = (file, ...args) => {
  if (typeof file === "string" && path.resolve(file) === watched) calls++;
  return stat(file, ...args);
};
require("node:module").syncBuiltinESMExports();
process.on("exit", () => {
  fs.mkdirSync(".artifacts", { recursive: true });
  fs.writeFileSync(".artifacts/sorting-stats.json", JSON.stringify({ calls }));
});\n`,
  );
  for (const file of [
    "scripts/lib",
    "packages/normalization-core/src",
    "packages/normalization-core/package.json",
    "src/infra/directory-walk.ts",
    "src/shared/non-packaged-plugin-dirs.ts",
    "src/plugins/package-entrypoints.ts",
    ...resolveNativeDeclarationFixtureSources(),
  ]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.cpSync(path.resolve(file), path.join(root, file), { recursive: true });
  }
  for (const name of ["tsx", "@openclaw/fs-safe", "p-map"]) {
    const file = `node_modules/${name}`;
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.symlinkSync(path.resolve(file), path.join(root, file));
  }
  const git = fixtureGit(root, "Boundary fixture", "fixture@example.invalid", true);
  git("init", "-q");
  git("add", "extensions");
  const commitManifests = () => {
    git("add", "extensions/demo/package.json", "extensions/larger/package.json");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  const fullBase = commitManifests();
  write("extensions/larger/package.json", '{"name":"@openclaw/larger","version":"1.0.0"}');
  const subsetBase = commitManifests();
  write("extensions/demo/package.json", JSON.stringify({ ...demoPackage, version: "1.0.0" }));
  commitManifests();
  const run = (base = fullBase, sharedSdk = false) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        pathToFileURL(path.join(root, ".artifacts/sorting-stat-preload.cjs")).href,
        "scripts/check-extension-package-tsc-boundary.mts",
        "--mode=compile",
      ],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 20_000,
        env: {
          ...process.env,
          OPENCLAW_EXTENSION_BOUNDARY_CONCURRENCY: "1",
          GITHUB_EVENT_NAME: "pull_request",
          OPENCLAW_CI_EXTENSION_BOUNDARY_BASE: base,
          OPENCLAW_CI_SHARED_SDK: sharedSdk ? "1" : "0",
          OPENCLAW_CI_EXTENSION_BOUNDARY_FULL: "",
          GITHUB_STEP_SUMMARY: "",
        },
      },
    );
  expectCompile(
    run(subsetBase, true),
    0,
    "1 selected, 1 skipped",
    'preparation request: --extensions=["demo"]',
    "compiled plugins: 1",
  );
  const cold = run();
  expect(cold.error, cold.stderr).toBeUndefined();
  expectCompile(
    cold,
    0,
    "compiled plugins: 2",
    "2 selected, 0 skipped",
    "preparation request: full",
  );
  for (const id of ["demo", "larger"]) {
    expect(cold.stdout).toContain(
      `| ${id} | selected | PR changes extensions/${id}/package.json |`,
    );
  }
  expect(cold.stdout.indexOf("] larger")).toBeLessThan(cold.stdout.indexOf("] demo"));
  const sortingStats = () =>
    JSON.parse(fs.readFileSync(path.join(root, ".artifacts/sorting-stats.json"), "utf8")) as {
      calls: number;
    };
  expect(sortingStats().calls).toBeGreaterThan(0);
  const receipt = JSON.parse(
    fs.readFileSync(
      path.join(root, ".artifacts/extension-package-boundary/compile/demo.inputs.json"),
      "utf8",
    ),
  );
  expect(receipt.inputs.some((file: string) => file.endsWith("/demo/src/worker.ts"))).toBe(true);
  expectCompile(run(), 0, "compiled plugins: 0", "skipped plugins: 2");
  expect(sortingStats().calls).toBe(0);
  write(
    "extensions/larger/src/value.ts",
    `export const value = ${JSON.stringify("y".repeat(2001))};\n`,
  );
  expectCompile(
    run(),
    0,
    "compiled plugins: 1",
    "skipped plugins: 1",
    "[2/2] larger\n",
    "[2/2] larger (",
  );
  expect(sortingStats().calls).toBe(0);
  const relocatedRoot = tempRoots.make("openclaw-boundary-relocated-");
  fs.rmdirSync(relocatedRoot);
  fs.renameSync(root, relocatedRoot);
  root = relocatedRoot;
  expectCompile(run(), 0, "compiled plugins: 0", "skipped plugins: 2");
  const originalIndex = fs.readFileSync(path.join(root, "extensions/demo/index.ts"), "utf8");
  const external = tempRoots.make("openclaw-boundary-external-");
  fs.writeFileSync(
    path.join(external, "outside.d.ts"),
    "export type Escaped = MissingBoundaryType;\n",
  );
  const alias = path.join(root, "extensions/demo/escaped");
  fs.symlinkSync(external, alias, "junction");
  for (const emit of [false, true]) {
    const inputReceipt = path.join(root, `.artifacts/worker-${emit}.inputs.json`);
    const outDir = path.join(root, `.artifacts/worker-${emit}`);
    const request = {
      configFile: path.join(
        root,
        ".artifacts/extension-package-boundary/compile/demo.tsconfig.json",
      ),
      inputReceipt,
      compilerOptions: { outDir, skipLibCheck: false },
      emit,
    };
    const worker = () =>
      spawnSync(
        process.execPath,
        ["scripts/compile-extension-boundary.mts", JSON.stringify(request)],
        {
          cwd: root,
          encoding: "utf8",
          timeout: 20_000,
        },
      );
    expectCompile(worker(), 0);
    expect(JSON.parse(fs.readFileSync(inputReceipt, "utf8")).inputs).toContain(
      "extensions/demo/index.ts",
    );
    write("extensions/demo/index.ts", 'export type { Escaped } from "./escaped/outside.js";\n');
    expectCompile(worker(), 1, "Declaration input escapes checkout");
    expect(fs.existsSync(inputReceipt)).toBe(false);
    write("extensions/demo/index.ts", originalIndex);
  }
  fs.unlinkSync(alias);
  write("test/new-unrelated.test.ts", 'export const unrelated: number = "invalid";\n');
  expectCompile(run(), 0, "compiled plugins: 0", "skipped plugins: 2");
  write(
    "extensions/demo/package.json",
    JSON.stringify({
      ...demoPackage,
      exports: { ...demoPackage.exports, "./test-api.js": "./test-api.ts" },
    }),
  );
  expectCompile(run(), 1, "TS2322");
  write("extensions/demo/package.json", JSON.stringify(demoPackage));
  write("extensions/outside.ts", "export const outside = true;\n");
  write("extensions/demo/src/worker.ts", 'export { outside } from "../../outside.js";\n');
  expectCompile(run(), 1, "TS6059");
  write("extensions/demo/src/worker.ts", "export const worker = true;\n");
  config.compilerOptions.paths["openclaw/plugin-sdk/*"] = ["../missing-sdk/*.d.ts"];
  write(pathsConfig, JSON.stringify(config));
  const changed = run();
  expect(changed.error, changed.stderr).toBeUndefined();
  expectCompile(changed, 1, "TS2307");
  expect(
    fs.existsSync(path.join(root, ".artifacts/extension-package-boundary/compile/demo.json")),
  ).toBe(false);

  const relocatedGit = fixtureGit(root, "Boundary fixture", "fixture@example.invalid", true);
  const broadBase = relocatedGit("rev-parse", "HEAD");
  for (let index = 0; index < 8; index++) {
    const dir = `extensions/consumer-${index}`;
    write(`${dir}/tsconfig.json`, '{"extends":"../tsconfig.package-boundary.base.json"}');
    write(`${dir}/package.json`, JSON.stringify({ name: `@openclaw/consumer-${index}` }));
    write(`${dir}/index.ts`, "export const ok = true;\n");
  }
  relocatedGit("add", "extensions/consumer-*");
  relocatedGit("commit", "-qm", "add boundary consumers");
  expectCompile(
    run(broadBase, true),
    0,
    "8 selected, 2 skipped",
    "preparation request: full",
    "compiled plugins: 8",
  );
}, 30_000);
it("cleans stale artifacts for every extension id passed to the cleanup hook", () => {
  const rootDir = tempRoots.make("openclaw-boundary-canary-");
  const artifacts = ["demo-a", "demo-b"].flatMap((id) => {
    const { canaryPath, tsconfigPath } = resolveCanaryArtifactPaths(id, rootDir);
    fs.mkdirSync(path.dirname(canaryPath), { recursive: true });
    fs.writeFileSync(canaryPath, "export {};\n", "utf8");
    fs.writeFileSync(tsconfigPath, '{ "extends": "./tsconfig.json" }\n', "utf8");
    return [canaryPath, tsconfigPath];
  });
  const processObject = new EventEmitter();
  const teardown = installCanaryArtifactCleanup(["demo-a", "demo-b"], {
    processObject,
    rootDir,
  });

  processObject.emit("exit");
  teardown();

  expect(artifacts.map((file) => fs.existsSync(file))).toEqual([false, false, false, false]);
});

it("parses extension boundary compile concurrency strictly", () => {
  expect(resolveCompileConcurrency({ OPENCLAW_EXTENSION_BOUNDARY_CONCURRENCY: "4" }, 32)).toBe(4);
  expect(resolveCompileConcurrency({}, 12)).toBe(6);
  expect(resolveCompileConcurrency({}, 3)).toBe(1);
  expect(resolveCompileConcurrency({ OPENCLAW_EXTENSION_BOUNDARY_CONCURRENCY: "16" }, 16)).toBe(8);
  expect(resolveCompileConcurrency({ OPENCLAW_EXTENSION_BOUNDARY_CONCURRENCY: "16" }, 2)).toBe(1);
  for (const value of ["4x", "0", "1e3"]) {
    expect(() =>
      resolveCompileConcurrency({ OPENCLAW_EXTENSION_BOUNDARY_CONCURRENCY: value }, 32),
    ).toThrow("OPENCLAW_EXTENSION_BOUNDARY_CONCURRENCY must be a positive integer");
  }
});

it("keeps full failure output on the thrown error for canary detection", async () => {
  const failure = await failedStep(
    "demo-plugin",
    [
      "console.log('src/plugins/contracts/rootdir-boundary-canary.ts');",
      "for (let index = 1; index <= 45; index += 1) console.log(`stdout ${index}`);",
      "console.error('TS6059');",
      "process.exit(2);",
    ].join(" "),
  );
  expect(failure.message).toContain("[... 6 earlier lines omitted ...]");
  expect(failure.message.split("\n")).not.toContain("stdout 1");
  expect(failure.message).toContain("stdout 45");
  expect(failure.message).toContain("stderr:\nTS6059");
  const failureMetadata = failure as {
    elapsedMs?: unknown;
    fullOutput?: unknown;
    kind?: unknown;
    status?: unknown;
  };
  expect(failureMetadata.fullOutput).toContain("src/plugins/contracts/rootdir-boundary-canary.ts");
  expect(failureMetadata.kind).toBe("nonzero-exit");
  expect(failureMetadata.status).toBeUndefined();
  const elapsedMs = failureMetadata.elapsedMs;
  assert(typeof elapsedMs === "number", "expected failure elapsedMs to be a number");
  expect(elapsedMs).toBeGreaterThanOrEqual(0);
}, 30_000);

it("keeps async node step failure output bounded", async () => {
  const failure = await failedStep(
    "noisy-plugin",
    [
      "process.stdout.write('stdout-begin-' + 'x'.repeat(300000) + '-stdout-end');",
      "process.stderr.write('stderr-begin-' + 'y'.repeat(300000) + '-stderr-end');",
      "process.exitCode = 2;",
    ].join("\n"),
  );
  expect(failure.message).toContain("[output truncated");
  expect(failure.message).toContain("stdout-end");
  expect(failure.message).toContain("stderr-end");
  expect(failure.message).not.toContain("stdout-begin");
  expect(failure.message).not.toContain("stderr-begin");
  const fullOutput = (failure as { fullOutput?: unknown }).fullOutput;
  assert(typeof fullOutput === "string", "expected failure fullOutput to be a string");
  expect(fullOutput.length).toBeLessThan(600_000);
}, 30_000);

it.skipIf(process.platform === "win32").for(["timeout", "sibling abort"])(
  "waits for async node step descendants after %s",
  async (mode, context) => {
    const root = tempRoots.make("openclaw-extension-tsc-group-");
    const script = parentScript(descendantScript(path.join(root, "child.pid")), mode !== "timeout");
    const abortAckPath = path.join(root, "abort.ack");
    let command: Promise<unknown>;
    let release: () => Promise<unknown>;
    if (mode === "timeout") {
      release = startProcessWatchdogFixture(
        () => (command = runNodeStepAsync("hung-step-group", ["--eval", script], 100)),
      );
    } else {
      const failAfterTestAckScript = [
        "const fs = require('node:fs');",
        `const ackPath = ${JSON.stringify(abortAckPath)};`,
        "const wait = () => { if (fs.existsSync(ackPath)) process.exit(2); else setTimeout(wait, 10); };",
        "wait();",
      ].join("");
      command = runNodeStepsWithConcurrency(
        [
          { label: "fail-fast", args: ["--eval", failAfterTestAckScript], timeoutMs: 5_000 },
          { label: "aborted-step-group", args: ["--eval", script], timeoutMs: 60_000 },
        ],
        2,
      );
      release = () => {
        fs.writeFileSync(abortAckPath, "go");
        return command;
      };
    }
    const exited = await runningGroup(context, root, command!, () =>
      release().catch(() => undefined),
    );
    await expect(withinTest(release(), context.signal)).rejects.toThrow(
      mode === "timeout" ? "hung-step-group timed out after 100ms" : "fail-fast",
    );
    await exited();
  },
);

it.skipIf(process.platform === "win32")(
  "cleans active async node step descendants before forwarding parent SIGTERM",
  async (context) => {
    const root = tempRoots.make("openclaw-extension-tsc-signal-");
    const childPidPath = path.join(root, "child.pid");
    const scriptUrl = pathToFileURL(
      path.resolve("scripts/check-extension-package-tsc-boundary.mts"),
    ).href;
    const script = parentScript(descendantScript(childPidPath, true));
    const runnerScript = [
      `import { runNodeStepAsync } from ${JSON.stringify(scriptUrl)};`,
      "await new Promise((resolve) => setTimeout(resolve, 3100));",
      `try { await runNodeStepAsync('parent-signal-step-group', ['--eval', ${JSON.stringify(
        script,
      )}], 60_000); } catch (error) { if (process.exitCode !== 143) { console.error(error); process.exitCode = 1; } }`,
    ].join("\n");

    const runner = spawn(process.execPath, ["--input-type=module", "-e", runnerScript], {
      cwd: process.cwd(),
      stdio: ["ignore", "ignore", "inherit"],
    });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        runner.once("error", reject);
        runner.once("close", (code, exitSignal) => resolve({ code, signal: exitSignal }));
      },
    );
    const exited = await runningGroup(context, root, closed, async () => {
      if (runner.pid && isProcessAlive(runner.pid)) {
        runner.kill("SIGTERM");
      }
      await closed;
    });
    runner.kill("SIGTERM");
    await expect(withinTest(closed, context.signal)).resolves.toEqual({ code: 143, signal: null });
    await exited();
  },
);

it("clamps oversized step timers and passes successful output and timing to onSuccess", async () => {
  const elapsedTimes: number[] = [];

  await runNodeStepsWithConcurrency(
    [
      {
        label: "demo-step",
        args: ["--eval", "setTimeout(() => process.exit(0), 25);"],
        timeoutMs: Number.MAX_SAFE_INTEGER,
        onSuccess(result) {
          expect(result).toMatchObject({ stdout: "", stderr: "" });
          elapsedTimes.push(result.elapsedMs);
        },
      },
    ],
    1,
  );

  expect(elapsedTimes).toHaveLength(1);
  expect(elapsedTimes[0]).toBeGreaterThanOrEqual(0);
}, 30_000);
