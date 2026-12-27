import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { beginGatewayBootLifecycle } from "../../infra/gateway-boot-lifecycle.js";
import { resolveGatewayLockPaths } from "../../infra/gateway-lock.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { resolveTestNodeExecPath } from "../../test-utils/node-process.js";
import {
  cliMessageExitEntrypoints,
  gatewayDirectStopEntrypoints,
} from "../cli-entrypoint.test-support.js";
import { createProcessFixtures } from "./run-loop-process.test-support.js";

const fixtures = createProcessFixtures("restart liveness cleanup failed", 5_000);
const moduleUrl = (entry: Parameters<typeof resolveRuntimeWorkerUrl>[0]) =>
  JSON.stringify(resolveRuntimeWorkerUrl(entry).href);

const childScript = `
  import fs from "node:fs";
  import http from "node:http";
  import { beginGatewayBootLifecycle, completeGatewayBootLifecycle } from ${moduleUrl(gatewayDirectStopEntrypoints.bootLifecycle)};
  import { runGatewayLoop } from ${moduleUrl(gatewayDirectStopEntrypoints.runLoop)};
  import { runCliWithExitFinalization } from ${moduleUrl(cliMessageExitEntrypoints.oneShotExit)};
  import { setGatewayRestartPolicy } from ${moduleUrl(gatewayDirectStopEntrypoints.restartPolicy)};
  import { PluginRuntimeCloseRetainedError } from ${JSON.stringify(new URL("../../plugins/runtime-close-error.ts", import.meta.url).href)};
  const [faultPath, closeFailure, persistMs, blockAfterCustody] = process.argv.slice(1);
  setGatewayRestartPolicy({ allowExternal: true });
  let starts = 0;
  let bootId;
  const recordBoot = closeFailure.startsWith("rejected");
  try {
    process.once("beforeExit", () => process.stdout.write("natural-exit\\n"));
    process.exitCode = await runGatewayLoop({
      ownsProcessLifecycle: true,
      beginBoot: recordBoot ? async () => {
        bootId = (await beginGatewayBootLifecycle()).id;
      } : undefined,
      completeBoot: recordBoot || persistMs ? async (completion) => {
        if (recordBoot) return completeGatewayBootLifecycle(bootId, completion);
        await new Promise(resolve => setTimeout(resolve, Number(persistMs)));
        process.stdout.write("persisted\\n");
      } : undefined,
      onProcessResourcesSettled: () => {
        if (blockAfterCustody) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
      },
      start: async () => {
        process.stdout.write("start:" + ++starts + "\\n");
        if (fs.existsSync(faultPath)) {
          process.stdout.write("waiting:" + starts + "\\n");
          throw new Error("fixture startup refused");
        }
        const server = http.createServer((_request, response) => response.end("ready"));
        await new Promise((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        });
        process.stdout.write("ready:" + starts + "\\n");
        return {
          getTailscaleIngressEndpoint: () => undefined,
          startupSettled: Promise.resolve(),
          close: async () => {
            if (closeFailure === "pending") {
              return new Promise(() => {});
            }
            await new Promise((resolve, reject) => {
              server.close(error => error ? reject(error) : resolve());
            });
            if (persistMs) setInterval(() => {}, 1000);
            if (closeFailure) {
              const error = new TypeError("fixture close owner failed");
              if (closeFailure === "retained" || closeFailure === "rejected-idle") setInterval(() => {}, 1000);
              throw closeFailure === "retained" ? new PluginRuntimeCloseRetainedError(error) : error;
            }
          },
        };
      },
    });
    process.stdout.write("loop-returned:" + process.exitCode + "\\n");
    await runCliWithExitFinalization({ run: async () => {}, onError: error => { throw error; } });
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
`;

function startFixture(
  initialFailure = false,
  closeFailure = "",
  executable = process.execPath,
  persistMs = "",
  blockAfterCustody = "",
) {
  const directory = fixtures.make("openclaw-restart-liveness-");
  const home = fs.mkdtempSync(path.join(directory, "home-"));
  const pendingClose = closeFailure === "pending" || closeFailure === "retained";
  const bin = pendingClose ? fs.mkdtempSync(path.join(directory, "bin-")) : "";
  if (pendingClose) {
    fs.writeFileSync(
      path.join(bin, "launchctl"),
      `#!/bin/sh\nprintf '\\tstate = SIGTERMed\\n\\texit timeout = 10\\n\\tpid = %s\\n' "$(cat "$0.pid")"\n`,
      { mode: 0o755 },
    );
  }
  const faultPath = path.join(directory, "startup-fault");
  const logFile = path.join(directory, "gateway.jsonl");
  const stateDir = path.join(directory, "state");
  const configPath = path.join(directory, "openclaw.json");
  fs.writeFileSync(configPath, JSON.stringify({ logging: { level: "info", file: logFile } }));
  if (initialFailure) {
    fs.writeFileSync(faultPath, "refuse");
  }
  const moduleArgs = ["--import", "tsx", "--input-type=module", "--eval"];
  const child = spawn(
    executable,
    [
      "--inspect-port=127.0.0.1:0",
      ...moduleArgs,
      childScript,
      faultPath,
      closeFailure,
      persistMs,
      blockAfterCustody,
    ],
    {
      env: {
        PATH: pendingClose ? `${bin}${path.delimiter}${process.env.PATH ?? ""}` : process.env.PATH,
        HOME: home,
        TMPDIR: directory,
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_NO_RESPAWN: "1",
        ...(pendingClose ? { OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.gateway.test" } : {}),
        NODE_DISABLE_COMPILE_CACHE: "1",
        TSX_DISABLE_CACHE: "1",
        ESBUILD_WORKER_THREADS: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const tracked = fixtures.ownChild(child);
  if (pendingClose) {
    fs.writeFileSync(path.join(bin, "launchctl.pid"), String(child.pid));
  }
  const output = () => tracked.output.stdout + tracked.output.stderr;
  const waitForOutput = (text: string) =>
    vi.waitFor(() => expect(output()).toContain(text), { timeout: 45_000, interval: 25 });
  return { ...tracked, faultPath, logFile, stateDir, waitForOutput, output };
}

async function expectRestartWaiting(fixture: ReturnType<typeof startFixture>, attempt: number) {
  expect(fixture.child.kill("SIGUSR2")).toBe(true);
  await fixture.waitForOutput(`waiting:${attempt}`);
  expect(await Promise.race([fixture.closed, delay(750, "waiting")]), fixture.output()).toBe(
    "waiting",
  );
}

function readStabilityBundle(fixture: ReturnType<typeof startFixture>, reason: string) {
  const directory = path.join(fixture.stateDir, "logs", "stability");
  const files = fs.readdirSync(directory).filter((file) => file.endsWith(`-${reason}.json`));
  expect(files).toHaveLength(1);
  return JSON.parse(fs.readFileSync(path.join(directory, files[0]!), "utf8"));
}

describe("runGatewayLoop failed-restart process lifetime", { timeout: 60_000 }, () => {
  const posixIt = process.platform === "win32" ? it.skip : it;

  posixIt("attaches the Node debugger on SIGUSR1 and restarts only on SIGUSR2", async () => {
    const fixture = startFixture(false, "", resolveTestNodeExecPath());
    await fixture.waitForOutput("ready:1");
    expect(fixture.child.kill("SIGUSR1")).toBe(true);
    await fixture.waitForOutput("Debugger listening on ws://127.0.0.1:");
    expect(fixture.output()).not.toContain("start:2");
    expect(fixture.child.kill("SIGUSR2")).toBe(true);
    await fixture.waitForOutput("ready:2");
    expect(fixture.child.kill("SIGTERM")).toBe(true);
    expect(await fixture.closed, fixture.output()).toEqual([0, null]);
    expect(fixture.output()).toContain("natural-exit");
  });

  posixIt.each(
    process.platform === "darwin"
      ? ["pending", "rejected", "rejected-idle", "retained", "retained-stop"]
      : ["rejected", "rejected-idle"],
  )("terminates failed native cleanup (%s)", async (mode) => {
    const pending = mode === "pending";
    const stop = pending || mode === "retained-stop" || mode === "rejected-idle";
    const retained = mode.startsWith("retained");
    const fixture = startFixture(false, retained ? "retained" : mode);
    await fixture.waitForOutput("ready:1");
    expect(fixture.child.kill(stop ? "SIGTERM" : "SIGUSR2")).toBe(true);
    const exited = await Promise.race([fixture.closed, delay(12_000, "still alive")]);
    expect(fixture.output()).not.toContain("start:2");
    if (retained) {
      expect(exited, fixture.output()).not.toBe("still alive");
      expect(fixture.output()).toContain("resources remain");
      return;
    }
    expect(exited, fixture.output()).toEqual(
      pending ? [null, "SIGKILL"] : mode === "rejected-idle" ? [null, "SIGUSR2"] : [1, null],
    );
    expect(fixture.output().includes("natural-exit")).toBe(mode === "rejected");
    const reason = pending
      ? "gateway.stop_shutdown_timeout"
      : stop
        ? "gateway.stop_close_failed"
        : "gateway.restart_close_failed";
    const bundle = readStabilityBundle(fixture, reason);
    expect(bundle.reason).toBe(reason);
    if (pending) {
      expect(fixture.output()).not.toContain("loop-returned:");
    } else {
      expect(bundle.evidence.shutdown.step).toBe("gateway-server-close");
      const successor = await beginGatewayBootLifecycle({ OPENCLAW_STATE_DIR: fixture.stateDir });
      expect(successor.restartResumeWindow).toBeDefined();
      expect(successor.previousCrash?.reason).toBe(
        `${stop ? "stop (SIGTERM)" : "restart (SIGUSR2)"}; ${reason}`,
      );
    }
  });

  // 4s overruns the 3s persistence grace; 9s also outlasts the drain graces.
  posixIt.each(["4000", "9000"])(
    "exits with a leaked handle once %sms persistence releases state custody",
    async (persistMs) => {
      const fixture = startFixture(false, "", process.execPath, persistMs);
      await fixture.waitForOutput("ready:1");
      expect(fixture.child.kill("SIGTERM")).toBe(true);
      await fixture.waitForOutput("persisted");
      const exited = await Promise.race([fixture.closed, delay(4_000, "still alive")]);
      expect(exited, fixture.output()).toEqual([null, "SIGTERM"]);
      expect(fixture.output()).toContain(
        "state custody release is waiting for restart.close.persistence",
      );
      expect(fixture.output()).not.toContain("successor cannot start");
    },
  );

  // Bun is unverified: the field hang ran on a Bun canary.
  posixIt("bounds a blocked main thread once state custody is released", async () => {
    const fixture = startFixture(false, "", process.execPath, "", "block");
    await fixture.waitForOutput("ready:1");
    expect(fixture.child.kill("SIGTERM")).toBe(true);
    const exited = await Promise.race([fixture.closed, delay(25_000, "still alive")]);
    expect(exited, fixture.output()).toEqual([null, "SIGKILL"]);
    expect(fixture.output()).toContain("hard-exit watchdog deadline reached");
  });

  posixIt.each([true, false])("holds failed-restart ownership: recovery=%s", async (recover) => {
    const fixture = startFixture();
    await fixture.waitForOutput("ready:1");
    fs.writeFileSync(fixture.faultPath, "refuse");
    await expectRestartWaiting(fixture, 2);
    if (recover) {
      await expectRestartWaiting(fixture, 3);
      fs.unlinkSync(fixture.faultPath);
      expect(fixture.child.kill("SIGUSR2")).toBe(true);
      await fixture.waitForOutput("ready:4");
    }
    expect(fixture.child.kill("SIGTERM")).toBe(true);
    expect(await fixture.closed, fixture.output()).toEqual([0, null]);
    if (!recover) {
      expect(fixture.output()).not.toContain("start:3");
    }
  });

  posixIt("closes the serving Gateway on terminal hangup", async () => {
    const fixture = startFixture();
    await fixture.waitForOutput("ready:1");
    expect(fixture.child.kill("SIGHUP")).toBe(true);
    expect(await fixture.closed, fixture.output()).toEqual([0, null]);
    expect(fixture.output()).toContain("natural-exit");
  });

  posixIt("releases process ownership when initial startup rejects", async () => {
    const fixture = startFixture(true);
    expect(await fixture.closed, fixture.output()).toEqual([1, null]);
    expect(fixture.output()).toContain("fixture startup refused");
  });
});

const startupStopScript = `
  import { once } from "node:events";
  import { acquireGatewayLock } from ${moduleUrl(gatewayDirectStopEntrypoints.gatewayLock)};
  import { withCliCommandCleanup, withCliProcessScope } from ${moduleUrl(gatewayDirectStopEntrypoints.cleanupScope)};
  import { runGatewayLoop } from ${moduleUrl(gatewayDirectStopEntrypoints.runLoop)};
  import { runCliWithExitFinalization } from ${moduleUrl(cliMessageExitEntrypoints.oneShotExit)};
  await withCliProcessScope(() => runCliWithExitFinalization({
    onError: (error) => console.error(error),
    run: () => withCliCommandCleanup(true, async () => {
      // An earlier startup step holds state custody, as startup maintenance does.
      const custody = await acquireGatewayLock({ databaseAccess: "none" });
      process.stdout.write("custody-held\\n");
      await once(process.stdin, "data");
      await custody.release();
      await runGatewayLoop({
        ownsProcessLifecycle: true,
        start: async () => {
          throw new Error("gateway startup continued after a stop");
        },
      });
    }),
  }));
`;

describe("gateway run stop before the run loop owns signals", { timeout: 60_000 }, () => {
  const posixIt = process.platform === "win32" ? it.skip : it;

  posixIt.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)(
    "releases startup custody and exits with the %s status",
    async (signal) => {
      const directory = fixtures.make("openclaw-startup-stop-");
      const configPath = path.join(directory, "openclaw.json");
      fs.writeFileSync(configPath, "{}");
      const env = {
        PATH: process.env.PATH,
        HOME: fs.mkdtempSync(path.join(directory, "home-")),
        TMPDIR: directory,
        OPENCLAW_STATE_DIR: path.join(directory, "state"),
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_NO_RESPAWN: "1",
        NODE_DISABLE_COMPILE_CACHE: "1",
        TSX_DISABLE_CACHE: "1",
        ESBUILD_WORKER_THREADS: "0",
      };
      const child = spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "--eval", startupStopScript],
        { env, stdio: ["pipe", "pipe", "pipe"] },
      );
      const tracked = fixtures.ownChild(child);
      const output = () => tracked.output.stdout + tracked.output.stderr;
      const reached = (text: string) =>
        Promise.race([
          new Promise<void>((resolve) => {
            const check = () => {
              if (output().includes(text)) {
                resolve();
              }
            };
            child.stdout.on("data", check);
            child.stderr.on("data", check);
            check();
          }),
          tracked.closed,
        ]);
      await reached("custody-held");
      const { ownerLockPath, stateLockPath } = resolveGatewayLockPaths(env);
      const heldLocks = () => [ownerLockPath, stateLockPath].filter((file) => fs.existsSync(file));
      expect(heldLocks(), output()).toEqual([ownerLockPath, stateLockPath]);
      expect(child.kill(signal)).toBe(true);
      await reached(`Command interrupted by ${signal}.`);
      child.stdin.on("error", () => {});
      child.stdin.end("continue\n");
      const exit = await tracked.closed;
      expect({ exit, heldLocks: heldLocks() }, output()).toEqual({
        exit: [{ SIGTERM: 143, SIGINT: 130, SIGHUP: 129 }[signal], null],
        heldLocks: [],
      });
      expect(output()).not.toContain("gateway startup continued after a stop");
    },
  );
});
