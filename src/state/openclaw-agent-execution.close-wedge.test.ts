import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, assert, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { withWorkerPreload } from "../../test/helpers/runtime-preload.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { makeUserMessage } from "../../test/helpers/user-message.js";
import { createModelOwnershipFixture } from "../agents/embedded-agent-runner/run/model-setup.ownership.test-support.js";
import { assertAgentHarnessRunAdmission } from "../agents/embedded-agent-runner/run/session-bootstrap.js";
import { resolveEmbeddedSandboxInfoExecPolicy } from "../agents/embedded-agent-runner/sandbox-info.js";
import { withPreparedExecDefaults } from "../agents/exec-defaults.preparation.js";
import * as harnessRuntime from "../agents/harness/runtime-plugin.js";
import {
  sessionManagerOpenTranscriptCohort,
  sessionManagerReleaseTranscript,
} from "../agents/sessions/session-manager-core.js";
import { sessionManagerReadInitialContext } from "../agents/sessions/session-manager-current-turn.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { withPreparedToolConstruction } from "../agents/tool-construction-preparation.js";
import { createTestReplyOperation } from "../auto-reply/reply/reply-run-registry.test-helpers.js";
import { bindReplyAdmissionRelease } from "../auto-reply/reply/reply-turn-admission-lifecycle.js";
import { createReplySessionEntryHandle } from "../auto-reply/reply/session-entry-handle.js";
import { ensureSkillSnapshot } from "../auto-reply/reply/session-updates.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { prepareForeignLiveSessionPendingInputEntries } from "../config/sessions/session-accessor.pending-inputs.js";
import { loadReplySessionInitializationSnapshot } from "../config/sessions/session-accessor.reset.js";
import { loadSessionEntryForAdmission } from "../config/sessions/session-accessor.sqlite-entry-admission.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry-replace.js";
import * as entryOperations from "../config/sessions/session-accessor.sqlite-entry.js";
import { createSessionActorFactory } from "../config/sessions/session-actor-durable.js";
import { readSessionColdTranscript } from "../config/sessions/session-cold-storage-state.js";
import { runSessionColdStorageMaintenance } from "../config/sessions/session-cold-storage.js";
import {
  createSessionColdStorageFixture,
  maintenanceConfig,
} from "../config/sessions/session-cold-storage.test-support.js";
import * as entryReadFacts from "../config/sessions/session-entry-read-facts.js";
import { readSessionHistoryPageInWorker } from "../config/sessions/session-history-worker-runtime.js";
import { composeSessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import { readSessionTranscriptAnchorsAsync } from "../config/sessions/session-transcript-anchor-read.js";
import { prepareSessionTranscriptHydration } from "../config/sessions/session-transcript-hydration.js";
import * as historyReaders from "../config/sessions/session-transcript-worker-readers.js";
import { sessionStoreLane } from "../config/sessions/session-transcript-worker-resources.js";
import { withOwnedSessionTranscriptWrites } from "../config/sessions/transcript-write-context.js";
import * as backoff from "../infra/backoff.js";
import { formatErrorMessageWithCode } from "../infra/errors.js";
import * as databaseAdmission from "../infra/sqlite-database-admission.js";
import { classifyGatewayStorageFailure } from "../infra/sqlite-error-diagnostics.js";
import {
  hasSqliteWorkerOutcomeUnknown,
  isSqliteWorkerError,
  SqliteWorkerError,
  type SqliteWorkerExecutionAuthority,
} from "../infra/sqlite-worker-contract.js";
import {
  createSqliteWorkerOperationAdmission,
  readSqliteWorkerExecutionAuthority,
} from "../infra/sqlite-worker-operation-admission.js";
import * as workerAdmission from "../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../infra/sqlite-worker-owner-probe.test-support.js";
import { resolveSqliteBrokerWorkerCount } from "../infra/worker-pool-sizing.js";
import {
  acknowledgeReplySessionTransition,
  acquireReplyOperationSessionActor,
  getReplyOperationSessionTarget,
} from "../sessions/session-controller.session-reader.js";
import { waitForReplyRunSuccessorAdmission } from "../sessions/session-controller.wait.js";
import * as skillSnapshots from "../skills/runtime/session-snapshot.js";
import { beginAgentDeletionJournal } from "../test-utils/agent-deletion-journal.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { agentDatabaseLifecycle } from "./openclaw-agent-db-lifecycle.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  closeOpenClawAgentDatabasesAsync,
  getOpenClawAgentDatabaseIfOpen,
  withOpenClawAgentDatabaseAdmission,
} from "./openclaw-agent-db.js";
import type { AgentDatabaseRequestExecutionSource } from "./openclaw-agent-execution-admission-contract.js";
import { readAgentDatabaseExecutionAuthority } from "./openclaw-agent-execution-authority.js";
import type { AgentDatabaseExecutionScope } from "./openclaw-agent-execution-contract.js";
import { captureOpenClawAgentDatabaseExecution } from "./openclaw-agent-execution.js";
import { runOpenClawAgentWorkerWrite } from "./openclaw-agent-write-admission.js";
import { closeOpenClawStateDatabaseAsync, openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "./openclaw-state-worker-context.js";
import {
  createOpenClawStateWorkerLease,
  executeOpenClawStateWorker,
} from "./openclaw-state-worker-store.js";

const fault = vi.hoisted(() => ({
  marker: "close-wedge-kill-marker",
  enabled: new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT),
  workers: new Set<Worker>(),
  ownerByGeneration: new WeakMap<Int32Array, Worker>(),
}));

vi.mock("../infra/worker-cpu.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/worker-cpu.js")>();
  const preload = `
    import { DatabaseSync } from "node:sqlite";
    import { MessagePort, workerData } from "node:worker_threads";
    // Fault 2: transient lease insertion/cleanup failures.
    const originalPrepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (sql) {
      if ([5, 6].includes(Atomics.load(new Int32Array(workerData.closeWedgeEnabled), 0)) &&
          (Atomics.load(new Int32Array(workerData.closeWedgeEnabled), 0) === 6 ||
          this.location()?.endsWith("openclaw-agent.sqlite")) && /insert into/i.test(sql)) {
        const pages = originalPrepare.call(this, "PRAGMA page_count").get().page_count;
        this.exec("PRAGMA max_page_count=" + pages);
      }
      const statement = originalPrepare.call(this, sql);
      if (/insert into|delete from "?agent_database_leases"?/i.test(sql)) {
        // DELETE RETURNING uses all() on Node or iterate() on Bun; exit-time
        // close must hit the same fault as reclamation through run().
        for (const method of ["run", "all", "iterate"]) {
          const execute = statement[method].bind(statement);
          statement[method] = (...args) => {
            const fault = new Int32Array(workerData.closeWedgeEnabled);
            if (/insert into "?agent_database_leases"?/i.test(sql) &&
                (Atomics.compareExchange(fault, 0, 3, 0) === 3 || Atomics.load(fault, 0) === 4)) {
              Atomics.add(fault, 2, 1);
              throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
            }
            if (/delete from "?agent_database_leases"?/i.test(sql)) {
              Atomics.add(fault, 1, 1);
              const mode = Atomics.load(fault, 0);
              // Fail only the first agent's lease. A schema trigger would prevent its peers
              // from reopening the shared database after a worker exits.
              if (mode === 7 && originalPrepare.call(this,
                  "SELECT 1 FROM agent_database_leases WHERE agent_id = 'first' AND lease_id = ?").get(args[0])) {
                throw new Error("controlled lease release failure");
              }
              if (mode === 1) {
                throw Object.assign(new Error("disk I/O error"), { code: "ERR_SQLITE_ERROR", errcode: 10, errstr: "disk I/O error" });
              }
            }
            try {
              return execute(...args);
            } catch (error) {
              if (/insert into/i.test(sql) && [5, 6].includes(Atomics.load(fault, 0)) && error.errcode === 13) {
                // Lose the reply after a real SQLITE_FULL, leaving its outcome unknown to the host.
                Atomics.add(fault, 3, 1);
                process.exit(3);
              }
              throw error;
            }
          };
        }
      }
      return statement;
    };
    const on = MessagePort.prototype.on;
    MessagePort.prototype.on = function (event, listener) {
      if (event !== "message") {
        return on.call(this, event, listener);
      }
      return on.call(this, event, function (message) {
        if (Atomics.load(new Int32Array(workerData.closeWedgeEnabled), 0)) {
          let text = "";
          try {
            const input = message && message.input;
            text = input ? Buffer.from(input.buffer, input.byteOffset, input.byteLength).toString("latin1") : "";
          } catch {}
          if (text.includes(workerData.closeWedgeMarker)) {
            process.exit(3);
          }
        }
        return listener.call(this, message);
      });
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
          closeWedgeMarker: fault.marker,
          closeWedgeEnabled: fault.enabled,
        }),
      );
      const post = worker.postMessage.bind(worker);
      worker.postMessage = (message: unknown, transfers) => {
        const authority = isRecord(message) && message.executionAuthority;
        if (isRecord(authority) && authority.native instanceof Int32Array) {
          fault.ownerByGeneration.set(authority.native, worker);
        }
        post(message, transfers);
      };
      fault.workers.add(worker);
      worker.once("exit", () => fault.workers.delete(worker));
      return worker;
    },
  };
});

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    Atomics.store(new Int32Array(fault.enabled), 0, 0);
    vi.restoreAllMocks();
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    cleanup();
  }),
);
const makeEnv = () => ({
  OPENCLAW_STATE_DIR: fs.realpathSync(tempDirs.make("agent-close-wedge-")),
});
const capture = (env: ReturnType<typeof makeEnv>, agentId = "first") =>
  captureOpenClawAgentDatabaseExecution({ agentId, env });
const faultState = new Int32Array(fault.enabled);

function releaseOnExit(...resources: { release(): void | Promise<void> }[]) {
  return {
    async [Symbol.asyncDispose]() {
      Atomics.store(faultState, 0, 0);
      for (const resource of resources) {
        await resource.release();
      }
    },
  };
}

function initialize(execution: ReturnType<typeof capture>, sessionId: string, key = sessionId) {
  return execution.runExisting(source, (scope) =>
    scope.execute({
      type: "session.transcript.initialize",
      input: { sessionKey: `agent:first:${key}`, sessionId },
    }),
  );
}

it("recovers after a full agent database write settles", async () => {
  const env = makeEnv();
  const execution = capture(env);
  await execution.prepare(source);
  const context = captureOpenClawStateWorkerContext({ env });
  const idleLease = createOpenClawStateWorkerLease(context);
  await using _ = releaseOnExit(idleLease, execution);
  await idleLease.ready;
  Atomics.store(faultState, 0, 6);
  const sharedFailure: unknown = await executeOpenClawStateWorker(context, {
    type: "capture.persistPayload",
    input: { data: randomBytes(1_000_000), contentType: "application/octet-stream" },
  }).catch((error: unknown) => error);
  expect(sharedFailure).toMatchObject({ code: "outcome-unknown" });
  Atomics.store(faultState, 0, 5);
  const failure: unknown = await initialize(execution, "full".repeat(100_000), "full").catch(
    (error: unknown) => error,
  );
  Atomics.store(faultState, 0, 0);
  expect(failure).toMatchObject({ code: "outcome-unknown" });
  const recovered = capture(env);
  try {
    await expect(initialize(recovered, "recovered")).resolves.toMatchObject({
      kind: "session-transcript-initialized",
    });
    expect(Atomics.load(faultState, 3)).toBe(2);
  } finally {
    await recovered.release();
  }
});

it.each(["retry", "deadline", "shutdown"] as const)(
  "keeps contention recoverable while preserving the %s boundary",
  async (ending) => {
    const execution = capture(makeEnv());
    const terminal = vi.fn();
    execution.onTerminal(terminal);
    const attempts = Atomics.load(faultState, 2);
    Atomics.store(faultState, 0, ending === "deadline" ? 4 : 3);
    const clock = vi.spyOn(performance, "now");
    vi.spyOn(backoff, "sleepWithAbort").mockImplementation(async () => {
      if (ending === "shutdown") {
        await closeOpenClawAgentDatabasesAsync();
      } else if (ending === "deadline") {
        clock.mockReturnValue(performance.now() + 2_000);
      }
    });
    await using _ = releaseOnExit(execution);
    const preparing = execution.prepare(source);
    if (ending === "retry") {
      await preparing;
    } else {
      await expect(preparing).rejects.toThrow(ending === "shutdown" ? /closed/ : /locked/);
    }
    expect(Atomics.load(faultState, 2)).toBeGreaterThan(attempts);
    Atomics.store(faultState, 0, 0);
    if (ending !== "shutdown") {
      expect(terminal).not.toHaveBeenCalled();
      execution.assertCurrent();
      await execution.prepare(source);
      const operation = vi.fn(async () => "recovered");
      expect(await execution.runExisting(source, operation)).toBe("recovered");
      expect(operation).toHaveBeenCalledOnce();
      const failure = Object.assign(new Error("database is locked"), { errcode: 5 });
      const rejected = vi.fn(async () => {
        throw failure;
      });
      await expect(execution.runExisting(source, rejected)).rejects.toBe(failure);
      expect(rejected).toHaveBeenCalledOnce();
      await closeOpenClawAgentDatabasesAsync();
    }
    expect(() => execution.assertCurrent()).toThrow(/closed/);
  },
);

function executionSource(
  observe?: (authority: SqliteWorkerExecutionAuthority) => void,
): AgentDatabaseRequestExecutionSource {
  return {
    assertCurrent: () => undefined,
    createAdmission: (binding) => () => {
      const admission = createSqliteWorkerOperationAdmission((request, grant) => {
        binding.authorize(request);
        const authority = readSqliteWorkerExecutionAuthority(admission);
        if (authority) {
          observe?.(authority);
        }
        if (!grant()) {
          throw new Error("Close wedge fixture lost admission");
        }
      }, binding.attachment);
      return { nativeLocations: binding.nativeLocations, admission };
    },
  };
}
const source = executionSource();

it("does not fence an actor when its worker stops before command admission", async () => {
  const env = makeEnv();
  const execution = capture(env);
  await execution.prepare(source);
  const identity = execution.fileIdentity;
  if (!identity) {
    throw new Error("Actor recovery fixture requires its prepared database identity");
  }
  const sessionKey = "agent:first:pre-admission-recovery";
  const scope = {
    agentId: "first",
    storePath: execution.path,
    sessionKey,
    sessionId: "actor-recovery",
  };
  const actor = await createSessionActorFactory({
    agentId: "first",
    env,
    path: execution.path,
  }).acquire({ database: identity, sessionKey }, { assertCurrent() {}, assertReadable() {} });
  const authorize = vi.fn();
  const authority = { assertCurrent() {}, authorize };
  await using _ = releaseOnExit(actor, execution);
  await expect(
    actor.appendTranscriptEvent(
      {
        commandId: "initial-message",
        phaseId: "setup",
        append: {
          kind: "message",
          input: {
            scope,
            cwd: "/synthetic",
            messageJson: JSON.stringify({ role: "user", content: "hello" }),
          },
          initialization: { scope, entry: { sessionId: scope.sessionId, updatedAt: 1 } },
        },
      },
      authority,
    ),
  ).resolves.toMatchObject({ kind: "committed" });
  authorize.mockClear();
  Atomics.store(faultState, 0, 2);
  const failed = await actor.patch(
    {
      commandId: fault.marker,
      phaseId: "before-admission",
      reducers: [{ kind: "activity", updatedAt: 2 }],
    },
    authority,
  );
  Atomics.store(faultState, 0, 0);
  expect(authorize).not.toHaveBeenCalled();
  expect(failed).toMatchObject({ kind: "rolled-back" });
  expect(await readEntries(execution, sessionKey)).toMatchObject({
    entries: [{ sessionKey, entry: { updatedAt: 1 } }],
  });
  await expect(
    actor.patch(
      {
        commandId: "after-worker-restart",
        phaseId: "recovery",
        reducers: [{ kind: "activity", updatedAt: 3 }],
      },
      authority,
    ),
  ).resolves.toMatchObject({ kind: "committed" });
  expect(await readEntries(execution, sessionKey)).toMatchObject({
    entries: [{ sessionKey, entry: { updatedAt: 3 } }],
  });
});

function readEntries(
  execution: ReturnType<typeof capture>,
  key: string | string[],
  request = source,
) {
  return execution.runExisting(request, (scope) =>
    scope.execute({
      type: "session.entry.read",
      input: { sessionKeys: typeof key === "string" ? [key] : key },
    }),
  );
}

it("recovers retained borrowers after native loss without replaying the failed operation", async () => {
  const env = makeEnv();
  const first = capture(env);
  const sibling = capture(env);
  try {
    await first.prepare(source);
    const claim = sibling.captureGenerationClaim();
    const failed = vi.fn((scope: AgentDatabaseExecutionScope) =>
      scope.execute({ type: "session.entry.read", input: { sessionKeys: [fault.marker] } }),
    );
    Atomics.store(faultState, 0, 2);
    await expect(first.runExisting(source, failed)).rejects.toBeInstanceOf(Error);
    Atomics.store(faultState, 0, 0);
    expect(() => claim.assertCurrent()).toThrow();

    expect(await readEntries(sibling, "recovered")).toMatchObject({ entries: [] });
    const replacement = sibling.capturePreparedGenerationClaim();
    expect(replacement?.identity).toBe(claim.identity);
    expect(replacement?.incarnation).not.toBe(claim.incarnation);
    expect(() => claim.assertCurrent()).toThrow();
    expect(await readEntries(first, "still-healthy")).toMatchObject({ entries: [] });
    expect(failed).toHaveBeenCalledOnce();
  } finally {
    Atomics.store(faultState, 0, 0);
    await Promise.allSettled([first.release(), sibling.release()]);
  }
});

async function retainSessionReader(
  cleanup: AsyncDisposableStack,
  mode: "reader" | "reply" | "native" = "reader",
) {
  const env = makeEnv();
  const session = { agentId: "first", env, sessionKey: "agent:first:retained-admission" };
  replaceSessionEntrySync(session, {
    sessionId: "retained",
    lifecycleRevision: "original",
    ...(mode === "native" ? { agentHarnessId: "codex", modelSelectionLocked: true } : {}),
    updatedAt: 1,
  });
  const execution = capture(env);
  cleanup.use(releaseOnExit(execution));
  await execution.prepare(source);
  expect(await readEntries(execution, "healthy")).toMatchObject({ entries: [] });
  const claim = execution.captureGenerationClaim();
  expect(() => claim.assertCurrent()).not.toThrow();
  const { databaseClaim: admission } = await loadSessionEntryForAdmission(session);
  const target = {
    agentId: session.agentId,
    sessionKey: session.sessionKey,
    sessionId: "retained",
  };
  const operation = mode === "reader" ? undefined : createTestReplyOperation(target);
  if (operation) {
    bindReplyAdmissionRelease({
      operation,
      databaseClaim: admission,
      admission: undefined,
      sessionKey: operation.key,
      sessionId: operation.sessionId,
    });
    cleanup.defer(async () => {
      operation.complete();
      await waitForReplyRunSuccessorAdmission(operation.key, null);
    });
  } else {
    cleanup.use(releaseOnExit(admission));
  }
  const reader = "reader" in admission && admission.reader;
  if (!reader) {
    throw new Error("Expected a retained admission reader");
  }
  const reply = operation && {
    ...target,
    sessionTarget: { ...target, storePath: reader.database.path },
    replyOperation: operation,
  };
  return { session, execution, claim, admission, reader, reply };
}

it("rejects the initial session entry if its worker retires during candidate cleanup", async () => {
  await using cleanup = new AsyncDisposableStack();
  const { session, execution, claim, reader, admission } = await retainSessionReader(cleanup);
  const worker = fault.ownerByGeneration.get(claim.authority.native);
  assert.isDefined(worker);
  const pool = sessionStoreLane.pool;
  const close = pool.closeResources.bind(pool);
  vi.spyOn(pool, "closeResources").mockImplementationOnce(async (...args) => {
    await worker.terminate();
    await readEntries(execution, session.sessionKey);
    return close(...args);
  });
  await expect(loadSessionEntryForAdmission(session)).rejects.toMatchObject({
    code: "unavailable",
  });
  const successor = execution.captureGenerationClaim();
  expect(successor.identity).toBe(claim.identity);
  expect(successor.incarnation).not.toBe(claim.incarnation);
  expect(admission.isCurrent()).toBe(false);
  const fresh = await reader.readEntry(() => {}, "full");
  expect(fresh.entry).toMatchObject({ sessionId: "retained", lifecycleRevision: "original" });
  expect(admission.isCurrent()).toBe(false);
  expect(admission.incarnation).toBe(claim.incarnation);
});

it("keeps retained reads valid while a host open is pending", async ({ signal }) => {
  await using cleanup = new AsyncDisposableStack();
  const { session, execution, claim, reader } = await retainSessionReader(cleanup);
  const warm = getOpenClawAgentDatabaseIfOpen(session);
  assert.isDefined(warm);
  const release = createDeferred();
  const pinned = createDeferred();
  const opening = withOpenClawAgentDatabaseAdmission(
    session,
    async (run) => {
      await release.promise;
      return run(() => {});
    },
    (database) => database,
  );
  const entry = reader.readEntry(() => {}, "full");
  const ordered = reader.withRead(
    { sessionKeys: [session.sessionKey] },
    vi.fn(() => pinned.resolve()).mockImplementationOnce(() => {}),
    (read) => {
      expect(agentDatabaseLifecycle.pending.has(warm.path)).toBe(false);
      return read;
    },
  );
  const done = Promise.all([opening, entry, ordered]);
  try {
    await withinTest(
      awaitGateBeforeSettlement(pinned.promise, done, "Retained read missed its pin"),
      signal,
    );
    expect(agentDatabaseLifecycle.pending.get(warm.path)?.agentId).toBe(session.agentId);
    claim.assertCurrent();
    expect(execution.capturePreparedGenerationClaim()).toBeUndefined();
  } finally {
    release.resolve();
    await Promise.allSettled([opening, entry, ordered]);
  }
  const [opened, exact, cohort] = await done;
  expect(opened).toBe(warm);
  const original = { sessionId: "retained", lifecycleRevision: "original" };
  expect(exact.entry).toMatchObject(original);
  expect(cohort.entries).toMatchObject([{ entry: original }]);
  expect(cohort.databaseIdentity?.incarnation).toBe(claim.incarnation);
});

it("waits for a queued writer to replace an already lost worker", async ({ signal }) => {
  await using cleanup = new AsyncDisposableStack();
  const { session, execution, claim, reader, reply } = await retainSessionReader(cleanup, "reply");
  assert.isDefined(reply);
  const worker = fault.ownerByGeneration.get(claim.authority.native);
  assert.isDefined(worker);
  vi.stubEnv("OPENCLAW_STATE_DIR", session.env.OPENCLAW_STATE_DIR);
  cleanup.defer(() => {
    vi.unstubAllEnvs();
  });
  const target = { agentId: session.agentId, sessionKey: session.sessionKey };
  const policy = () => resolveEmbeddedSandboxInfoExecPolicy(target, { reader, env: session.env });
  const expectedPolicy = await policy();
  await worker.terminate();
  const read = () =>
    reader.withRead(
      { sessionKeys: [session.sessionKey] },
      () => {},
      (result) => result.databaseIdentity?.incarnation,
    );
  await expect(read()).rejects.toMatchObject({ code: "unavailable" });
  expect(execution.capturePreparedGenerationClaim()).toBeUndefined();

  const entered = createDeferred();
  const release = createDeferred();
  const writer = runOpenClawAgentWorkerWrite(session, async () => {
    entered.resolve();
    await release.promise;
    return readEntries(execution, "recovered");
  });
  try {
    await withinTest(
      awaitGateBeforeSettlement(entered.promise, writer, "Recovery writer did not enter"),
      signal,
    );
    const waiting = read();
    const admission = assertAgentHarnessRunAdmission({
      ...reply,
      runId: "ordered-admission",
      prompt: "resume",
      workspaceDir: path.dirname(reader.database.path),
      timeoutMs: 30_000,
    });
    const initialization = loadReplySessionInitializationSnapshot(reply.sessionTarget, { reader });
    const expectedSkills = { prompt: "prepared", skills: [] };
    vi.spyOn(skillSnapshots, "resolveReusableWorkspaceSkillSnapshot").mockResolvedValueOnce({
      snapshot: expectedSkills,
      shouldRefresh: false,
    });
    const skills = ensureSkillSnapshot({
      ...target,
      reader,
      cfg: {},
      isFirstTurnInSession: false,
      workspaceDir: session.env.OPENCLAW_STATE_DIR,
    });
    const execPolicy = policy();
    const scope = { ...session, sessionId: "retained" };
    const anchors = withOwnedSessionTranscriptWrites(
      {
        sessionTarget: scope,
        sessionReader: reader,
        withTranscriptWrite: async (write) => write(),
      },
      () => readSessionTranscriptAnchorsAsync(scope, { entryIds: [] }),
    );
    release.resolve();
    const [result, incarnation, admitted, snapshot, prepared, recoveredPolicy, recoveredAnchors] =
      await Promise.all([writer, waiting, admission, initialization, skills, execPolicy, anchors]);
    expect(recoveredAnchors.anchors).toEqual([]);
    expect(prepared.skillsSnapshot).toEqual(expectedSkills);
    expect(recoveredPolicy).toEqual(expectedPolicy);
    const original = { sessionId: "retained", lifecycleRevision: "original" };
    expect(admitted?.entry).toMatchObject(original);
    expect(snapshot.currentEntry).toMatchObject(original);
    expect(result).toMatchObject({ entries: [] });
    const replacement = execution.capturePreparedGenerationClaim();
    expect(replacement?.identity).toBe(claim.identity);
    expect(incarnation).not.toBe(claim.incarnation);
    expect(incarnation).toBe(replacement?.incarnation);
    const operation = reply.replyOperation;
    const unavailable = { code: "unavailable" };
    expect(() => getReplyOperationSessionTarget(operation)).toThrow(
      expect.objectContaining(unavailable),
    );
    await expect(acquireReplyOperationSessionActor(operation)).rejects.toMatchObject(unavailable);
    await expect(
      acknowledgeReplySessionTransition(operation, {
        previous: original,
        current: { ...original, lifecycleRevision: "next" },
      }),
    ).rejects.toMatchObject(unavailable);
  } finally {
    release.resolve();
    await writer;
  }
});

it("discards prepared tools if the selected sandbox worker retires before publication", async () => {
  await using cleanup = new AsyncDisposableStack();
  const { session, execution, claim, reader } = await retainSessionReader(cleanup);
  const worker = fault.ownerByGeneration.get(claim.authority.native);
  assert.isDefined(worker);
  const prepare = (retire: boolean) =>
    withPreparedToolConstruction(undefined, { reader, env: session.env }, async (shared) => {
      const policy = await withPreparedExecDefaults(session, shared, async (defaults) => defaults);
      if (retire) {
        await worker.terminate();
        await readEntries(execution, session.sessionKey);
      }
      return policy;
    });
  const original = await prepare(false);
  await expect(prepare(true)).rejects.toMatchObject({ code: "unavailable" });
  expect(execution.captureGenerationClaim().incarnation).not.toBe(claim.incarnation);
  expect(await prepare(false)).toEqual(original);
});

async function replaceRetainedWorker(execution: ReturnType<typeof capture>, sessionKey: string) {
  const current = execution.captureGenerationClaim();
  const worker = fault.ownerByGeneration.get(current.authority.native);
  assert.isDefined(worker);
  await worker.terminate();
  await readEntries(execution, sessionKey);
  expect(execution.captureGenerationClaim().incarnation).not.toBe(current.incarnation);
}

it("guards skill persistence until commit and publishes the acknowledged write after retirement", async () => {
  await using cleanup = new AsyncDisposableStack();
  const { session, execution, reader } = await retainSessionReader(cleanup);
  vi.stubEnv("OPENCLAW_STATE_DIR", session.env.OPENCLAW_STATE_DIR);
  cleanup.defer(() => {
    vi.unstubAllEnvs();
  });
  const read = async () => (await reader.readEntry(() => {}, "full")).entry;
  const sessionEntry = await read();
  const sessionEntryHandle = createReplySessionEntryHandle({
    sessionKey: session.sessionKey,
    sessionEntry,
  });
  await replaceRetainedWorker(execution, session.sessionKey);
  const snapshot = { prompt: "new skills", skills: [] };
  vi.spyOn(skillSnapshots, "resolveReusableWorkspaceSkillSnapshot").mockResolvedValue({
    snapshot,
    shouldRefresh: true,
  });
  const prepare = () =>
    ensureSkillSnapshot({
      agentId: session.agentId,
      sessionKey: session.sessionKey,
      reader,
      sessionEntry,
      sessionEntryHandle,
      storePath: reader.database.path,
      workspaceDir: session.env.OPENCLAW_STATE_DIR,
      cfg: {},
      isFirstTurnInSession: true,
      assertCurrent: composeSessionSourceAssertion([]),
    });
  const apply = entryOperations.applySessionEntryOperation;
  const writes = vi
    .spyOn(entryOperations, "applySessionEntryOperation")
    .mockImplementationOnce(async (...args) => {
      await replaceRetainedWorker(execution, session.sessionKey);
      return apply(...args);
    });
  await expect(prepare()).rejects.toMatchObject({ code: "unavailable" });
  expect(sessionEntryHandle.getCurrent()).toEqual(sessionEntry);
  expect(await read()).toEqual(sessionEntry);
  writes.mockImplementationOnce(async (...args) => {
    const committed = await apply(...args);
    expect(committed).toMatchObject({ skillsSnapshot: snapshot, systemSent: true });
    await replaceRetainedWorker(execution, session.sessionKey);
    return committed;
  });
  await expect(prepare()).resolves.toMatchObject({ skillsSnapshot: snapshot, systemSent: true });
  expect(writes).toHaveBeenCalledTimes(2);
  expect(sessionEntryHandle.getCurrent()).toMatchObject({
    skillsSnapshot: snapshot,
    systemSent: true,
  });
  expect(await read()).toMatchObject({ skillsSnapshot: snapshot, systemSent: true });
});

function holdTranscriptRevision(storePath: string, sessionId: string) {
  const read = databaseAdmission.readSqliteDatabaseScopedWriteTokenForPath;
  const tokens = new Map<string, string>();
  const stable: typeof read = (...args) => {
    const token = read(...args);
    const [location, scopes] = args;
    if (
      !token ||
      location !== storePath ||
      !Array.isArray(scopes) ||
      !scopes.some((scope) => isRecord(scope) && scope.sessionId === sessionId)
    ) {
      return token;
    }
    const key = JSON.stringify(scopes);
    const first = tokens.get(key) ?? token;
    tokens.set(key, first);
    return first;
  };
  vi.spyOn(databaseAdmission, "readSqliteDatabaseScopedWriteTokenForPath").mockImplementation(
    stable,
  );
  return stable;
}

it("shares bounded hydration without sharing a released reader's failure", ({ signal }) =>
  checkOverlappingHydration("release", signal));

it("starts a new bounded read when the previous worker retires during hydration", ({ signal }) =>
  checkOverlappingHydration("retirement", signal));

async function checkOverlappingHydration(change: "release" | "retirement", signal: AbortSignal) {
  await using cleanup = new AsyncDisposableStack();
  const { session, reader, admission, execution } = await retainSessionReader(cleanup);
  const { databaseClaim: other } = await loadSessionEntryForAdmission(session);
  cleanup.use(releaseOnExit(other));
  const peer = "reader" in other && other.reader;
  assert(peer);
  const scope = { ...session, storePath: reader.database.path, sessionId: "retained" };
  const hydrate = (sessionReader: typeof reader) =>
    withOwnedSessionTranscriptWrites(
      {
        sessionTarget: scope,
        sessionReader,
        withTranscriptWrite: async (write) => write(),
      },
      () => prepareSessionTranscriptHydration(scope, { maxBytes: 4096, maxEvents: 10 }).read(),
    );
  const entered = createDeferred();
  const resume = createDeferred();
  const joined = createDeferred();
  const revision =
    change === "retirement"
      ? holdTranscriptRevision(scope.storePath, scope.sessionId)
      : databaseAdmission.readSqliteDatabaseScopedWriteTokenForPath;
  const create = historyReaders.createSessionHistoryWorkerReaders;
  let loads = 0;
  vi.spyOn(historyReaders, "createSessionHistoryWorkerReaders").mockImplementation((run) => {
    const owner = create(run);
    const original = owner.readTranscript.bind(owner);
    vi.spyOn(owner, "readTranscript").mockImplementation(async (...args) => {
      loads++;
      const result = await original(...args);
      entered.resolve();
      await resume.promise;
      return result;
    });
    return owner;
  });
  const first = hydrate(reader);
  try {
    await withinTest(
      awaitGateBeforeSettlement(entered.promise, first, "first read did not start"),
      signal,
    );
    if (change === "retirement") {
      await replaceRetainedWorker(execution, session.sessionKey);
    }
    vi.spyOn(databaseAdmission, "readSqliteDatabaseScopedWriteTokenForPath").mockImplementationOnce(
      (...args) => {
        const token = revision(...args);
        joined.resolve();
        return token;
      },
    );
    const second = hydrate(peer);
    try {
      await withinTest(
        awaitGateBeforeSettlement(joined.promise, second, "peer did not join"),
        signal,
      );
      if (change === "release") {
        await admission.release();
      }
      resume.resolve();
      const [expired, fresh] = await Promise.allSettled([first, second]);
      expect(expired).toMatchObject({
        status: "rejected",
        reason:
          change === "release"
            ? expect.objectContaining({ message: expect.stringMatching(/released/u) })
            : { code: "unavailable" },
      });
      expect(fresh).toMatchObject({
        status: "fulfilled",
        value: { kind: "bounded", snapshot: { events: [] } },
      });
      expect(loads).toBe(change === "release" ? 1 : 2);
    } finally {
      resume.resolve();
      await Promise.allSettled([second]);
    }
  } finally {
    resume.resolve();
    await Promise.allSettled([first]);
  }
}

it("rejects a prepared model branch after retirement and reads the same history afresh", async () => {
  await using cleanup = new AsyncDisposableStack();
  const { session, reader, execution } = await retainSessionReader(cleanup);
  const scope = { ...session, storePath: reader.database.path, sessionId: "retained" };
  const writer = await SessionManager.openAsync(scope);
  cleanup.defer(() => writer[sessionManagerReleaseTranscript]());
  await writer.appendMessageAsync(makeUserMessage("original question", 1));
  holdTranscriptRevision(scope.storePath, scope.sessionId);
  await withOwnedSessionTranscriptWrites(
    {
      sessionTarget: scope,
      sessionReader: reader,
      withTranscriptWrite: async (write) => write(),
    },
    async () => {
      const manager = await SessionManager[sessionManagerOpenTranscriptCohort](
        scope,
        { maxBytes: 8192, maxEvents: 20 },
        { sessionKey: scope.sessionKey, entryIds: [] },
        () => {},
      );
      cleanup.defer(() => manager[sessionManagerReleaseTranscript]());
      await replaceRetainedWorker(execution, session.sessionKey);
      await expect(manager[sessionManagerReadInitialContext]()).rejects.toMatchObject({
        code: "unavailable",
      });
      await expect(manager[sessionManagerReadInitialContext]()).resolves.toMatchObject({
        messages: [{ role: "user", content: "original question" }],
      });
    },
  );
});

it("rejects retired transcript metadata before restore and hydrates on a fresh read", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    await using cleanup = new AsyncDisposableStack();
    const fixture = await createSessionColdStorageFixture(state.statePath("retained.sqlite"));
    const { scope } = fixture;
    await expect(
      runSessionColdStorageMaintenance({ config: maintenanceConfig(scope.storePath) }),
    ).resolves.toMatchObject({ archivedTranscripts: 1 });
    const archive = () => readSessionColdTranscript(fixture.database(), scope.sessionId);
    const original = archive();
    assert.isDefined(original);
    const { databaseClaim } = await loadSessionEntryForAdmission(scope);
    cleanup.use(releaseOnExit(databaseClaim));
    const reader = "reader" in databaseClaim && databaseClaim.reader;
    assert(reader);
    const execution = captureOpenClawAgentDatabaseExecution(fixture.options);
    cleanup.use(releaseOnExit(execution));
    const create = historyReaders.createSessionHistoryWorkerReaders;
    const readers = vi.spyOn(historyReaders, "createSessionHistoryWorkerReaders");
    const retireDuringMetadata = () =>
      readers.mockImplementationOnce((run) => {
        const owner = create(run);
        const read = owner.readColdMetadata.bind(owner);
        vi.spyOn(owner, "readColdMetadata").mockImplementationOnce(async (...args) => {
          const metadata = await read(...args);
          expect(metadata.archive).toBeDefined();
          await replaceRetainedWorker(execution, scope.sessionKey);
          return metadata;
        });
        return owner;
      });
    await withOwnedSessionTranscriptWrites(
      {
        sessionTarget: scope,
        sessionReader: reader,
        withTranscriptWrite: async (write) => write(),
      },
      async () => {
        const pendingInputs = await prepareForeignLiveSessionPendingInputEntries(scope);
        const { read, readCohort } = prepareSessionTranscriptHydration(scope, {
          maxBytes: 1024 * 1024,
          maxEvents: 100,
        });
        assert.isDefined(readCohort);
        const consume = vi.fn();
        const hydrate = () =>
          readCohort({ sessionKey: scope.sessionKey, entryIds: ["history-user"] }, consume);
        retireDuringMetadata();
        await expect(hydrate()).rejects.toMatchObject({ code: "unavailable" });
        expect(consume).not.toHaveBeenCalled();
        expect(archive()).toEqual(original);
        await expect(pendingInputs()).rejects.toMatchObject({ code: "unavailable" });
        const freshInputs = await prepareForeignLiveSessionPendingInputEntries(scope);
        expect(await freshInputs()).toEqual(new Map());
        retireDuringMetadata();
        await expect(read()).rejects.toMatchObject({ code: "unavailable" });
        expect(archive()).toEqual(original);
        await expect(read()).resolves.toMatchObject({
          kind: "bounded",
          snapshot: {
            events: expect.arrayContaining([expect.objectContaining({ id: "history-user" })]),
          },
        });
        await hydrate();
        expect(consume).toHaveBeenCalledWith(
          expect.objectContaining({
            kind: "bounded",
            transcript: expect.objectContaining({
              anchors: [expect.objectContaining({ entryId: "history-user" })],
            }),
          }),
        );
        expect(archive()).toBeUndefined();

        setRuntimeConfigSnapshot({});
        cleanup.defer(clearRuntimeConfigSnapshot);
        readers.mockImplementationOnce((run) => {
          const owner = create(run);
          const runPage = owner.run.bind(owner);
          vi.spyOn(owner, "run").mockImplementationOnce(async (...args) => {
            const page = await runPage(...args);
            expect(page.kind).toBe("message-page");
            await replaceRetainedWorker(execution, scope.sessionKey);
            return page;
          });
          return owner;
        });
        const page = () =>
          readSessionHistoryPageInWorker({
            kind: "message-page",
            params: {
              target: { ...scope, sessionEntry: { sessionId: scope.sessionId } },
              options: { offset: 0, maxMessages: 20, maxBytes: 1024 * 1024, readOnly: true },
            },
          });
        await expect(page()).rejects.toMatchObject({ code: "unavailable" });
        const fresh = await page();
        expect(fresh.totalMessages).toBe(2);
        expect(fresh.messages).toHaveLength(2);
      },
    );
  });
});

it("rejects a native ownership lookup that outlives its worker and accepts a fresh read", async () => {
  await using cleanup = new AsyncDisposableStack();
  let retire: (() => Promise<void>) | undefined;
  const fixture = await createModelOwnershipFixture({}, undefined, async () => {
    await retire?.();
    return { model: "native", auth: "native" };
  });
  vi.spyOn(harnessRuntime, "ensureSelectedAgentHarnessPlugin").mockResolvedValue(undefined);
  const {
    session,
    execution,
    claim: original,
    reply,
  } = await retainSessionReader(cleanup, "native");
  assert.isDefined(reply);
  const worker = fault.ownerByGeneration.get(original.authority.native);
  assert.isDefined(worker);
  Object.assign(fixture.runParams, reply);
  const setup = await fixture.resolve();
  assert.isDefined(setup.nativeSessionRuntime);
  retire = async () => {
    retire = undefined;
    await worker.terminate();
    await readEntries(execution, session.sessionKey);
    const successor = execution.captureGenerationClaim();
    expect(successor.identity).toBe(original.identity);
    expect(successor.incarnation).not.toBe(original.incarnation);
  };
  await expect(setup.nativeSessionRuntime.assertCurrent()).rejects.toSatisfy(
    (error: unknown) =>
      error instanceof Error &&
      error.name === "AgentHarnessPreflightError" &&
      isSqliteWorkerError(error.cause, "unavailable"),
  );
  expect(retire).toBeUndefined();
  await setup.nativeSessionRuntime.assertCurrent();
});

it("reopens a native generation lost between operations before dispatch", async () => {
  await using cleanup = new AsyncDisposableStack();
  const { session, execution, claim, admission, reader } = await retainSessionReader(cleanup);
  const agentWorker = fault.ownerByGeneration.get(claim.authority.native);
  assert.isDefined(agentWorker);
  await agentWorker.terminate();
  const claimFailure = () => {
    try {
      claim.assertCurrent();
    } catch (error) {
      return error;
    }
    return undefined;
  };
  expect(isSqliteWorkerError(claimFailure(), "unavailable")).toBe(true);

  await expect(reader.readEntry(() => {}, "full")).rejects.toMatchObject({ code: "unavailable" });
  expect(execution.capturePreparedGenerationClaim()).toBeUndefined();

  let dispatched = 0;
  expect(
    await execution.runExisting(source, (scope) => {
      dispatched += 1;
      return scope.execute({ type: "session.entry.read", input: { sessionKeys: ["recovered"] } });
    }),
  ).toMatchObject({ entries: [] });
  expect(dispatched).toBe(1);
  const replacement = execution.capturePreparedGenerationClaim();
  expect(replacement?.identity).toBe(claim.identity);
  expect(replacement?.incarnation).not.toBe(claim.incarnation);
  expect(isSqliteWorkerError(claimFailure(), "unavailable")).toBe(true);
  assert.isDefined(replacement);
  const replacementWorker = fault.ownerByGeneration.get(replacement.authority.native);
  assert.isDefined(replacementWorker);
  for (let read = 0; read < 2; read++) {
    let afterRead: (() => void) | undefined;
    await expect(
      reader.withRead(
        { sessionKeys: [session.sessionKey] },
        () => {},
        (result, assertCurrent) => {
          afterRead = assertCurrent;
          return result.entries;
        },
      ),
    ).resolves.toMatchObject([{ entry: { sessionId: "retained", lifecycleRevision: "original" } }]);
    expect(afterRead).toThrow(/consumption has ended/iu);
    await expect(reader.readEntry(() => {}, "full")).resolves.toMatchObject({
      entry: { sessionId: "retained", lifecycleRevision: "original" },
    });
    expect(admission.isCurrent()).toBe(false);
  }

  const readFacts = entryReadFacts.readSessionEntriesWithRetainedFacts;
  let queuedIncarnation: string | undefined;
  const interruptedRead = vi
    .spyOn(entryReadFacts, "readSessionEntriesWithRetainedFacts")
    .mockImplementationOnce(async (...args) => {
      const result = await readFacts(...args);
      const queued = createDeferred();
      const recovery = runOpenClawAgentWorkerWrite(session, async () => {
        await queued.promise;
        await replacementWorker.terminate();
        return readEntries(execution, "recovered-again");
      });
      const following = reader.withRead(
        { sessionKeys: [session.sessionKey] },
        () => {},
        (read) => read.databaseIdentity?.incarnation,
      );
      queued.resolve();
      const [recovered, incarnation] = await Promise.all([recovery, following]);
      expect(recovered).toMatchObject({ entries: [] });
      queuedIncarnation = incarnation;
      return result;
    });
  try {
    await expect(reader.readEntry(() => {}, "full")).rejects.toMatchObject({ code: "unavailable" });
    expect(interruptedRead).toHaveBeenCalledOnce();
    expect(queuedIncarnation).toBeDefined();
    expect(queuedIncarnation).not.toBe(replacement.incarnation);
    expect(queuedIncarnation).toBe(execution.capturePreparedGenerationClaim()?.incarnation);
  } finally {
    interruptedRead.mockRestore();
  }
  await expect(reader.readEntry(() => {}, "full")).resolves.toMatchObject({
    entry: { sessionId: "retained", lifecycleRevision: "original" },
  });
  expect(admission.isCurrent()).toBe(false);
  expect(admission.incarnation).toBe(claim.incarnation);

  replaceSessionEntrySync(session, {
    sessionId: "retained",
    lifecycleRevision: "reset",
    updatedAt: 2,
  });
  const consume = vi.fn();
  await expect(
    reader.withRead({ sessionKeys: [session.sessionKey] }, () => {}, consume),
  ).rejects.toThrow(/changed/iu);
  expect(consume).not.toHaveBeenCalled();
  await expect(reader.readEntry(() => {}, "full")).rejects.toThrow(/changed/iu);
  expect(await readEntries(execution, "still-healthy")).toMatchObject({ entries: [] });
});

it("keeps a fifth worker warm when the oldest idle agent cannot release its lease", async () => {
  const env = makeEnv();
  const first = capture(env);
  const peer = capture(env, "second");
  const fifth = capture(env, "fifth");
  const initial = [first, peer, capture(env, "third"), capture(env, "fourth")];
  await using cleanup = new AsyncDisposableStack();
  cleanup.use(releaseOnExit(...initial, fifth));
  // The first two opens use separate workers. With shared SQLite workers,
  // the third open shares the failed worker and must recover independently.
  for (const execution of [first, fifth, ...initial.slice(1)]) {
    await execution.prepare(source);
  }
  const incarnation = fifth.captureGenerationClaim().incarnation;
  const peerClaim = peer.captureGenerationClaim();
  for (const execution of initial) {
    await execution.release();
  }

  const { db } = openOpenClawStateDatabase({ env });
  const lease = db.prepare("SELECT lease_id FROM agent_database_leases WHERE agent_id = 'first'");
  const retained = lease.all();
  expect(retained).toHaveLength(1);
  Atomics.store(faultState, 0, 7);
  try {
    await fifth.release();
    const healthy = capture(env, "fifth");
    const retry = capture(env);
    const sibling = capture(env, "second");
    await using _ = releaseOnExit(healthy, retry, sibling);
    expect(healthy.capturePreparedGenerationClaim()?.incarnation).toBe(incarnation);
    await expect(readEntries(healthy, "probe")).resolves.toMatchObject({ entries: [] });
    const peerSurvived = readAgentDatabaseExecutionAuthority(peerClaim.authority);
    await expect(readEntries(sibling, "peer")).resolves.toMatchObject({ entries: [] });
    const current = sibling.captureGenerationClaim();
    expect(current.identity).toBe(peerClaim.identity);
    expect(current.incarnation === peerClaim.incarnation).toBe(peerSurvived);
    await expect(retry.prepare(source)).rejects.toThrow("controlled lease release failure");
    expect(lease.all()).toEqual(retained);
  } finally {
    Atomics.store(faultState, 0, 0);
  }

  const recovered = capture(env);
  cleanup.use(releaseOnExit(recovered));
  await recovered.prepare(source);
  await expect(readEntries(recovered, "recovered")).resolves.toMatchObject({ entries: [] });
  const replacement = lease.all();
  expect(replacement).toHaveLength(1);
  expect(replacement).not.toEqual(retained);
});

it("surfaces the native cleanup cause while the close still fails, then recovers once it clears", async () => {
  const env = makeEnv();
  const first = capture(env);
  let authority: SqliteWorkerExecutionAuthority | undefined;
  const observed = executionSource((captured) => (authority = captured));
  await first.prepare(observed);
  await readEntries(first, "healthy", observed);
  expect(authority).toBeDefined();
  const original = authority!;
  expect(readAgentDatabaseExecutionAuthority(original)).toBe(true);

  Atomics.store(faultState, 0, 1);
  const failure: unknown = await readEntries(first, fault.marker).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(hasSqliteWorkerOutcomeUnknown(failure)).toBe(true);
  expect(failure).not.toBeInstanceOf(AggregateError);
  expect(failure).toMatchObject({ cause: expect.any(AggregateError) });
  expect(readAgentDatabaseExecutionAuthority(original)).toBe(false);
  await first.release().catch(() => undefined);

  const second = capture(env, "second");
  await second.prepare(source);
  expect(await second.runExisting(source, async () => "second usable")).toBe("second usable");
  await second.release();

  const liveWorkers = fault.workers.size;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const retries = [capture(env), capture(env)];
    for (const retry of retries) {
      expect(retry.capturePreparedGenerationClaim()).toBeUndefined();
    }
    const releases = Atomics.load(faultState, 1);
    const results = await Promise.allSettled(retries.map((retry) => retry.prepare(source)));
    for (const result of results) {
      expect(result.status).toBe("rejected");
      if (result.status === "rejected") {
        expect(formatErrorMessageWithCode(result.reason)).toContain("disk I/O error");
        expect(formatErrorMessageWithCode(result.reason)).not.toContain("admission is closed");
      }
    }
    expect(Atomics.load(faultState, 1) - releases).toBe(1);
    await Promise.all(retries.map((retry) => retry.release()));
    expect(fault.workers.size).toBe(liveWorkers);
    expect(readAgentDatabaseExecutionAuthority(original)).toBe(false);
  }

  Atomics.store(faultState, 0, 0);
  const recovered = capture(env);
  expect(await readEntries(recovered, "recovered", observed)).toMatchObject({ entries: [] });
  expect(recovered.capturePreparedGenerationClaim()).toBeDefined();
  expect(authority!.logical.buffer).toBe(original.logical.buffer);
  expect(authority!.native.buffer).not.toBe(original.native.buffer);
  expect(readAgentDatabaseExecutionAuthority(authority!)).toBe(true);
  expect(readAgentDatabaseExecutionAuthority(original)).toBe(false);
  await recovered.release();
});

it("keeps unavailable cleanup failures outside retry handling while preserving their primary outcome", async () => {
  const execution = capture(makeEnv());
  await execution.prepare(source);
  const primary = new SqliteWorkerError("synthetic unavailable operation", "unavailable");
  const operation = vi.fn(async (scope: AgentDatabaseExecutionScope) => {
    await scope
      .execute({ type: "session.entry.read", input: { sessionKeys: [fault.marker] } })
      .catch(() => {
        throw primary;
      });
  });
  Atomics.store(faultState, 0, 1);
  await using _ = releaseOnExit(execution);
  const failure: unknown = await execution
    .runExisting(source, operation)
    .catch((error: unknown) => error);
  expect(operation).toHaveBeenCalledOnce();
  expect(failure).toMatchObject({
    cause: expect.objectContaining({ cause: primary, errors: [primary, expect.any(Error)] }),
  });
  expect(classifyGatewayStorageFailure(failure)).toBe("unavailable");
  expect(hasSqliteWorkerOutcomeUnknown(failure)).toBe(false);
  expect(isSqliteWorkerError(failure, "unavailable")).toBe(false);
});

it("keeps another agent's admitted database usable after a deleted agent refuses preparation", async () => {
  const env = makeEnv();
  const retained = capture(env, "main");
  const initial = capture(env, "removed");
  const peers = Array.from({ length: resolveSqliteBrokerWorkerCount() - 1 }, (_, index) =>
    capture(env, `peer-${index}`),
  );
  const admitted = [retained, ...peers];
  for (const peer of admitted) {
    await peer.prepare(source);
  }
  await initial.prepare(source);
  await initial.release();
  await closeOpenClawAgentDatabaseByPathAsync(initial.path, "removed");
  beginAgentDeletionJournal(
    {
      agentId: "removed",
      operationId: "deletion-refusal-fixture",
      deleteFiles: true,
      agentDir: path.dirname(initial.path),
      workspaceDir: path.join(env.OPENCLAW_STATE_DIR, "removed-workspace"),
      sessionsDir: path.join(env.OPENCLAW_STATE_DIR, "removed-sessions"),
    },
    { env },
  );
  const refused = capture(env, "removed");
  let survivors: Promise<PromiseSettledResult<unknown>[]> | undefined;
  const observed = probe.admission(workerAdmission, (request, grant, admit) => {
    if (
      !survivors &&
      request.stage === "open" &&
      isRecord(request.facts) &&
      request.facts.databasePath === refused.path
    ) {
      survivors = Promise.allSettled(admitted.map((survivor) => readEntries(survivor, [])));
    }
    admit(request, grant);
  });
  try {
    await expect(refused.prepare(source)).rejects.toThrow("agent removed is deleted");
    expect(survivors).toBeDefined();
    const results = await survivors;
    for (const survivor of admitted) {
      survivor.assertCurrent();
    }
    expect(results).toEqual(
      admitted.map(() => ({
        status: "fulfilled",
        value: expect.objectContaining({ kind: "session-exact-entries", entries: [] }),
      })),
    );
    const repeated = capture(env, "removed");
    try {
      await expect(repeated.prepare(source)).rejects.toThrow("agent removed is deleted");
    } finally {
      await repeated.release();
    }
  } finally {
    observed.mockRestore();
    await Promise.allSettled([
      retained.release(),
      refused.release(),
      ...peers.map((peer) => peer.release()),
    ]);
  }
});
