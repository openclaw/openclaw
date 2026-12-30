import "./update-command-execution.test-support.js";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { withStateMaintenanceWait } from "../../infra/gateway-state-owner-cold-admission.js";
import { StateDatabaseOfflineMaintenanceError } from "../../infra/gateway-state-owner-errors.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { UpdateRequesterRevokedError } from "../../infra/update-requester-authority.js";
import { createUpdateRun } from "../../infra/update-run-ledger.js";
import {
  loadUpdateRecovery,
  UpdateRecoveryRequiredError,
} from "../../infra/update-run-recovery.js";
import { createAgentSchemaInspectionWorker } from "../../state/openclaw-agent-schema-inspection-worker.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../../state/openclaw-state-db-contract.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { inspectOpenClawStateOwnershipWithWorker } from "../../state/openclaw-state-ownership-worker.js";
import { resolveTestNodeExecPath } from "../../test-utils/node-process.js";
import * as sleeping from "../../utils/sleep.js";
import { createGatewayRestartDeadline } from "../daemon-cli/restart-health-deadline.js";
import type { UpdateCommandOptions } from "./shared.js";
import { createUpdateCommandExecutionGuards } from "./update-command-execution-guards.js";
import { executeMutableUpdate } from "./update-command-execution.js";
import { updateExecutorNativeEntrypoints as native } from "./update-command-executor-native-runtime.test-support.js";

const { bindExecutionGuards, executionParams, mocks, successfulUpdate } =
  await import("./update-command-execution.test-support.js");

const temporary = useAutoCleanupTempDirTracker(afterAll);
let child: ChildProcess;
let exited: Promise<unknown>;
let stderr = "";
let currentOptions: UpdateCommandOptions | undefined;

async function request(message: object) {
  const reply = once(child, "message");
  child.send(message);
  return await Promise.race([
    reply,
    exited.then(() => {
      throw new Error(`Maintenance fixture exited: ${stderr}`);
    }),
  ]);
}

beforeAll(async () => {
  const root = temporary.make("update-maintenance-child-");
  const lockUrl = resolveRuntimeWorkerUrl(native.gatewayLock);
  child = spawn(
    resolveTestNodeExecPath(),
    [
      ...(lockUrl.pathname.endsWith(".ts") ? ["--import", path.resolve("scripts/tsx.mjs")] : []),
      "--input-type=module",
      "--eval",
      `const { acquireGatewayLock } = await import(${JSON.stringify(lockUrl.href)});
       const { createRetainedUpdateRecovery } = await import(${JSON.stringify(resolveRuntimeWorkerUrl(native.retainedRecovery).href)});
       let lock;
       process.on('message', async message => {
         if (message.acquire) {
           lock = await acquireGatewayLock({env:message.acquire,role:'sqlite-maintenance',allowInTests:true,timeoutMs:0});
           if (!lock) throw new Error('Missing native maintenance owner');
           if (message.releaseAfterMs) setTimeout(() => { void lock?.release(); lock = undefined; }, message.releaseAfterMs);
         } else if (message.recover) {
           const from = {root:message.root,nodePath:process.execPath,version:'1.0.0',buildId:null};
           lock.run(() => createRetainedUpdateRecovery({runId:message.recover,from,to:{...from,version:'2.0.0'}},{env:message.env}));
         } else if (message.release) {
           await lock?.release(); lock = undefined;
         } else if (message.exit) {
           await lock?.release(); process.disconnect(); return;
         }
         process.send({ready:true,pid:process.pid});
       });`,
    ],
    {
      env: { ...process.env, HOME: root, OPENCLAW_STATE_DIR: root },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  child.stderr!.on("data", (chunk) => (stderr += String(chunk)));
  exited = once(child, "exit");
});

afterAll(async () => {
  await closeOpenClawStateDatabaseAsync();
  child?.send({ exit: true });
  await exited;
});

afterEach(async () => {
  currentOptions?.run?.deadline?.dispose();
  currentOptions = undefined;
  await request({ release: true });
});

async function fixture() {
  const root = temporary.make("update-maintenance-state-");
  const env = { HOME: root, OPENCLAW_STATE_DIR: root };
  const { runId } = createUpdateRun({ trigger: "cli" }, { env });
  await closeOpenClawStateDatabaseAsync();
  const opts: UpdateCommandOptions = { json: true, run: { runId, env } };
  currentOptions = opts;
  const guard = createUpdateCommandExecutionGuards(opts, root);
  return { root, env, runId, opts, guard };
}

it.each(["held", "released"] as const)(
  "waits for a %s maintenance owner before package-to-Git mutation",
  async (owner) => {
    const f = await fixture();
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const wait = vi.spyOn(sleeping, "sleep").mockImplementation(async (ms) => {
      if (owner === "released") {
        await request({ release: true });
      } else {
        now += 30_000 + ms;
      }
    });
    let mutated = false;
    mocks.runGitUpdate.mockImplementation(async (options) => {
      await options.validateCandidate("/candidate");
      await closeOpenClawStateDatabaseAsync();
      await request({ acquire: f.env });
      expect(() => f.guard.assertCurrent()).toThrow("undergoing offline maintenance");
      await options.beforeGitMutation({});
      mutated = true;
      return { ...successfulUpdate, mode: "git" };
    });
    const result = await executeMutableUpdate(
      await bindExecutionGuards({
        ...executionParams("git"),
        installKind: "package",
        switchToGit: true,
        channel: "dev",
        root: f.root,
        opts: f.opts,
      }),
    );
    if (owner === "released") {
      expect(result?.result.status, result?.failure?.detail).toBe("ok");
    } else {
      expect(result?.result, result?.failure?.detail).toMatchObject({
        reason: "state-maintenance-busy",
        recovery: { serviceRestartSafe: true },
      });
      expect(result?.failure?.detail).toContain(`sqlite-maintenance process ${child.pid}`);
      expect(result?.failure?.detail).toContain("retry openclaw update");
      expect(mocks.serviceStopped).toBe(false);
    }
    expect(wait).toHaveBeenCalled();
    expect(mutated).toBe(owner === "released");
  },
);

it.each(["recovery", "revocation", "interruption", "deadline"] as const)(
  "preserves fresh %s while maintenance is pending",
  async (change) => {
    const f = await fixture();
    let authorized = true;
    f.opts.run!.requesterAuthority = { requester: {}, isCurrent: () => authorized };
    const guard = createUpdateCommandExecutionGuards(f.opts, f.root);
    await request({ acquire: f.env });
    let now = 0;
    if (change === "deadline") {
      vi.spyOn(performance, "now").mockImplementation(() => now);
      f.opts.run!.deadline = createGatewayRestartDeadline({ timeoutMs: 30_000 });
    }
    vi.spyOn(Atomics, "wait").mockImplementation(() => {
      throw new Error("The guard must keep its deadline and cancellation while it waits.");
    });
    for (const assertGuard of [
      guard.assertCurrent,
      guard.assertBoundChildCurrent,
      () => guard.admitExecutor(f.opts.run!.executorFence!),
    ]) {
      expect(() => withStateMaintenanceWait(() => assertGuard())).toThrow(
        StateDatabaseOfflineMaintenanceError,
      );
    }
    const sleep = sleeping.sleep;
    vi.spyOn(sleeping, "sleep").mockImplementation(async () => {
      if (change === "recovery") {
        await request({ recover: f.runId, env: f.env, root: f.root });
        await request({ release: true });
      } else if (change === "revocation") {
        authorized = false;
      } else if (change === "interruption") {
        f.opts.run!.interrupted = true;
      } else {
        now = 30_001;
        f.opts.run!.deadline!.remainingMs();
        await sleep(1, f.opts.run!.deadline!.signal);
      }
    });
    if (change === "deadline") {
      await expect(withStateMaintenanceWait(() => guard.waitForCurrent())).rejects.toMatchObject({
        reason: "state-maintenance-busy",
        message: expect.stringContaining(`sqlite-maintenance process ${child.pid}`),
      });
    } else {
      await expect(withStateMaintenanceWait(() => guard.waitForCurrent())).rejects.toBeInstanceOf(
        change === "recovery" ? UpdateRecoveryRequiredError : UpdateRequesterRevokedError,
      );
    }
  },
);

it("waits for a short maintenance lock only inside the update command", async () => {
  const f = await fixture();
  await request({ acquire: f.env, releaseAfterMs: 300 });
  expect(() => loadUpdateRecovery(f.runId, { env: f.env })).toThrow(
    StateDatabaseOfflineMaintenanceError,
  );
  expect(
    withStateMaintenanceWait(() => loadUpdateRecovery(f.runId, { env: f.env })),
  ).toBeUndefined();
});

it("spends one wait budget per update command and then names the owner", async () => {
  const f = await fixture();
  await request({ acquire: f.env });
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (now += 1_000));
  withStateMaintenanceWait(() => {
    expect(() => loadUpdateRecovery(f.runId, { env: f.env })).toThrow(
      `sqlite-maintenance process ${child.pid}`,
    );
    const spent = now;
    expect(spent).toBeGreaterThanOrEqual(5_000);
    const blocked = vi.spyOn(Atomics, "wait");
    expect(() => loadUpdateRecovery(f.runId, { env: f.env })).toThrow(
      StateDatabaseOfflineMaintenanceError,
    );
    expect(blocked).not.toHaveBeenCalled();
  });
});

it.each([
  ["ownership", (pathname: string) => inspectOpenClawStateOwnershipWithWorker(pathname)],
  [
    "schema",
    async (pathname: string) => {
      await using reader = createAgentSchemaInspectionWorker();
      return await reader.inspectState(
        { pathname, supportedVersion: OPENCLAW_STATE_SCHEMA_VERSION, purpose: "maintenance" },
        undefined,
      );
    },
  ],
] as const)("passes the wait on to the %s process", async (_name, inspect) => {
  const f = await fixture();
  const databasePath = path.join(f.root, "state", "openclaw.sqlite");
  await request({ acquire: f.env });
  const reader = openNodeSqliteDatabase(databasePath);
  onTestFinished(() => reader.close());
  reader.prepare("SELECT 1 FROM sqlite_schema").all();
  const startedAt = performance.now();
  await expect(inspect(databasePath)).rejects.toThrow(`sqlite-maintenance process ${child.pid}`);
  const elapsed = performance.now() - startedAt;
  const inspected = withStateMaintenanceWait(() => inspect(databasePath));
  setTimeout(() => child.send({ release: true }), elapsed + 500);
  await expect(inspected).resolves.toBeTruthy();
});
