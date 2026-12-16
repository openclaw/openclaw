import { fork } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, assert, expect, it, vi } from "vitest";
import { withWorkerPreload } from "../../test/helpers/runtime-preload.js";
import { stopChildProcess } from "../../test/helpers/stop-child-process.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { clearRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import {
  revokeSqliteDatabaseAdmissionsForPath,
  readSqliteDatabaseIntegrityVerification,
  readSqliteDatabaseCleanClose,
  retireSqliteDatabaseAdmissionForPath,
} from "../infra/sqlite-database-admission.js";
import * as workerAdmission from "../infra/sqlite-worker-operation-admission.js";
import {
  assertAgentDatabaseAdmitted,
  isAgentDatabaseCorruptionRefusal,
  readAgentDatabaseAdmissionRefusal,
} from "./agent-database-admission.js";
import { stateNativeProcessEntrypoints } from "./native-process-runtime.test-support.js";
import { retainAgentDatabase } from "./openclaw-agent-db-borrower.js";
import {
  createOpenClawAgentDatabaseClaim,
  type OpenClawAgentDatabaseClaim,
} from "./openclaw-agent-db-identity.js";
import {
  claimOpenClawAgentDatabaseLease,
  releaseOpenClawAgentDatabaseLease,
} from "./openclaw-agent-db-lease.js";
import {
  closeCachedOpenClawAgentDatabase,
  recordOpenClawAgentDatabaseOpenFailure,
} from "./openclaw-agent-db-lifecycle.js";
import {
  clearOpenClawAgentDatabaseValidationCache,
  getOpenClawAgentDatabaseValidation as getValidation,
  invalidateOpenClawAgentDatabaseValidation as invalidateValidation,
} from "./openclaw-agent-db-validation-cache.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  closeOpenClawAgentDatabaseByPath as closeAgent,
  openOpenClawAgentDatabase as openAgent,
} from "./openclaw-agent-db.js";
import { removeAgentIntegrityMetadataForTest } from "./openclaw-agent-db.test-support.js";
import type { AgentDatabaseExecutionScope } from "./openclaw-agent-execution-contract.js";
import {
  createNativeIntegrityGeneration as nativeGeneration,
  createNativeIntegritySource as sourceFor,
} from "./openclaw-agent-execution-native.test-support.js";
import { captureOpenClawAgentDatabaseExecution as capture } from "./openclaw-agent-execution.js";
import { registerRestartRecoveryAdmissionTests } from "./openclaw-agent-restart-recovery.test-support.js";
import { createOpenClawDatabaseMaintenanceScope } from "./openclaw-state-db-async-lifecycle.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "./openclaw-state-db.js";
import { captureOpenClawStateWorkerContext as workerContext } from "./openclaw-state-worker-context.js";
import * as stateWorkerStore from "./openclaw-state-worker-store.js";

const counter = vi.hoisted(() => ({
  path: "",
  checks: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2),
  workers: new Set<Worker>(),
}));
vi.mock("../infra/worker-cpu.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/worker-cpu.js")>();
  const preload = `
    import { DatabaseSync } from "node:sqlite";
    import { workerData } from "node:worker_threads";
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function(sql) {
      const statement = prepare.call(this, sql);
      const match = /^PRAGMA (integrity_check|foreign_key_check)(?:[(]'sqlite_schema'[)])?;?$/i.exec(sql.trim());
      if (this.location() === workerData.testIntegrityPath && match) {
        for (const method of ["all", "get", "iterate", "run"]) {
          const execute = statement[method].bind(statement);
          statement[method] = (...args) => {
            Atomics.add(new Int32Array(workerData.testIntegrityChecks),
              match[1].toLowerCase() === "integrity_check" ? 0 : 1, 1);
            return execute(...args);
          };
        }
      }
      return statement;
    };
  `;
  return {
    ...actual,
    createCpuTrackedWorker(
      filename: string | URL,
      options: ConstructorParameters<typeof Worker>[1],
    ) {
      const worker = actual.createCpuTrackedWorker(
        filename,
        withWorkerPreload(options, preload, {
          testIntegrityPath: counter.path,
          testIntegrityChecks: counter.checks,
        }),
      );
      if (String(filename).includes("sqlite-store.worker")) {
        counter.workers.add(worker);
        worker.once("exit", () => counter.workers.delete(worker));
      }
      return worker;
    },
  };
});

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawAgentDatabasesForTest();
    closeOpenClawStateDatabaseForTest();
    clearRuntimeConfigSnapshot();
    vi.unstubAllEnvs();
    cleanup();
  }),
);

const makeEnv = (prefix: string) => ({
  OPENCLAW_STATE_DIR: fs.realpathSync(tempDirs.make(prefix)),
});
const checks = () => Array.from(new Int32Array(counter.checks));
const initialized = (scope: AgentDatabaseExecutionScope, sessionId: string, agentId = "main") =>
  scope.execute({
    type: "session.transcript.initialize",
    input: { sessionKey: `agent:${agentId}:${sessionId}`, sessionId },
  });

it("publishes a corrupt worker open to Gateway admission", async () => {
  const env = makeEnv("agent-worker-corrupt-open-");
  const database = openAgent({ agentId: "main", env });
  await closeOpenClawAgentDatabasesAsync();
  const file = fs.openSync(database.path, "r+");
  try {
    fs.writeSync(file, Buffer.alloc(100, 0xa5), 0, 100, 0);
  } finally {
    fs.closeSync(file);
  }
  const damaged = fs.readFileSync(database.path);
  await using generation = nativeGeneration(database, workerContext({ env }));
  await expect(generation.run(generation.source, async () => "opened")).rejects.toThrow();
  const refusal = readAgentDatabaseAdmissionRefusal("main", { env });
  expect(refusal && isAgentDatabaseCorruptionRefusal(refusal)).toBe(true);
  expect(fs.readFileSync(database.path)).toEqual(damaged);
});

it.each(["confirmed close", "native exit"] as const)(
  "uses native close evidence before recovering an agent lease (%s)",
  async (outcome) => {
    const env = { OPENCLAW_STATE_DIR: tempDirs.make("agent-native-close-") };
    const database = openAgent({ agentId: "main", env });
    const shared = openOpenClawStateDatabase({ env });
    const leases = () =>
      shared.db
        .prepare("SELECT lease_id FROM agent_database_leases WHERE path = ? ORDER BY lease_id")
        .all(database.path);
    const hostLeases = leases();
    expect(hostLeases).toHaveLength(1);
    const workers: Worker[] = [];
    const observeWorker = (worker: Worker) => workers.push(worker);
    using cleanup = vi.spyOn(stateWorkerStore, "openOpenClawStateWorkerCleanupStore");
    await using generation = nativeGeneration(database, workerContext({ env }));
    process.on("worker", observeWorker);
    try {
      await expect(generation.run(generation.source, async () => "opened")).resolves.toBe("opened");
      expect(leases()).toHaveLength(2);
      const validation = getValidation(database);
      assert(validation, "native generation must publish validation before retirement");
      process.off("worker", observeWorker);
      if (outcome === "native exit") {
        expect(workers.length).toBeGreaterThan(0);
        await Promise.all(workers.map((worker) => worker.terminate()));
        expect(leases()).toHaveLength(2);
        expect(cleanup).not.toHaveBeenCalled();
        expect(Atomics.load(new Int32Array(validation.valid), 0)).toBe(0);
        expect(getValidation(database)).toBeUndefined();
      }
      await generation.close();
      expect(leases()).toEqual(hostLeases);
      expect(cleanup).toHaveBeenCalledTimes(outcome === "confirmed close" ? 0 : 1);
      if (outcome === "confirmed close") {
        expect(Atomics.load(new Int32Array(validation.valid), 0)).toBe(1);
      }
    } finally {
      process.off("worker", observeWorker);
    }
  },
);

it.each(["cleanup", "protocol"] as const)(
  "retires every borrower when native opening fails (%s)",
  async (failure) => {
    const options = { agentId: "main", env: makeEnv("agent-open-failure-") };
    closeAgent(openAgent(options).path);
    const [rejected, retained] = [capture(options), capture(options)] as const;
    const refusal = new Error("Physical owner refused native agent open");
    const cleanupError = new Error("Physical owner cleanup failed after granting open");
    let nativeCurrent = true;
    let domainOpenRequests = 0;
    const source = sourceFor(() => {});
    const createAdmission = workerAdmission.createSqliteWorkerOperationAdmission;
    const fault = vi
      .spyOn(workerAdmission, "createSqliteWorkerOperationAdmission")
      .mockImplementation((admit, attachment) => {
        if (!isRecord(attachment) || attachment.kind !== "agent-execution") {
          return createAdmission(admit, attachment);
        }
        if (failure === "protocol") {
          const admission = createAdmission(admit, attachment);
          admission.port.postMessage(
            { kind: "native-settlement", settlement: { kind: "invalid" } },
            [],
          );
          admission.service();
          return admission;
        }
        return createAdmission((request, grant) => {
          if (!nativeCurrent) {
            throw refusal;
          }
          if (request.stage === "open") {
            domainOpenRequests += 1;
          }
          admit(request, grant);
          if (request.stage === "open" && domainOpenRequests === 1) {
            nativeCurrent = false;
            throw cleanupError;
          }
        }, attachment);
      });
    const operation = vi.fn(async () => "not admitted");
    try {
      const opening = rejected.runExisting(source, operation);
      if (failure === "cleanup") {
        await expect(opening).rejects.toBeInstanceOf(AggregateError);
        await expect(opening).rejects.toMatchObject({
          cause: refusal,
          errors: [refusal, { errors: [cleanupError] }],
        });
        expect(domainOpenRequests).toBe(1);
      } else {
        await expect(opening).rejects.toThrow("SQLite worker native settlement is invalid");
      }
      nativeCurrent = true;
      expect(() => retained.assertCurrent()).toThrow(
        "Agent database execution admission is closed",
      );
      await expect(retained.runExisting(source, operation)).rejects.toThrow(
        "Agent database execution admission is closed",
      );
      expect(operation).not.toHaveBeenCalled();
    } finally {
      fault.mockRestore();
      nativeCurrent = true;
      await Promise.all([rejected.release(), retained.release()]);
      await closeOpenClawAgentDatabasesAsync();
    }
  },
);

it.each([
  ["verified", 0],
  ["two-leases", 0],
  ["two-leases-missing-metadata", 0],
  ["two-leases-stale", 0],
  ["two-leases-unknown-owner", 0],
  ["two-leases-unclean", 0],
  ["prepared-existing", 0],
  ["invalidated", 0],
  ["failed", 0],
  ["revoked-before-grant", 0],
  ["revoked-after-verification-admission", 0],
  ["missing-metadata", 0],
  ["closed-host", 0],
  ["closed-host-blocked", 0],
  ["closed-host-blocked-last", 0],
  ["closed-host-revoked", 0],
  ["closed-host-replaced", 0],
  ["closed-host-no-receipt", 0],
  ["closed-host-no-receipt-rollback", 0],
] as const)(
  "native execution borrows only current host integrity proof (%s)",
  async (proof, expectedChecks) => {
    const env = makeEnv("agent-native-integrity-");
    const database = openAgent({ agentId: "main", env });
    expect(getValidation(database)).toBeDefined();
    const verifiedAt = readSqliteDatabaseIntegrityVerification(database.path)?.verifiedAt;
    expect(verifiedAt).toBeDefined();
    counter.path = database.path;
    counter.checks = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
    const context = workerContext({ env });
    const closedHost = proof.startsWith("closed-host");
    const missingReceipt = proof.startsWith("closed-host-no-receipt");
    const siblingLease =
      (closedHost && !missingReceipt && proof !== "closed-host-blocked-last") ||
      proof.startsWith("two-leases")
        ? claimOpenClawAgentDatabaseLease({ agentId: database.agentId, path: database.path, env })
        : undefined;
    if (proof === "two-leases") {
      expect(readSqliteDatabaseCleanClose(database.path)).toBe(false);
    }
    if (proof === "two-leases-missing-metadata") {
      removeAgentIntegrityMetadataForTest(database.path);
    }
    if (proof === "two-leases-stale" || proof === "two-leases-unknown-owner") {
      openOpenClawStateDatabase({ env })
        .db.prepare("UPDATE agent_database_leases SET owner_start_time = ? WHERE lease_id = ?")
        .run(proof === "two-leases-stale" ? -1 : null, siblingLease!);
    } else if (proof === "two-leases-unclean") {
      releaseOpenClawAgentDatabaseLease(siblingLease!, { env });
    }
    const claim: OpenClawAgentDatabaseClaim | undefined = closedHost
      ? undefined
      : createOpenClawAgentDatabaseClaim(database, retainAgentDatabase(database.db));
    if (proof === "closed-host-blocked" || proof === "closed-host-blocked-last") {
      database.db.exec("INSERT INTO auth_profile_state VALUES ('checkpoint', '{}', 1)");
      using reader = openNodeSqliteDatabase(database.path, { readOnly: true });
      reader.exec("BEGIN");
      reader
        .prepare("SELECT state_json FROM auth_profile_state WHERE state_key='checkpoint'")
        .get();
      database.db.exec("UPDATE auth_profile_state SET updated_at=2 WHERE state_key='checkpoint'");
      closeCachedOpenClawAgentDatabase(database);
      expect(database.db.isOpen).toBe(false);
      expect(readSqliteDatabaseCleanClose(database.path)).toBe(false);
    } else if (closedHost) {
      closeAgent(database.path);
    }
    if (missingReceipt) {
      clearOpenClawAgentDatabaseValidationCache(database.path);
      revokeSqliteDatabaseAdmissionsForPath(database.path);
      if (proof === "closed-host-no-receipt-rollback") {
        using writer = openNodeSqliteDatabase(database.path);
        writer.exec("PRAGMA journal_mode=DELETE");
      }
    }
    const assertCurrent = () => {
      claim?.assertCurrent();
      context.admission.assertCurrent();
    };
    let revokedBeforeGrant = false;
    let revokedAfterVerificationAdmission = false;
    const source = sourceFor(assertCurrent, (request) => {
      if (request.stage !== "prepare" || !isRecord(request.facts)) {
        return;
      }
      if (proof === "revoked-before-grant" && request.facts.kind === "shared-owner") {
        invalidateValidation(database.path, "a maintenance write");
        revokedBeforeGrant = true;
      }
      if (
        proof === "revoked-after-verification-admission" &&
        request.facts.kind === "agent-validation-start"
      ) {
        invalidateValidation(database.path, "a maintenance write");
        revokedAfterVerificationAdmission = true;
      }
    });
    using ownership = new DisposableStack();
    if (siblingLease) {
      ownership.defer(() => releaseOpenClawAgentDatabaseLease(siblingLease, { env }, "read-only"));
    }
    ownership.defer(() => claim?.release());
    await using generation = nativeGeneration(database, context, assertCurrent);
    if (
      proof === "invalidated" ||
      proof === "closed-host-revoked" ||
      proof === "revoked-after-verification-admission"
    ) {
      invalidateValidation(database.path, "a maintenance write");
    } else if (proof === "closed-host-replaced") {
      fs.copyFileSync(database.path, `${database.path}.replacement`);
      fs.renameSync(`${database.path}.replacement`, database.path);
    } else if (proof === "failed") {
      recordOpenClawAgentDatabaseOpenFailure(database.path, new Error("Synthetic host failure"));
    } else if (proof === "missing-metadata") {
      invalidateValidation(database.path, "a maintenance write");
      revokeSqliteDatabaseAdmissionsForPath(database.path);
    }
    const operation = vi.fn(async () => "opened");
    if (proof === "failed" || proof === "revoked-after-verification-admission") {
      await expect(generation.run(source, operation)).rejects.toThrow(
        proof === "failed"
          ? "OpenClaw agent database claim is no longer current"
          : "Agent schema admission changed before publication",
      );
      expect(operation).not.toHaveBeenCalled();
      expect(proof === "failed" ? getValidation(database) : revokedAfterVerificationAdmission).toBe(
        proof === "failed" ? undefined : true,
      );
    } else {
      await expect(
        generation.run(source, operation, undefined, proof === "prepared-existing"),
      ).resolves.toBe("opened");
      expect(revokedBeforeGrant).toBe(proof === "revoked-before-grant");
    }
    await generation.close();
    expect(checks()).toEqual([expectedChecks, expectedChecks]);
    if (proof === "closed-host-blocked-last") {
      expect(readSqliteDatabaseCleanClose(database.path)).toBe(true);
      expect(readSqliteDatabaseIntegrityVerification(database.path)?.verifiedAt).toBe(verifiedAt);
    }
  },
);

it("recovers killed owners without scans and leaves corruption verification to explicit maintenance", async () => {
  const env = { OPENCLAW_STATE_DIR: tempDirs.make("agent-process-death-") };
  const cases = [
    "same-boot",
    "checkpointed-wal",
    "foreign-boot",
    "legacy-lease",
    "pid-reused",
    "lease-less-unclean",
    "corrupt-page",
    "interrupted-admission",
  ];
  const childUrl = resolveRuntimeWorkerUrl(stateNativeProcessEntrypoints.agentDatabaseCrash);
  const child = fork(fileURLToPath(childUrl), cases, {
    execArgv: resolveRuntimeWorkerArgv(childUrl).slice(0, -1),
    env: { ...process.env, ...env },
    silent: true,
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  type Fixture = { agentId: string; path: string; corruptionOffset: number };
  let fixtures: Fixture[];
  try {
    fixtures = await new Promise<Fixture[]>((resolve, reject) => {
      const failed = () => reject(new Error(`Crash fixture exited before opening: ${stderr}`));
      child.once("error", reject);
      child.once("exit", failed);
      child.once("message", (message) => {
        child.off("exit", failed);
        resolve(message as Fixture[]);
      });
    });
  } finally {
    await stopChildProcess(child, 5_000, { force: true });
  }
  expect(child.signalCode).toBe("SIGKILL");
  expect(fixtures.map((fixture) => fixture.agentId)).toEqual(cases);
  const shared = openOpenClawStateDatabase({ env });
  for (const fixture of fixtures) {
    const { agentId, path: pathname } = fixture;
    const held = shared.db
      .prepare("SELECT * FROM agent_database_leases WHERE path=?")
      .get(pathname);
    expect(held).toMatchObject({ owner_pid: child.pid, owner_start_time: expect.any(Number) });
    if (agentId === "interrupted-admission") {
      expect(readSqliteDatabaseIntegrityVerification(pathname)).toBeUndefined();
    } else {
      expect(readSqliteDatabaseCleanClose(pathname)).toBe(false);
    }
    if (agentId === "checkpointed-wal") {
      expect(fs.statSync(`${pathname}-wal`).size).toBe(0);
    } else {
      expect(fs.statSync(`${pathname}-wal`).size).toBeGreaterThan(32);
    }
    if (agentId === "foreign-boot") {
      shared.db
        .prepare("UPDATE agent_database_leases SET provenance=? WHERE path=?")
        .run(`process-v1:${"0".repeat(64)}`, pathname);
    } else if (agentId === "legacy-lease") {
      shared.db
        .prepare("UPDATE agent_database_leases SET provenance=NULL WHERE path=?")
        .run(pathname);
    } else if (agentId === "pid-reused") {
      shared.db
        .prepare("UPDATE agent_database_leases SET owner_pid=?, owner_start_time=-1 WHERE path=?")
        .run(process.pid, pathname);
    } else if (agentId === "lease-less-unclean") {
      shared.db.prepare("DELETE FROM agent_database_leases WHERE path=?").run(pathname);
    }
    if (agentId === "corrupt-page") {
      const file = fs.openSync(pathname, "r+");
      try {
        fs.writeSync(file, Buffer.from([0]), 0, 1, fixture.corruptionOffset);
      } finally {
        fs.closeSync(file);
      }
    }

    if (agentId === "corrupt-page") {
      const maintenance = createOpenClawDatabaseMaintenanceScope({ sqliteIntegrityCheck: "full" });
      try {
        expect(() => maintenance.run(() => openAgent({ agentId, path: pathname, env }))).toThrow(
          /integrity|malformed|corrupt/i,
        );
      } finally {
        await maintenance.close();
      }
      continue;
    }
    counter.path = pathname;
    counter.checks = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
    const context = workerContext({ env });
    const assertCurrent = () => {
      context.admission.assertCurrent();
      assertAgentDatabaseAdmitted(agentId, { env });
    };
    const source = sourceFor(assertCurrent);
    await using generation = nativeGeneration(fixture, context, assertCurrent, () =>
      context.admission.assertCurrent(),
    );
    const expectedChecks = [0, 0];
    const sessionKey = `agent:${agentId}:after-crash`;
    await expect(
      generation.run(source, (scope) => {
        expect(checks(), agentId).toEqual(expectedChecks);
        return initialized(scope, "after-crash", agentId);
      }),
    ).resolves.toMatchObject({ kind: "session-transcript-initialized", sessionKey });
    await generation.close();
    expect(readSqliteDatabaseIntegrityVerification(pathname)?.verifiedAt).toBeUndefined();
    expect(fs.existsSync(`${pathname}.seal`)).toBe(false);
    clearOpenClawAgentDatabaseValidationCache(pathname);
    retireSqliteDatabaseAdmissionForPath(pathname);
    await using restart = nativeGeneration(fixture, context, assertCurrent);
    await expect(restart.run(source, async () => "reopened")).resolves.toBe("reopened");
    expect(checks(), agentId).toEqual(expectedChecks);
    await restart.close();
    expect(readSqliteDatabaseIntegrityVerification(pathname)).toBeUndefined();
    expect(readSqliteDatabaseCleanClose(pathname)).toBe(false);
    using reopened = openNodeSqliteDatabase(pathname, { readOnly: true });
    expect(reopened.prepare("SELECT store_json FROM auth_profile_store").all()).toEqual([
      { store_json: '{"ok":true}' },
    ]);
    expect(reopened.prepare("SELECT state_key FROM auth_profile_state").all()).toEqual([
      { state_key: "committed-wal" },
    ]);
  }
});

it("settles peer native leases when close revokes a shared worker's opening executor", async () => {
  const options = Array.from({ length: 5 }, () => ({
    agentId: "main",
    env: makeEnv("agent-close-peers-"),
  }));
  const source = sourceFor(() => {});
  const peers = options.map((target) => capture(target));
  const execution = peers.pop()!;
  for (const peer of peers) {
    await peer.prepare(source);
  }
  let closing: Promise<void> | undefined;
  const preparing = execution.prepare({
    ...source,
    createAdmission(binding) {
      return source.createAdmission({
        ...binding,
        authorize(request) {
          if (
            !closing &&
            request.stage === "prepare" &&
            isRecord(request.facts) &&
            request.facts.kind === "agent-open-resume"
          ) {
            closing = closeOpenClawAgentDatabasesAsync();
            void closing.catch(() => {});
          }
          binding.authorize(request);
        },
      });
    },
  });
  try {
    await expect(preparing).rejects.toThrow("Agent database execution admission is closed");
    expect(closing).toBeDefined();
    await closing;
    for (const owner of options) {
      expect(
        openOpenClawStateDatabase({ env: owner.env })
          .db.prepare("SELECT lease_id FROM agent_database_leases")
          .all(),
      ).toEqual([]);
    }
  } finally {
    await Promise.allSettled([
      preparing,
      closing,
      execution.release(),
      ...peers.map((peer) => peer.release()),
    ]);
  }
});

registerRestartRecoveryAdmissionTests({ makeEnv });
