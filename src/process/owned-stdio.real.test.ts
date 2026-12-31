import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { Duplex } from "node:stream";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  isProcessAlive,
  waitForProcessExit,
} from "../../test/scripts/live-process-fixture.test-support.js";
import { runGatewayCloseSteps } from "../gateway/server-shutdown.js";
import { resolveRuntimeWorkerArgv } from "../infra/runtime-worker-url.js";
import { retainGatewayPluginMetadata } from "../plugins/plugin-metadata-lifecycle.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import {
  closeOwnedStdioProcess,
  createOwnedStdioProcess,
  type OwnedStdioProcess,
  type OwnedStdioProcessOptions,
} from "./owned-stdio.js";
import * as relaySpawn from "./spawn-broker/relay-integration.js";
import { createChildAdapter } from "./supervisor/adapters/child.js";
import { runWithProcessCleanupBudget } from "./supervisor/cleanup-budget.js";
import { readLines } from "./supervisor/service-child-group-anchor.preparation.test-support.js";

const nodeScript = (source: string) => [process.execPath, "-e", source];
const windows = process.platform === "win32";

function observe<T extends OwnedStdioProcess>(child: T) {
  onTestFinished(async () => {
    await closeOwnedStdioProcess(child, { force: true }).catch(() => undefined);
  });
  const output = { stdout: "", stderr: "" };
  const line = Promise.withResolvers<void>();
  child.onStdout((chunk) => {
    output.stdout += chunk;
    if (output.stdout.includes("\n")) {
      line.resolve();
    }
  });
  child.onStderr((chunk) => {
    output.stderr += chunk;
  });
  return { child, output, line: line.promise };
}

async function spawnScript(source: string, options: Omit<OwnedStdioProcessOptions, "argv"> = {}) {
  return observe(await createOwnedStdioProcess({ argv: nodeScript(source), ...options }));
}

function captureCleanupTrace() {
  const dirs = createTempDirTracker();
  const directory = dirs.make("openclaw-cleanup-trace-");
  const previous = process.env.OPENCLAW_UI_E2E_DIAGNOSTIC_DIR;
  process.env.OPENCLAW_UI_E2E_DIAGNOSTIC_DIR = directory;
  onTestFinished(() => {
    if (previous === undefined) {
      delete process.env.OPENCLAW_UI_E2E_DIAGNOSTIC_DIR;
    } else {
      process.env.OPENCLAW_UI_E2E_DIAGNOSTIC_DIR = previous;
    }
    dirs.cleanup();
  });
  return () =>
    readdirSync(directory)
      .filter((name) => name.startsWith("service-child-") && name.endsWith(".jsonl"))
      .flatMap((name) =>
        readFileSync(path.join(directory, name), "utf8")
          .trim()
          .split("\n")
          .map((line): unknown => JSON.parse(line)),
      );
}

it.skipIf(windows)(
  "closes Gateway metadata after an exited service loses its stdin-end write",
  async () => {
    const spawnRelay = relaySpawn.spawnServiceChildRelay;
    const cleanupStarted = Promise.withResolvers<Promise<unknown>>();
    let failedWrites = 0;
    const spawnSpy = vi.spyOn(relaySpawn, "spawnServiceChildRelay").mockImplementation((params) => {
      const spawned = spawnRelay(params);
      const control = spawned.child.stdio[3];
      if (!(control instanceof Duplex)) {
        throw new Error("Expected the private service control pipe");
      }
      const write = control.write.bind(control);
      vi.spyOn(control, "write").mockImplementation((chunk, encoding, callback) => {
        const message: unknown = JSON.parse(chunk.toString());
        if (isRecord(message) && message.type === "stdin-end") {
          failedWrites++;
          callback?.(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
          return false;
        }
        return write(chunk, encoding, callback);
      });
      readLines(control, (line) => {
        const message: unknown = JSON.parse(line);
        if (isRecord(message) && message.type === "root-result") {
          const cleanup = closeOwnedStdioProcess(child);
          void cleanup.catch(() => {});
          cleanupStarted.resolve(cleanup);
        }
      });
      return spawned;
    });
    onTestFinished(() => spawnSpy.mockRestore());
    const metadata = retainGatewayPluginMetadata(createTestGatewayScheduler());
    const { child } = await spawnScript('process.stdin.once("data", () => process.exit(0));', {
      terminateOnHostLoss: true,
    });
    const shutdownErrors: string[] = [];
    const closing = runGatewayCloseSteps({
      owner: {
        connectionWork: { drain: async () => {} },
        stopConnectionDependentSidecars() {},
        stopRegisteredGatewayLifetimeSidecars() {},
        stopRegisteredPostReadySidecars() {},
        runClosePrelude() {},
        sealAndJoinRegisteredSidecarStops() {},
      },
      close: async () => {
        await metadata.close(async () => {
          await cleanupStarted.promise;
        });
      },
      onError: (message) => shutdownErrors.push(message),
    });
    child.stdin!.write("exit\n");
    await expect(closing).resolves.toBeUndefined();
    expect(failedWrites).toBe(1);
    expect(shutdownErrors).toEqual([]);
    await expect(child.wait()).resolves.toEqual({ code: 0, signal: null });
    await expect(child.waitForExtinction!()).resolves.toBeUndefined();
  },
);

it.runIf(process.platform === "linux")(
  "kills a stopped native anchor before the shutdown deadline",
  async () => {
    const readTrace = captureCleanupTrace();
    const { child, output, line } = await spawnScript(
      "setInterval(() => {}, 1_000); console.log(process.ppid, process.pid);",
    );
    await line;
    const [anchor, command] = output.stdout.trim().split(" ").map(Number) as [number, number];
    expect(existsSync(`/proc/${anchor}/cmdline`)).toBe(true);
    try {
      process.kill(anchor, "SIGSTOP");
      const cleanup = runWithProcessCleanupBudget(
        { deadline: performance.now() + 4_000, warn() {} },
        () => closeOwnedStdioProcess(child, { force: true }),
      );
      await expect(cleanup).rejects.toThrow("did not answer forced cancellation");
      await expect.poll(() => existsSync(`/proc/${anchor}`)).toBe(false);
      await expect.poll(() => existsSync(`/proc/${command}`)).toBe(false);
      expect(readTrace()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            phase: "retirement-deadline",
            anchorPid: anchor,
            commandPid: command,
            state: "active",
            lineageClosed: false,
          }),
        ]),
      );
    } finally {
      if (existsSync(`/proc/${anchor}`)) {
        process.kill(anchor, "SIGCONT");
      }
      if (existsSync(`/proc/${command}`)) {
        process.kill(command, "SIGKILL");
      }
    }
  },
);

it.runIf(process.platform === "linux")(
  "starts from Node source with the process-group fallback and ends with a killed host",
  async ({ signal }) => {
    const owner = new URL("./owned-stdio.ts", import.meta.url);
    const execPath = resolveTestNodeExecPath();
    const host = spawn(
      execPath,
      [
        ...resolveRuntimeWorkerArgv(owner, execPath).slice(0, -1),
        "--input-type=module",
        "-e",
        `const { createCoreOwnedStdioProcess } = await import(${JSON.stringify(owner.href)});
         const child = await createCoreOwnedStdioProcess({
           argv: ["/bin/sh", "-c", "trap '' TERM; sleep 1000 & echo $$ $!; wait"],
           allowProcessGroupFallback: true,
           terminateOnHostLoss: true,
         });
         child.onStdout((chunk) => process.stdout.write(chunk));`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const exited = once(host, "exit");
    let pids: number[] = [];
    try {
      const [line] = await withinTest(
        awaitGateBeforeSettlement(
          once(host.stdout, "data"),
          exited,
          "host exited before its child started",
        ),
        signal,
      );
      pids = String(line).trim().split(" ").map(Number);
      expect(pids.map(isProcessAlive)).toEqual([true, true]);
      host.kill("SIGKILL");
      await exited;
      await Promise.all(pids.map((pid) => waitForProcessExit(pid, signal)));
    } finally {
      host.kill("SIGKILL");
      await exited;
      for (const pid of pids.filter(isProcessAlive)) {
        process.kill(pid, "SIGKILL");
      }
    }
  },
);

it("drains protocol output and shutdown diagnostics before confirming real stdio cleanup", async () => {
  const readTrace = process.platform === "linux" ? captureCleanupTrace() : undefined;
  const diagnostic = "shutdown: 🌊\n".repeat(8192);
  const { child, output } = await spawnScript(
    `process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write("done\\n", () => {
    process.stderr.write("shutdown: 🌊\\n".repeat(8192), () => process.exit(0));
  });
});`,
    { env: {}, exactEnv: true },
  );
  const result = child.wait();
  await closeOwnedStdioProcess(child);
  await expect(result).resolves.toEqual({ code: 0, signal: null });
  expect(output).toEqual({ stdout: "done\n", stderr: diagnostic });
  if (readTrace) {
    const trace = readTrace();
    expect(trace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ phase: "root-exit", rootExited: true }),
        expect.objectContaining({ phase: "root-result-output-settled" }),
        expect.objectContaining({ phase: "lineage-settled", lineageClosed: true }),
        expect.objectContaining({ phase: "closing-written", descendantsReaped: true }),
      ]),
    );
    expect(JSON.stringify(trace)).not.toContain("shutdown: 🌊");
  }
});

it.runIf(windows)("certifies inherited stdio after parent exit", async () => {
  const { child, output, line } =
    await spawnScript(`const { spawn } = require("node:child_process");
process.stdin.once("data", () => {
  const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true, stdio: ["ignore", "inherit", "inherit"]
  });
  grandchild.once("spawn", () => process.stdout.write(String(grandchild.pid) + "\\n", () => process.exit(0)));
});`);
  const rootExit = Promise.withResolvers<void>();
  child.onExit(() => rootExit.resolve());
  child.stdin!.write("start\n");
  await Promise.all([rootExit.promise, line]);
  const pid = Number(output.stdout.trim());
  expect(pid).toBeGreaterThan(1);
  expect(() => process.kill(pid, 0)).not.toThrow();
  await closeOwnedStdioProcess(child, { force: true });
  await expect(child.waitForExtinction!()).resolves.toEqual({ status: "confirmed" });
  expect(() => process.kill(pid, 0)).toThrow();
});

it.runIf(windows)("preserves IPC and interactive stdin inside the Job", async () => {
  const { adapter, ready } = await createChildAdapter({
    argv: nodeScript(`process.once("message", (message) => {
  process.stdout.write(message.type + "\\n");
  process.stdin.once("data", (data) => process.stdout.write(data, () => process.exit(0)));
});`),
    ownedWorker: true,
    stdinMode: "pipe-open",
  });
  const { output, line } = observe(adapter);
  await ready;
  await adapter.openStartGate!();
  await line;
  adapter.stdin!.write("interactive\n");
  await adapter.wait();
  await expect(adapter.waitForExtinction!()).resolves.toEqual({ status: "confirmed" });
  expect(output.stdout).toBe("openclaw-worker-start-v1\ninteractive\n");
});
