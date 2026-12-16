import type { ChildProcess } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { toErrorObject } from "../../scripts/lib/error-format.mts";
import {
  writeBuildStamp,
  writeRuntimePostBuildStamp,
} from "../../scripts/lib/local-build-metadata.mts";
import { hasUnjoinedWork } from "../../scripts/lib/managed-child-process.mts";
import { writeUpdateCompatibilityChunks } from "../../scripts/lib/update-compat-chunks.mts";
import { resolveNodeCompilerArgs } from "../../scripts/lib/vitest-node-args.mts";
import { listCoreRuntimePostBuildOutputs } from "../../scripts/runtime-postbuild.mts";
import { scriptModuleEntrypoints } from "../../scripts/script-module-runtime.test-support.mts";
import { resolveRuntimeWorkerUrl } from "../../src/infra/runtime-worker-url.js";
import {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
  type FixtureReceiptChannel,
} from "../helpers/fixture-receipts.js";
import { launcherFixtureModules } from "../helpers/openclaw-launcher-fixture.js";
import { isProcessAlive, waitForDead } from "../helpers/process-wait.js";
import { awaitGateBeforeSettlement, createDeferred, withinTest } from "../helpers/promise.js";
import { runQaGatewayFixture } from "../helpers/qa-gateway-cleanup.js";
import { runNodeScript } from "../helpers/run-node-script.js";
import { formatShimResult, withShimFixture } from "./direct-run-entrypoints.test-support.js";
import { preparedScriptWrapperEnv } from "./prepared-script-wrapper.test-support.js";
import { toolingMtsEntrypoints } from "./tooling-mts-runtime.test-support.mts";
import {
  previousReleaseInventory,
  writeUpdateCompatibilityBuildFixture,
} from "./update-compat-chunks.test-support.js";

let receipts: FixtureReceiptChannel;
beforeAll(async () => {
  receipts = await openFixtureReceiptChannel();
});
afterAll(async () => {
  await receipts?.close();
});

async function fixturePidBeforeSettlement(
  pidPath: string,
  command: ReturnType<typeof runNodeScript>,
  signal: AbortSignal,
  message: string,
): Promise<number> {
  // The fixture commits the PID before its receipt. The command may settle first
  // on the independent process channel; its durable record decides that race.
  const settled = command.then((result) => {
    if (!existsSync(pidPath) || !(Number(readFileSync(pidPath, "utf8")) > 0)) {
      throw new Error(`${message}: ${formatShimResult(result)}`);
    }
  });
  await withinTest(Promise.race([receipts.waitFor(pidPath, "ready"), settled]), signal);
  const pid = Number(readFileSync(pidPath, "utf8"));
  expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
  return pid;
}

const sourceRunnerServiceFixtureUrl = new URL(
  "./fixtures/source-runner-service.mjs",
  import.meta.url,
).href;

const preparedRunnerModules = [
  [
    new URL("../../scripts/run-node.mts", import.meta.url),
    resolveRuntimeWorkerUrl(toolingMtsEntrypoints.runNode),
  ],
  [
    new URL("../../scripts/watch-node.mts", import.meta.url),
    resolveRuntimeWorkerUrl(scriptModuleEntrypoints.watchNode),
  ],
] as const;

function prepareRunnerEnv(env: NodeJS.ProcessEnv, implementations: string[] = []) {
  const modules: Array<readonly [URL, URL]> = [...preparedRunnerModules];
  for (const implementation of implementations) {
    // These generated fixtures are already JavaScript; prepare their bytes before the guard.
    const prepared = `${implementation}.mjs`;
    copyFileSync(implementation, prepared);
    modules.push([pathToFileURL(implementation), pathToFileURL(prepared)]);
  }
  return preparedScriptWrapperEnv(modules, env);
}

function writePrebuiltRuntime(root: string) {
  writeUpdateCompatibilityBuildFixture(root);
  writeUpdateCompatibilityChunks({
    distDir: path.join(root, "dist"),
    sourceDir: root,
    inventory: previousReleaseInventory,
  });
  const requiredOutputs = listCoreRuntimePostBuildOutputs({ rootDir: root });
  for (const relativePath of requiredOutputs) {
    const outputPath = path.join(root, relativePath);
    if (!existsSync(outputPath)) {
      mkdirSync(path.dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, "fixture\n");
    }
  }
  expect(listCoreRuntimePostBuildOutputs({ rootDir: root })).toEqual(requiredOutputs);
  writeBuildStamp({ cwd: root });
  writeRuntimePostBuildStamp({ cwd: root });
}

it.for([false, true])(
  "explains unwritable source artifacts without repairing an immutable release (immutable: %s)",
  async (immutable, { skip }) => {
    if (!immutable && (process.platform === "win32" || process.getuid?.() === 0)) {
      skip("requires a non-root POSIX mode-bit denial");
    }
    await withShimFixture("scripts/run-node.mjs", async ({ checkoutRoot, runNode }) => {
      const artifacts = path.join(checkoutRoot, ".artifacts");
      const dist = path.join(checkoutRoot, "dist");
      expect(existsSync(dist)).toBe(false);
      if (immutable) {
        expect(existsSync(artifacts)).toBe(false);
        writeFileSync(
          path.join(checkoutRoot, "deployment.json"),
          JSON.stringify({ kind: "git", sourceHead: "a".repeat(40) }),
        );
      } else {
        mkdirSync(artifacts, { mode: 0o555 });
      }
      try {
        const result = await runNode(
          [path.resolve("scripts/run-node.mjs"), "users", "list", "--json"],
          prepareRunnerEnv({
            ...process.env,
            OPENCLAW_RUNNER_LOG: "0",
            OPENCLAW_RUN_NODE_OUTPUT_LOG: "",
            OPENCLAW_BUILD_PRIVATE_QA: "0",
            OPENCLAW_FORCE_BUILD: "0",
          }),
          checkoutRoot,
        );
        expect(result.error, formatShimResult(result)).toBeUndefined();
        expect(result.status, formatShimResult(result)).toBe(1);
        expect(result.stdout).toBe("");
        if (immutable) {
          expect(result.stderr).toContain(
            "Cannot regenerate build artifacts in an immutable deployment (build stamp missing)",
          );
          expect(result.stderr).not.toContain("Cannot prepare source-runner artifacts");
          expect(existsSync(artifacts)).toBe(false);
        } else {
          expect(result.stderr).toContain("Cannot prepare source-runner artifacts (EACCES)");
          expect(result.stderr).toContain("The CLI command has not run.");
          expect(result.stderr).toContain("writable checkout");
        }
        expect(result.stderr).toContain("installed `openclaw` command");
        expect(result.stderr).toContain("node openclaw.mjs");
        expect(existsSync(path.join(artifacts, "run-node-build.lock"))).toBe(false);
        expect(existsSync(dist)).toBe(false);
      } finally {
        if (!immutable) {
          chmodSync(artifacts, 0o755);
        }
      }
    });
  },
);

it.runIf(process.platform !== "win32").for(["runner", "shim"] as const)(
  "preserves %s interruption while waiting for cleanup custody release",
  async (mode, { signal }) => {
    await withShimFixture("scripts/run-node.mjs", async (fixture) => {
      const { checkoutRoot, fixtureRoot, implementationPath, wrapperPath } = fixture;
      const interruptedReceipt = path.join(fixtureRoot, "interrupted");
      const signalPreload = path.join(fixtureRoot, "signal-receipt.mjs");
      writeFileSync(
        signalPreload,
        `${fixtureReceiptClientSource(receipts.endpoint)}
process.on("SIGTERM", () => sendReceipt(${JSON.stringify(interruptedReceipt)}, "interrupted"));
`,
      );
      mkdirSync(path.join(checkoutRoot, "dist"));
      writeFileSync(path.join(checkoutRoot, "package.json"), '{"type":"module"}');
      writeFileSync(path.join(checkoutRoot, "dist/entry.js"), "export {};\n");
      const sourceRoot = process.cwd();
      const implementationUrl = pathToFileURL(path.join(sourceRoot, "scripts/run-node.mts")).href;
      writeFileSync(
        implementationPath,
        mode === "runner"
          ? `import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { registerSourceRunnerServiceFixture } from ${JSON.stringify(sourceRunnerServiceFixtureUrl)};
registerSourceRunnerServiceFixture(${JSON.stringify(sourceRoot)});
const { runNodeMain } = await import(${JSON.stringify(implementationUrl)});
childProcess.spawn = (_command, args) => {
  if (!args.includes("openclaw.mjs")) throw new Error("prebuilt fixture unexpectedly requested a build");
  const child = new EventEmitter();
  queueMicrotask(() => {
    process.stdout.write("fixture child completed successfully\\n");
    child.emit("exit", 0, null);
  });
  return child;
};
syncBuiltinESMExports();
const outcome = await runNodeMain({ cwd: ${JSON.stringify(checkoutRoot)}, args: ["gateway", "stop"] });
if (typeof outcome === "string") process.kill(process.pid, outcome);
else process.exit(outcome);
`
          : `import { writeSync } from "node:fs";
writeSync(1, "fixture implementation signaled\\n");
process.kill(process.pid, "SIGKILL");
`,
      );
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        OPENCLAW_RUNNER_LOG: "0",
        NODE_OPTIONS: `--import=${pathToFileURL(signalPreload).href}`,
        PNPM_CONFIG_MODULES_DIR: path.dirname(
          path.dirname(createRequire(import.meta.url).resolve("tsx/package.json")),
        ),
        TSX_TSCONFIG_PATH: path.resolve("tsconfig.json"),
      };
      delete env.OPENCLAW_FORCE_BUILD;
      delete env.OPENCLAW_FORCE_RUNTIME_POSTBUILD;
      const runnerEnv = prepareRunnerEnv(env, [implementationPath]);
      const releasePending = createDeferred();
      let runner: ChildProcess | undefined;
      let handoff: Socket | undefined;
      const command = runNodeScript(
        [mode === "runner" ? implementationPath : wrapperPath],
        runnerEnv,
        undefined,
        {
          cwd: checkoutRoot,
          signal,
          requireProcessTreeExit: true,
          onReady(child) {
            runner = child;
            const channel = child.stdio[3];
            if (!(channel instanceof Socket)) {
              throw new Error("Source runner did not receive a cleanup custody channel");
            }
            handoff = channel;
            let frames = "";
            let releaseObserved = false;
            channel.prependListener("data", (chunk: string) => {
              frames += chunk;
              if (!releaseObserved && /(?:^|\n)release [^\n]+\n/u.test(frames)) {
                releaseObserved = true;
                // Hold the real acknowledgement before the normal owner writes it.
                channel.cork();
                releasePending.resolve();
              }
            });
          },
        },
      );
      try {
        await withinTest(
          awaitGateBeforeSettlement(
            releasePending.promise,
            command,
            "Source runner exited before releasing cleanup custody",
          ),
          signal,
        );
        expect(runner!.kill("SIGTERM")).toBe(true);
        await withinTest(
          awaitGateBeforeSettlement(
            receipts.waitFor(interruptedReceipt, "interrupted"),
            command,
            "Source runner exited before observing interruption",
          ),
          signal,
        );
        handoff!.uncork();
        const result = await withinTest(command, signal);
        expect(result.error, formatShimResult(result)).toBeUndefined();
        expect(result.status, formatShimResult(result)).toBe(143);
        expect(result.stdout).toContain(
          mode === "runner"
            ? "fixture child completed successfully\n"
            : "fixture implementation signaled\n",
        );
      } finally {
        handoff?.uncork();
        await command;
      }
    });
  },
);

it.runIf(process.platform !== "win32")(
  "preserves gateway watch signal loss across compile-cache process replacement",
  async ({ signal }) => {
    const nodeArgs = resolveNodeCompilerArgs();
    await withShimFixture("scripts/run-node.mjs", async (fixture) => {
      const { checkoutRoot, fixtureRoot, implementationPath } = fixture;
      const childPidPath = path.join(fixtureRoot, "child.pid");
      const childArgsPath = path.join(fixtureRoot, "child-args.json");
      const launcherPidPath = path.join(fixtureRoot, "launcher.pid");
      const invocationsPath = path.join(fixtureRoot, "invocations.jsonl");
      const releasePath = path.join(fixtureRoot, "release");
      for (const filename of launcherFixtureModules) {
        copyFileSync(filename, path.join(checkoutRoot, filename));
      }
      mkdirSync(path.join(checkoutRoot, "src"));
      mkdirSync(path.join(checkoutRoot, "dist"));
      mkdirSync(path.join(fixtureRoot, "home"));
      writeFileSync(path.join(checkoutRoot, "package.json"), '{"type":"module"}');
      writeFileSync(path.join(checkoutRoot, "src/entry.ts"), "export {};\n");
      writeFileSync(
        path.join(checkoutRoot, "dist/entry.js"),
        `import fs from "node:fs";
${fixtureReceiptClientSource(receipts.endpoint)}
fs.writeFileSync(${JSON.stringify(childArgsPath)}, JSON.stringify(process.execArgv));
fs.writeFileSync(${JSON.stringify(childPidPath)}, String(process.pid));
sendReceipt(${JSON.stringify(childPidPath)}, "ready");
if (fs.existsSync(${JSON.stringify(releasePath)})) process.exit(0);
setInterval(() => {
  if (fs.existsSync(${JSON.stringify(releasePath)})) process.exit(0);
}, 20);
`,
      );
      const sourceRoot = process.cwd();
      const runnerUrl = pathToFileURL(path.join(sourceRoot, "scripts/run-node.mts")).href;
      writeFileSync(
        implementationPath,
        `import fs from "node:fs";
${fixtureReceiptClientSource(receipts.endpoint)}
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const spawn = childProcess.spawn;
import { registerSourceRunnerServiceFixture } from ${JSON.stringify(sourceRunnerServiceFixtureUrl)};
registerSourceRunnerServiceFixture(${JSON.stringify(sourceRoot)});
const { runNodeMain } = await import(${JSON.stringify(runnerUrl)});
fs.appendFileSync(${JSON.stringify(invocationsPath)}, JSON.stringify(process.argv.slice(2)) + "\\n");
// Let a regressed watcher finish after recording its doctor or restart invocation.
if (fs.existsSync(${JSON.stringify(childPidPath)})) process.exit(0);
childProcess.spawn = (command, args, options) => {
    if (!args.includes("openclaw.mjs")) throw new Error("prebuilt fixture unexpectedly requested a build");
    const child = spawn(command, [...${JSON.stringify(nodeArgs)}, ...args], options);
    fs.writeFileSync(${JSON.stringify(launcherPidPath)}, String(child.pid));
    sendReceipt(${JSON.stringify(launcherPidPath)}, "ready");
    return child;
};
syncBuiltinESMExports();
const outcome = await runNodeMain();
if (typeof outcome === "string") process.kill(process.pid, outcome);
else process.exit(outcome);
`,
      );
      const watchWrapper = path.join(checkoutRoot, "scripts/watch-node.mjs");
      copyFileSync("scripts/watch-node.mjs", watchWrapper);
      const watcherUrl = pathToFileURL(path.resolve("scripts/watch-node.mts")).href;
      writeFileSync(
        path.join(checkoutRoot, "scripts/watch-node.mts"),
        `import childProcess from "node:child_process";
import { registerHooks, syncBuiltinESMExports } from "node:module";
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => spawn(command, [...${JSON.stringify(nodeArgs)}, ...args], options);
syncBuiltinESMExports();
registerHooks({
  load(url, context, nextLoad) {
    return url.includes("/watch-node-observation.")
      ? { format: "module", source: "export function createSourceObserver() { return { async close() {} }; }", shortCircuit: true }
      : nextLoad(url, context);
  },
});
const { runWatchMain } = await import(${JSON.stringify(watcherUrl)});
const outcome = await runWatchMain();
if (typeof outcome === "string") process.kill(process.pid, outcome);
else process.exit(outcome);
`,
      );
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: path.join(fixtureRoot, "home"),
        OPENCLAW_HOME: path.join(fixtureRoot, "home"),
        OPENCLAW_STATE_DIR: path.join(fixtureRoot, "state"),
        OPENCLAW_CONFIG_PATH: path.join(fixtureRoot, "state/openclaw.json"),
        OPENCLAW_RUNNER_LOG: "0",
        OPENCLAW_GATEWAY_WATCH_AUTO_DOCTOR: "1",
        NODE_COMPILE_CACHE: path.join(fixtureRoot, "compile-cache"),
        PNPM_CONFIG_MODULES_DIR: path.dirname(
          path.dirname(createRequire(import.meta.url).resolve("tsx/package.json")),
        ),
        // The copied shim runs from a fixture cwd with no tsconfig; pin this
        // checkout so run-node.mts's profile graph resolves workspace imports.
        TSX_TSCONFIG_PATH: path.resolve("tsconfig.json"),
      };
      delete env.NODE_OPTIONS;
      delete env.NODE_DISABLE_COMPILE_CACHE;
      delete env.OPENCLAW_COMPILE_CACHE_DISABLED_RESPAWNED;
      delete env.OPENCLAW_FORCE_BUILD;
      delete env.OPENCLAW_FORCE_RUNTIME_POSTBUILD;
      const runnerEnv = prepareRunnerEnv(env, [
        implementationPath,
        path.join(checkoutRoot, "scripts/watch-node.mts"),
      ]);
      writePrebuiltRuntime(checkoutRoot);
      Object.assign(env, runnerEnv);
      let observedExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
      const command = runNodeScript([...nodeArgs, watchWrapper, "gateway"], env, 10_000, {
        cwd: checkoutRoot,
        requireProcessTreeExit: true,
        onReady(child) {
          child.once("exit", (code, exitSignal) => {
            observedExit = { code, signal: exitSignal };
          });
        },
      });
      await runQaGatewayFixture(
        async () => {
          const childPid = await fixturePidBeforeSettlement(
            childPidPath,
            command,
            signal,
            "Gateway watch exited before the compile-cache child was ready",
          );
          const launcherPid = await fixturePidBeforeSettlement(
            launcherPidPath,
            command,
            signal,
            "Gateway watch exited before the compile-cache child was ready",
          );
          expect(childPid, "process replacement preserves the supervised Gateway PID").toBe(
            launcherPid,
          );
          expect(
            JSON.parse(readFileSync(childArgsPath, "utf8")),
            "the respawned fixture child retains the Node shutdown policy",
          ).toContain("--no-concurrent-sparkplug");
          process.kill(childPid, "SIGKILL");
          const result = await withinTest(command, signal);
          expect(result.error, formatShimResult(result)).toBeUndefined();
          expect(observedExit, formatShimResult(result)).toEqual({ code: null, signal: "SIGKILL" });
          expect(result.status).toBe(137);
          expect(readFileSync(invocationsPath, "utf8")).toBe('["gateway"]\n');
        },
        async () => {
          // Release even a late-starting child, then join the inherited pipes and outer group.
          writeFileSync(releasePath, "release");
          const result = await command;
          if (result.error) {
            throw toErrorObject(result.error, "Gateway watch command failed");
          }
        },
      ).catch(async (error: unknown) => {
        const result = await command;
        const failure = toErrorObject(error, "Gateway watch fixture failed");
        failure.message += `\nGateway watch command:\n${formatShimResult(result)}`;
        if (hasUnjoinedWork(failure)) {
          // The shim fixture needs this marker at the top level to retain unjoined inputs.
          Object.assign(failure, { processTreeState: "indeterminate" });
        }
        throw failure;
      });
    });
  },
);

it.runIf(process.platform !== "win32").for(["runner", "watch"] as const)(
  "preserves native %s signal loss while a private-pipe worker survives",
  async (mode, { signal }) => {
    const root = mkdtempSync(path.join(path.dirname(tmpdir()), "openclaw-native-signal-"));
    const checkout = path.join(root, "checkout");
    const sourceRoot = process.cwd();
    const hook = fileURLToPath(new URL("./fixtures/native-runner-signals.mjs", import.meta.url));
    mkdirSync(path.join(checkout, "src"), { recursive: true });
    // This standalone checkout must not borrow its temporary parent's artifact lock.
    mkdirSync(path.join(checkout, ".git"));
    mkdirSync(path.join(root, "home"));
    writeFileSync(
      path.join(root, "receipts.mjs"),
      `${fixtureReceiptClientSource(receipts.endpoint)}\nexport { sendReceipt };\n`,
    );
    writeFileSync(path.join(checkout, "package.json"), '{"name":"openclaw-signal-fixture"}');
    writeFileSync(path.join(checkout, "src/index.ts"), "export {};\n");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: path.join(root, "home"),
      OPENCLAW_STATE_DIR: path.join(root, "state"),
      OPENCLAW_CONFIG_PATH: path.join(root, "state/openclaw.json"),
      OPENCLAW_FORCE_BUILD: "1",
      OPENCLAW_RUNNER_LOG: "0",
      OPENCLAW_TEST_NATIVE_RUNNER_ROOT: root,
      OPENCLAW_TEST_NATIVE_RUNNER_SOURCE: sourceRoot,
      OPENCLAW_TEST_NATIVE_RUNNER_MODE: mode,
      NODE_OPTIONS: `--import=${pathToFileURL(hook).href}`,
      PNPM_CONFIG_MODULES_DIR: path.dirname(
        path.dirname(createRequire(import.meta.url).resolve("tsx/package.json")),
      ),
    };
    const entrypoint = path.join(
      sourceRoot,
      "scripts",
      mode === "watch" ? "watch-node.mjs" : "run-node.mjs",
    );
    let observedExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    const command = runNodeScript([entrypoint, "gateway"], prepareRunnerEnv(env), 10_000, {
      cwd: checkout,
      onReady(child) {
        child.once("exit", (code, exitSignal) => {
          observedExit = { code, signal: exitSignal };
        });
      },
    });
    const pidPaths = ["implementation", "build", "worker"].map((role) =>
      path.join(root, `${role}.pid`),
    );
    await runQaGatewayFixture(
      async () => {
        const worker = await fixturePidBeforeSettlement(
          path.join(root, "worker.pid"),
          command,
          signal,
          `Native ${mode} exited before its worker started`,
        );
        expect(isProcessAlive(worker)).toBe(true);
        writeFileSync(path.join(root, "terminate"), "terminate");
        const result = await withinTest(command, signal);
        expect(result.error, formatShimResult(result)).toBeUndefined();
        // The managed test command converts the actual OS signal to its shell
        // status. The old runner returns1; the old watch/doctor path returns0.
        expect(result.status, formatShimResult(result)).toBe(137);
        expect(observedExit).toEqual({ code: null, signal: "SIGKILL" });
        expect(existsSync(path.join(root, "doctor-started"))).toBe(false);
        expect(
          isProcessAlive(worker),
          "the fixture must retain the escaped worker until rescue",
        ).toBe(true);
        expect(result.stderr, formatShimResult(result)).not.toContain(
          "Native runner fixture received an unexpected spawn:",
        );
      },
      async () => {
        // This private release is independent of the native cleanup under test.
        // It also stops fixtures created while an early failure is unwinding.
        writeFileSync(path.join(root, "release"), "release");
        await command;
      },
      ...pidPaths.map((pidPath) => async () => {
        if (existsSync(pidPath)) {
          // Native owner death can orphan workers without a ChildProcess to join.
          await waitForDead(Number(readFileSync(pidPath, "utf8")), signal, "reject");
        }
      }),
      () => {
        if (
          pidPaths.some(
            (pidPath) =>
              existsSync(pidPath) && isProcessAlive(Number(readFileSync(pidPath, "utf8"))),
          )
        ) {
          throw new Error(`Native signal fixture still owns processes; retained ${root}`);
        }
        rmSync(root, { recursive: true, force: true });
      },
    );
  },
);

it.runIf(process.platform !== "win32")(
  "joins the dev runner's resistant child before returning from SIGTERM",
  async ({ signal }) => {
    await withShimFixture("scripts/run-node.mjs", async (fixture) => {
      const { checkoutRoot, fixtureRoot, implementationPath, wrapperPath, runNode } = fixture;
      const childPidPath = path.join(fixtureRoot, "child.pid");
      const wrapperPidPath = path.join(fixtureRoot, "wrapper.pid");
      const childPath = path.join(fixtureRoot, "resistant-child.mjs");
      writeFileSync(
        childPath,
        `import fs from "node:fs";
${fixtureReceiptClientSource(receipts.endpoint)}
process.on("SIGTERM", () => {});
process.on("SIGHUP", () => {});
fs.writeFileSync(${JSON.stringify(childPidPath)}, String(process.pid));
sendReceipt(${JSON.stringify(childPidPath)}, "ready");
setInterval(() => {}, 1000);
`,
      );
      const sourceRoot = process.cwd();
      const implementationUrl = pathToFileURL(path.join(sourceRoot, "scripts/run-node.mts")).href;
      writeFileSync(
        implementationPath,
        `import fs from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const spawn = childProcess.spawn;
import { registerSourceRunnerServiceFixture } from ${JSON.stringify(sourceRunnerServiceFixtureUrl)};
registerSourceRunnerServiceFixture(${JSON.stringify(sourceRoot)});
const { runNodeMain } = await import(${JSON.stringify(implementationUrl)});
fs.writeFileSync(${JSON.stringify(wrapperPidPath)}, String(process.ppid));
childProcess.spawn = (_command, _args, options) => spawn(process.execPath, [${JSON.stringify(childPath)}], {
  ...options, stdio: "ignore",
});
syncBuiltinESMExports();
const outcome = await runNodeMain({
  cwd: ${JSON.stringify(checkoutRoot)},
  env: { ...process.env, OPENCLAW_FORCE_BUILD: "1", OPENCLAW_RUNNER_LOG: "0" },
});
if (typeof outcome === "string") process.kill(process.pid, outcome);
else process.exit(outcome);
`,
      );
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PNPM_CONFIG_MODULES_DIR: path.dirname(
          path.dirname(createRequire(import.meta.url).resolve("tsx/package.json")),
        ),
        // The copied shim runs from a fixture cwd with no tsconfig; pin this
        // checkout so run-node.mts's profile graph resolves workspace imports.
        TSX_TSCONFIG_PATH: path.resolve("tsconfig.json"),
      };
      delete env.NODE_OPTIONS;
      const command = runNode(
        [wrapperPath],
        prepareRunnerEnv(env, [implementationPath]),
        checkoutRoot,
      );
      await runQaGatewayFixture(
        async () => {
          const childPid = await fixturePidBeforeSettlement(
            childPidPath,
            command,
            signal,
            "Dev runner exited before its child started",
          );
          // The implementation records its wrapper before runNodeMain can spawn the child.
          const wrapperPid = Number(readFileSync(wrapperPidPath, "utf8"));
          process.kill(wrapperPid, "SIGTERM");
          const result = await withinTest(command, signal);
          expect(result.error, formatShimResult(result)).toBeUndefined();
          expect(isProcessAlive(childPid), "the stopped runner still owns a live child").toBe(
            false,
          );
          expect(result.status).not.toBe(0);
        },
        async () => {
          // Negative controls can orphan a separate process group; the test owns its cleanup.
          if (existsSync(childPidPath)) {
            try {
              const childPid = Number(readFileSync(childPidPath, "utf8"));
              // Signaling -1 broadcasts beyond the fixture's process group.
              if (!Number.isSafeInteger(childPid) || childPid <= 1) {
                throw new Error("Invalid resistant-child PID; cleanup custody unverified");
              }
              if (isProcessAlive(childPid)) {
                process.kill(-childPid, "SIGKILL");
              }
              await command;
              await waitForDead(childPid, signal, "reject");
            } catch (error) {
              throw Object.assign(toErrorObject(error, "Resistant-child cleanup failed"), {
                processTreeState: "indeterminate",
              });
            }
          } else {
            await command;
          }
        },
      );
    });
  },
);
