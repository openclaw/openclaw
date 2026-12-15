import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as gatewayService from "../daemon/service.js";
import { stateNativeProcessEntrypoints } from "../state/native-process-runtime.test-support.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { getOpenClawStatePredecessorSchema } from "../state/openclaw-state-schema-runtime.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { observeMainThreadSql } from "../test-utils/main-thread-sql-spies.test-support.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import { StateDatabaseOfflineMaintenanceError } from "./gateway-state-owner-errors.js";
import { assertStateDatabaseAccessAllowed } from "./gateway-state-owner.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import { getUpdateRunAsync } from "./update-run-reader.js";
import {
  createUpdateRunAsync,
  finishUpdateRunAsync,
  recordUpdateRunDiagnosticsAsync,
  recordUpdateRunPhaseAsync,
  recordUpdateRunStepAsync,
  recordUpdateRunVerificationAsync,
} from "./update-run-write.async.js";

const admissionClock = vi.hoisted(() => ({ now: 0n, delayCommit: false, commits: 0 }));
vi.mock("./sqlite-worker-operation-admission.js", async (original) => {
  const actual = await original<typeof import("./sqlite-worker-operation-admission.js")>();
  return {
    ...actual,
    createSqliteWorkerOperationAdmission: (
      ...[admit, attachment]: Parameters<typeof actual.createSqliteWorkerOperationAdmission>
    ) =>
      actual.createSqliteWorkerOperationAdmission((request, grant) => {
        if (admissionClock.delayCommit && request.stage === "commit") {
          admissionClock.commits++;
          admissionClock.now += 1_000_000_000n;
        }
        admit(request, grant);
      }, attachment),
  };
});

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    admissionClock.delayCommit = false;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await closeOpenClawStateDatabaseAsync();
    cleanup();
  }),
);

async function fixture(trigger: "cli" | "api" = "cli") {
  const options = { env: { OPENCLAW_STATE_DIR: tempDirs.make("update-mutations-") } };
  const { runId } = await createUpdateRunAsync({ trigger }, options);
  return {
    read: () => getUpdateRunAsync(runId, options),
    step: (
      value: Parameters<typeof recordUpdateRunStepAsync>[1],
      extra: { requireNoRecovery?: true } = {},
    ) => recordUpdateRunStepAsync(runId, value, { ...options, ...extra }),
    phase: (
      value: Parameters<typeof recordUpdateRunPhaseAsync>[1],
      patch: Parameters<typeof recordUpdateRunPhaseAsync>[2] = {},
    ) => recordUpdateRunPhaseAsync(runId, value, patch, options),
    verify: (
      value: Parameters<typeof recordUpdateRunVerificationAsync>[1],
      extra: { onlyIfRunning?: true } = {},
    ) => recordUpdateRunVerificationAsync(runId, value, { ...options, ...extra }),
    finish: (value: Parameters<typeof finishUpdateRunAsync>[1]) =>
      finishUpdateRunAsync(runId, value, options),
    diagnostics: (
      value: Parameters<typeof recordUpdateRunDiagnosticsAsync>[1],
      warn: (message: string) => void,
    ) => recordUpdateRunDiagnosticsAsync(runId, value, warn, options),
  };
}

function predecessor() {
  const options = { env: { OPENCLAW_STATE_DIR: tempDirs.make("update-cold-state-") } };
  const databasePath = resolveOpenClawStateSqlitePath(options.env);
  mkdirSync(path.dirname(databasePath), { recursive: true });
  using db = new DatabaseSync(databasePath);
  db.exec(getOpenClawStatePredecessorSchema(41));
  db.exec(`
    PRAGMA user_version = 41;
    INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
      VALUES ('primary', 'global', 41, 1, 1);
    INSERT INTO config_machine_state (state_key, value_json, updated_at_ms)
      VALUES ('state.schema.contentVersion', '41', 1);
    INSERT INTO state_leases (scope, lease_key, owner, created_at, updated_at)
      VALUES ('fixture', 'retained', 'original-owner', 1, 1);
  `);
  return { options, databasePath };
}

it("creates an update from a cold worker without migrating the serving database", async () => {
  const { options, databasePath } = predecessor();
  const run = await createUpdateRunAsync({ trigger: "cli" }, options);
  await recordUpdateRunPhaseAsync(run.runId, "staging", {}, options);
  await finishUpdateRunAsync(run.runId, { status: "failed", reason: "fixture" }, options);
  await closeOpenClawStateDatabaseAsync();

  using db = new DatabaseSync(databasePath, { readOnly: true });
  expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 41 });
  expect(
    db.prepare("SELECT schema_version FROM schema_meta WHERE meta_key = 'primary'").get(),
  ).toEqual({
    schema_version: 41,
  });
  expect(
    db
      .prepare(
        "SELECT value_json FROM config_machine_state WHERE state_key = 'state.schema.contentVersion'",
      )
      .get(),
  ).toEqual({ value_json: "41" });
  expect(db.prepare("SELECT owner FROM state_leases WHERE lease_key = 'retained'").get()).toEqual({
    owner: "original-owner",
  });
  expect(db.prepare("PRAGMA table_info(worker_session_placements)").all()).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ name: "confirmed_loss_recovery_json" })]),
  );
  expect(await getUpdateRunAsync(run.runId, options)).toMatchObject({
    status: "failed",
    reason: "fixture",
  });
});

it.each(["missing", "replacement"] as const)(
  "does not bootstrap over a captured existing database that becomes %s",
  async (state) => {
    const { options, databasePath } = predecessor();
    const context = captureOpenClawStateWorkerContext(options);
    renameSync(databasePath, `${databasePath}.retained`);
    if (state === "replacement") {
      new DatabaseSync(databasePath).close();
    }

    await expect(
      createUpdateRunAsync({ trigger: "cli" }, { ...options, context }),
    ).rejects.toThrow();
    if (state === "missing") {
      expect(existsSync(databasePath)).toBe(false);
    } else {
      using replacement = new DatabaseSync(databasePath, { readOnly: true });
      expect(
        replacement.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all(),
      ).toEqual([]);
    }
    using original = new DatabaseSync(`${databasePath}.retained`, { readOnly: true });
    expect(original.prepare("PRAGMA user_version").get()).toEqual({ user_version: 41 });
  },
);

it("warns when the real broker refuses optional progress but preserves required receipts", async () => {
  const run = await fixture();
  const held = createDeferred();
  let release = () => {};
  const messages = vi.spyOn(Worker.prototype, "emit").mockImplementation(function (
    this: Worker,
    event: string | symbol,
    ...args: unknown[]
  ) {
    if (event === "message") {
      messages.mockRestore();
      release = () => {
        EventEmitter.prototype.emit.call(this, event, ...args);
      };
      held.resolve();
      return true;
    }
    return EventEmitter.prototype.emit.call(this, event, ...args);
  });
  const step = { step: "candidate-state-snapshot", status: "in_progress" as const };
  const accepted = Promise.allSettled(Array.from({ length: 128 }, () => run.step(step)));
  const waiting = createDeferred();
  const expirations: Array<() => void> = [];
  const schedule = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, ms, ...args) => {
    const timer = schedule(callback, ms, ...args);
    if (ms === 10_000) {
      expirations.push(() => {
        clearTimeout(timer);
        callback(...args);
      });
      if (expirations.length === 5) {
        waiting.resolve();
      }
    }
    return timer;
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await held.promise;
    const optional = run.step(step);
    const required = run.step({ step: "finalize:checkpoint", status: "completed" });
    const activation = run.step({
      step: "plugins",
      status: "pending",
      pluginActivationIds: ["example"],
    });
    const noop = run.step({ step: "plugins", status: "completed" });
    const settlement = run.step({
      step: "plugins",
      status: "completed",
      settlePluginConvergence: true,
    });
    const outcomes = Promise.allSettled([optional, required, activation, noop, settlement]);
    await waiting.promise;
    for (const expire of expirations) {
      expire();
    }
    expect(await outcomes).toMatchObject([
      { status: "fulfilled", value: undefined },
      { status: "rejected", reason: { code: "overloaded" } },
      { status: "rejected", reason: { code: "overloaded" } },
      { status: "fulfilled", value: undefined },
      { status: "rejected", reason: { code: "overloaded" } },
    ]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("The update will continue"));
  } finally {
    vi.restoreAllMocks();
    release();
    expect((await accepted).every((result) => result.status === "fulfilled")).toBe(true);
  }
  expect(await run.finish({ status: "succeeded" })).toMatchObject({ status: "succeeded" });
});

it("warns on exhausted progress admission and keeps the real worker usable", async () => {
  const run = await fixture();
  admissionClock.now = process.hrtime.bigint();
  admissionClock.commits = 0;
  vi.spyOn(process.hrtime, "bigint").mockImplementation(() => admissionClock.now);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  admissionClock.delayCommit = true;
  try {
    await expect(
      run.step(
        { step: "candidate-state-snapshot", status: "in_progress" },
        { requireNoRecovery: true },
      ),
    ).resolves.toBeUndefined();
  } finally {
    admissionClock.delayCommit = false;
  }
  expect(admissionClock.commits).toBe(3);
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("The update will continue"));
  await run.phase("validating");
  const saved = await run.read();
  expect(saved?.phase).toBe("validating");
  expect(saved?.steps.some((step) => step.step === "candidate-state-snapshot")).toBe(false);
});

it("records Gateway update history off-thread and publishes merged writes to warm readers", async () => {
  const warn = vi.fn();
  const sql = observeMainThreadSql();
  sql.calibrate();
  let nativeCalls = 0;
  try {
    const run = await fixture("api");
    expect(await run.read()).toMatchObject({ status: "running" });
    await Promise.all([
      run.phase("validating", { target: { version: "2026.10.1" } }),
      run.step({ step: "notice:activating", status: "completed" }),
      run.verify({ booted: true }),
      run.diagnostics(
        { rollbackOutcome: { status: "not-needed", reason: "fixture update" } },
        warn,
      ),
    ]);
    expect(await run.read()).toMatchObject({
      phase: "validating",
      target: { version: "2026.10.1" },
      verification: { booted: true, rollbackOutcome: { status: "not-needed" } },
      steps: expect.arrayContaining([{ step: "notice:activating", status: "completed" }]),
    });
    await run.finish({ status: "succeeded", after: { version: "2026.10.1" } });
    await run.verify({ booted: false }, { onlyIfRunning: true });
    expect(await run.read()).toMatchObject({
      phase: "finished",
      status: "succeeded",
      after: { version: "2026.10.1" },
      verification: { booted: true },
    });
    await run.verify({ noticeDelivered: true });
    await run.verify({ noticeDelivered: false });
    expect((await run.read())?.verification.noticeDelivered).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    nativeCalls = sql.count();
  } finally {
    sql.restore();
  }
  expect(nativeCalls).toBe(0);
});

it.each(["selected", "unrelated", "replaced", "cancelled"] as const)(
  "records update progress only after the selected startup owner releases (%s)",
  async (ownership) => {
    vi.stubEnv("OPENCLAW_SYSTEMD_UNIT", "openclaw-ledger-startup.service");
    const controller = new AbortController();
    const cancellation = new Error("Startup update cancelled");
    const options = {
      env: { OPENCLAW_STATE_DIR: tempDirs.make("update-service-startup-") },
      signal: controller.signal,
    };
    const { runId } = await createUpdateRunAsync({ trigger: "cli" }, options);
    await closeOpenClawStateDatabaseAsync();
    const executable = resolveTestNodeExecPath();
    const ownerUrl = resolveRuntimeWorkerUrl(stateNativeProcessEntrypoints.gatewayStateOwner);
    const holders: Array<{ child: ReturnType<typeof spawn>; exited: Promise<unknown> }> = [];
    const startHolder = async () => {
      const child = spawn(
        executable,
        [
          ...resolveRuntimeWorkerArgv(ownerUrl, executable).slice(0, -1),
          "--input-type=module",
          "-e",
          `import { acquireGatewayStateOwner } from ${JSON.stringify(ownerUrl.href)};
       const owner = acquireGatewayStateOwner({
         databasePath: ${JSON.stringify(resolveOpenClawStateSqlitePath(options.env))},
         payload: { pid: process.pid, role: "sqlite-maintenance", createdAt: new Date().toISOString() }
       });
       process.on("message", () => { owner.release(); process.send("released"); });
       process.send("ready");`,
        ],
        { env: process.env, stdio: ["ignore", "ignore", "inherit", "ipc"] },
      );
      holders.push({ child, exited: once(child, "exit") });
      expect((await once(child, "message"))[0]).toBe("ready");
      return child;
    };
    const release = async (child: ReturnType<typeof spawn>) => {
      const response = once(child, "message");
      child.send("release");
      expect((await response)[0]).toBe("released");
    };
    try {
      const holder = await startHolder();
      const polled = createDeferred();
      const service = gatewayService.resolveGatewayService();
      vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue({
        ...service,
        readRuntime: async (env) => {
          if (
            env.OPENCLAW_SYSTEMD_UNIT !== "openclaw-ledger-startup.service" ||
            ownership === "unrelated"
          ) {
            return { status: "running", pid: process.pid };
          }
          if (ownership === "cancelled") {
            controller.abort(cancellation);
            return { status: "running", pid: holder.pid };
          }
          if (ownership === "selected") {
            const owners = await import("./gateway-state-owner.js");
            const assertAccess = owners.assertStateDatabaseAccessAllowed;
            vi.spyOn(owners, "assertStateDatabaseAccessAllowed").mockImplementation((...args) => {
              try {
                assertAccess(...args);
              } catch (error) {
                if (
                  error instanceof StateDatabaseOfflineMaintenanceError &&
                  error.holderPid === holder.pid
                ) {
                  polled.resolve();
                }
                throw error;
              }
            });
          } else {
            await release(holder);
            if (ownership === "replaced") {
              await startHolder();
            }
          }
          return { status: "running", pid: holder.pid };
        },
      });
      const recorded = recordUpdateRunStepAsync(
        runId,
        { step: "prepare:install", status: "in_progress" },
        options,
      );
      const settled = vi.fn();
      void recorded.then(settled, settled);
      if (ownership === "selected") {
        await Promise.race([polled.promise, recorded]);
        expect(settled).not.toHaveBeenCalled();
        await release(holder);
        await recorded;
        await closeOpenClawStateDatabaseAsync();
      } else if (ownership === "cancelled") {
        await expect(recorded).rejects.toBe(cancellation);
        expect(() =>
          assertStateDatabaseAccessAllowed(resolveOpenClawStateSqlitePath(options.env)),
        ).toThrow(StateDatabaseOfflineMaintenanceError);
        await release(holder);
      } else {
        const failure = await recorded.catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(StateDatabaseOfflineMaintenanceError);
        expect(failure).toMatchObject({ holderPid: holders.at(-1)!.child.pid });
        await release(holders.at(-1)!.child);
      }
      const saved = await getUpdateRunAsync(runId, options);
      if (ownership === "selected") {
        expect(saved?.steps).toContainEqual(
          expect.objectContaining({ step: "prepare:install", status: "in_progress" }),
        );
      } else {
        expect(saved?.steps).not.toContainEqual(
          expect.objectContaining({ step: "prepare:install" }),
        );
      }
    } finally {
      for (const { child } of holders) {
        child.kill();
      }
      await Promise.all(holders.map(({ exited }) => exited));
    }
  },
);
