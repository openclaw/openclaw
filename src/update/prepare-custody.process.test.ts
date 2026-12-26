import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
} from "../../test/helpers/fixture-receipts.js";
import { requireNodeTool } from "../../test/helpers/node-toolchain.js";
import { withinTest } from "../../test/helpers/promise.js";
import { stopChildProcess } from "../../test/helpers/stop-child-process.js";
import { getFileLockProcessStartTime, isPidDefinitelyDead } from "../shared/pid-alive.js";
import { executable, repository, retainPreparationFixture, root } from "./prepare.test-support.js";
import { acquireUpdateLock, readTrial, readUpdateLock, resolvePrefix } from "./store.js";

const exec = promisify(execFile);
const node = requireNodeTool("node");
const sourceRoot = fileURLToPath(new URL("../../", import.meta.url));

type Outcome = { status: string; reason?: string };
type Driver = {
  label: string;
  child: ChildProcess;
  exited: Promise<void>;
  result: Promise<Outcome>;
};
type WriterIdentity = { pids: number[]; cwd: string };

it.for(["killed", "completed"] as const)(
  "preserves preparation custody when its parent is %s",
  { timeout: 90_000 },
  async (disposition, { signal }) => {
    vi.stubEnv("HOME", root);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
    const target = await repository(false, ">=1", true);
    const receipts = await openFixtureReceiptChannel();
    const drivers: Driver[] = [];
    const observedWriters = new Set<string>();
    const capturedProcesses = new Map<number, number | null>();
    const labels = ["first", "second"];
    const identityFile = (label: string) => path.join(root, `${label}.writer.json`);
    const pnpmFile = (label: string) => path.join(root, `${label}.pnpm.pid`);
    const failures: unknown[] = [];
    try {
      const writerSource = `
  ${fixtureReceiptClientSource(receipts.endpoint)}
  import fs from "node:fs";
  import path from "node:path";
  const label = process.env.OPENCLAW_TEST_UPDATE_OWNER;
  const base = process.env.OPENCLAW_TEST_UPDATE_ROOT;
  const identity = path.join(base, label + ".writer.json");
  fs.writeFileSync(identity, JSON.stringify({
    pids: [process.pid, Number(process.env.OPENCLAW_TEST_BUILD_PID), Number(process.env.OPENCLAW_TEST_SHELL_PID)],
    cwd: process.cwd(),
  }));
  sendReceipt(identity, "ready");
  await awaitRelease(identity, "probe");
  fs.writeFileSync(path.join(process.cwd(), "custody-probe"), "writer-alive");
  sendReceipt(identity, "wrote");
  await awaitRelease(identity, "finish");
  `;
      const buildFile = path.join(target.source, "build.cjs");
      const originalBuild = await fs.readFile(buildFile, "utf8");
      await fs.writeFile(
        buildFile,
        `const { spawn } = require("node:child_process");
  const writer = spawn(process.execPath, ["--input-type=module", "--eval", ${JSON.stringify(writerSource)}], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, OPENCLAW_TEST_BUILD_PID: String(process.pid), OPENCLAW_TEST_SHELL_PID: String(process.ppid) },
  });
  writer.once("error", (error) => { throw error; });
  writer.once("exit", (code) => {
    if (code !== 0) { process.exitCode = 1; return; }
    ${originalBuild}
  });
  `,
      );
      const git = (cwd: string, ...args: string[]) => exec("git", ["-C", cwd, ...args]);
      await git(target.source, "add", "build.cjs");
      await git(target.source, "commit", "-m", "fixture: hold candidate writer");
      await git(target.source, "push", path.join(root, "remote.git"), "HEAD:main");
      await git(target.checkout, "pull", "--ff-only");

      const pnpmPath = path.join(root, "bin", "pnpm");
      const pnpmSource = (await fs.readFile(pnpmPath, "utf8")).replace(/^#![^\n]*\n/u, "");
      await executable(
        "pnpm",
        pnpmSource.replace(
          "const result = cp.spawnSync",
          `if (args[0] === "build") fs.writeFileSync(require("node:path").join(process.env.OPENCLAW_TEST_UPDATE_ROOT, process.env.OPENCLAW_TEST_UPDATE_OWNER + ".pnpm.pid"), String(process.pid));
  const result = cp.spawnSync`,
        ),
        node,
      );

      const driverFile = path.join(root, "update-driver.mts");
      await fs.writeFile(
        driverFile,
        `import fs from "node:fs/promises";
  import path from "node:path";
  import { prepareUpdate } from ${JSON.stringify(new URL("./run.ts", import.meta.url).href)};
  import { createUpdateRunAsync } from ${JSON.stringify(new URL("../infra/update-run-write.async.ts", import.meta.url).href)};
  import { openOpenClawStateDatabase, closeOpenClawStateDatabaseAsync, closeOpenClawStateDatabaseForTest } from ${JSON.stringify(new URL("../state/openclaw-state-db.ts", import.meta.url).href)};
  import { closeDefaultRetainedNativeWorkerSource } from ${JSON.stringify(new URL("../infra/worker-native-lifecycle.ts", import.meta.url).href)};
  openOpenClawStateDatabase({ env: process.env });
  const run = await createUpdateRunAsync({ trigger: "cli" });
  const outcome = await prepareUpdate({
    runId: run.runId, runningRoot: ${JSON.stringify(target.checkout)}, runningVersion: "2026.11.20",
    channel: "dev", node: ${JSON.stringify(node)}, timeoutMs: 60_000,
  });
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  await closeDefaultRetainedNativeWorkerSource();
  await fs.writeFile(path.join(${JSON.stringify(root)}, process.env.OPENCLAW_TEST_UPDATE_OWNER + ".result.json"), JSON.stringify(outcome));
  `,
      );

      async function start(label: string): Promise<Driver> {
        const child = spawn(
          node,
          ["--import", path.join(sourceRoot, "scripts/tsx.mjs"), driverFile],
          {
            cwd: sourceRoot,
            env: {
              ...process.env,
              OPENCLAW_TEST_UPDATE_ROOT: root,
              OPENCLAW_TEST_UPDATE_OWNER: label,
            },
            stdio: ["ignore", "ignore", "pipe"],
          },
        );
        let stderr = "";
        child.stderr?.on("data", (chunk: Buffer) => {
          stderr = (stderr + chunk.toString()).slice(-8192);
        });
        const exited = once(child, "exit").then(() => {});
        const result = exited.then(async () => {
          if (child.exitCode !== 0) {
            throw new Error(`Updater exited ${child.exitCode}/${child.signalCode}: ${stderr}`);
          }
          return JSON.parse(
            await fs.readFile(path.join(root, `${label}.result.json`), "utf8"),
          ) as Outcome;
        });
        void result.catch(() => {});
        const driver = { label, child, exited, result };
        drivers.push(driver);
        await once(child, "spawn");
        return driver;
      }

      async function observeWriter(label: string) {
        await receipts.waitFor(identityFile(label), "ready");
        const identity = JSON.parse(
          await fs.readFile(identityFile(label), "utf8"),
        ) as WriterIdentity;
        const pids = [...identity.pids, Number(await fs.readFile(pnpmFile(label), "utf8"))];
        for (const pid of pids) {
          expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
          capturedProcesses.set(pid, getFileLockProcessStartTime(pid));
        }
        observedWriters.add(label);
        return identity;
      }

      const first = await start("first");
      const identity = await withinTest(
        Promise.race([
          observeWriter("first"),
          first.result.then((outcome) => {
            throw new Error(
              `Preparation ended before writer readiness: ${JSON.stringify(outcome)}`,
            );
          }),
        ]),
        signal,
      );
      const held = await readUpdateLock();
      expect(held?.pid).toBe(first.child.pid);
      const registrations = (await git(target.checkout, "worktree", "list", "--porcelain")).stdout;
      const checkoutStatus = (await git(target.checkout, "status", "--porcelain")).stdout;
      const manifest = await fs.readFile(path.join(identity.cwd, "package.json"), "utf8");
      if (disposition === "killed") {
        first.child.kill("SIGKILL");
        await withinTest(first.exited, signal);
      }
      receipts.release(identityFile("first"), "probe");
      await withinTest(receipts.waitFor(identityFile("first"), "wrote"), signal);
      expect(await fs.readFile(path.join(identity.cwd, "custody-probe"), "utf8")).toBe(
        "writer-alive",
      );
      if (disposition === "killed") {
        const second = await start("second");
        const observation = await withinTest(
          Promise.race([
            second.result.then((outcome) => ({ kind: "result" as const, outcome })),
            observeWriter("second").then(() => ({ kind: "writer" as const })),
          ]),
          signal,
        );
        expect(observation).toMatchObject({
          kind: "result",
          outcome: { status: "failed", reason: "update-running" },
        });
        expect((await readUpdateLock())?.runId).toBe(held?.runId);
        expect(await fs.readFile(path.join(identity.cwd, "package.json"), "utf8")).toBe(manifest);
        expect((await git(target.checkout, "worktree", "list", "--porcelain")).stdout).toBe(
          registrations,
        );
      } else {
        receipts.release(identityFile("first"), "finish");
        expect(await withinTest(first.result, signal)).toMatchObject({ status: "pending" });
        expect(await readTrial()).toMatchObject({ phase: "pending" });
        expect(await readUpdateLock()).toBeNull();
        const next = await acquireUpdateLock(
          { runId: "next", deadlineMs: 60_000 },
          resolvePrefix(),
        );
        expect(next.acquired).toBe(true);
        if (next.acquired) {
          await next.release();
        }
      }
      expect((await git(target.checkout, "status", "--porcelain")).stdout).toBe(checkoutStatus);
    } catch (error) {
      failures.push(error);
    }
    try {
      const incomplete = new Set<string>();
      const errors: unknown[] = [];
      for (const label of labels) {
        try {
          receipts.release(identityFile(label), "probe");
          receipts.release(identityFile(label), "finish");
        } catch (error) {
          errors.push(error);
        }
      }
      for (const driver of drivers) {
        if (
          driver.child.pid !== undefined &&
          (driver.child.exitCode !== 0 || driver.child.signalCode !== null) &&
          !observedWriters.has(driver.label)
        ) {
          incomplete.add(driver.label);
        }
        try {
          await stopChildProcess(driver.child, 5_000, { force: true });
          await driver.exited;
        } catch (error) {
          errors.push(error);
        }
      }
      const remaining = new Set(capturedProcesses.keys());
      const optionalText = (file: string) =>
        fs.readFile(file, "utf8").catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return undefined;
          }
          throw error;
        });
      for (const label of labels) {
        try {
          const pnpm = await optionalText(pnpmFile(label));
          if (pnpm !== undefined) {
            remaining.add(Number(pnpm));
          }
          const raw = await optionalText(identityFile(label));
          if (raw !== undefined) {
            for (const pid of (JSON.parse(raw) as WriterIdentity).pids) {
              remaining.add(pid);
            }
          } else if (pnpm !== undefined) {
            incomplete.add(label);
          }
        } catch (error) {
          errors.push(error);
        }
      }
      const settlements = await Promise.allSettled(
        [...remaining].map(async (pid) => {
          expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
          await vi.waitUntil(
            () => {
              if (isPidDefinitelyDead(pid)) {
                return true;
              }
              const captured = capturedProcesses.get(pid);
              const current = getFileLockProcessStartTime(pid);
              return captured != null && current !== null && captured !== current;
            },
            { timeout: 10_000, interval: 10 },
          );
        }),
      );
      for (const settled of settlements) {
        if (settled.status === "rejected") {
          errors.push(settled.reason);
        }
      }
      if (incomplete.size) {
        errors.push(new Error(`Incomplete child inventory: ${[...incomplete].join(", ")}`));
      }
      if (errors.length) {
        throw new AggregateError(errors, "Fixture processes did not settle");
      }
    } catch (error) {
      retainPreparationFixture();
      failures.push(
        new Error(`Fixture process settlement failed; retained ${root}`, { cause: error }),
      );
    }
    try {
      await receipts.close();
    } catch (error) {
      retainPreparationFixture();
      failures.push(error);
    }
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, "Preparation test and cleanup failed", {
        cause: failures[0],
      });
    }
  },
);
