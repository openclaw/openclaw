import fs from "node:fs";
import path from "node:path";
import { StatementSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { observeSqliteReadSql } from "../../../../test/helpers/sqlite-statement-execution-counter.js";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import * as custodyStore from "../../../auto-reply/continuation/custody/custody-store.js";
import {
  createContinuationRecord,
  newContinuationRecordId,
} from "../../../auto-reply/continuation/custody/custody-store.js";
import { prepareSessionMaintenancePreservation } from "../../../config/sessions/store-maintenance-preserve.js";
import * as deliveryRows from "../../../infra/session-delivery-queue-storage.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../../state/openclaw-agent-db.paths.js";
import * as stateReads from "../../../state/openclaw-state-db-readonly.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../../state/openclaw-state-db.paths.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import * as stateWorker from "../../../state/openclaw-state-worker-store.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import {
  persistRegistryFixture,
  saveSubagentRegistryToSqlite,
} from "./subagent-registry-state.fixture.test-support.js";
import {
  clearSubagentRunsReadCacheForTest,
  publishSubagentRunsAfterAtomicStore,
} from "./subagent-registry-state.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import "./subagent-registry-maintenance.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let storePath: string;

function createRun(overrides: Partial<SubagentRunRecord> = {}): SubagentRunRecord {
  return {
    runId: "run",
    childSessionKey: "agent:main:subagent:child",
    requesterSessionKey: "agent:main:main",
    requesterDisplayKey: "main",
    createdAt: 1,
    task: "retained-task-marker:" + "x".repeat(32_768),
    cleanup: "keep",
    expectsCompletionMessage: true,
    execution: { status: "terminal", endedAt: 2 },
    completion: {
      required: true,
      terminalReply: { disposition: "visible", text: "retained-reply-marker" },
    },
    delivery: { status: "pending" },
    ...overrides,
  };
}

async function protectedKeys(store = storePath, env?: NodeJS.ProcessEnv) {
  const prepared = await prepareSessionMaintenancePreservation(store, { env });
  try {
    return prepared.capture().providerKeys;
  } finally {
    prepared.dispose();
  }
}

/** A pending continuation row addressed to `sessionKey`, in the state root `env` names. */
async function enqueueContinuationRow(sessionKey: string, env?: NodeJS.ProcessEnv) {
  await deliveryRows.enqueuePostCompactionDelegateDelivery(
    { sessionKey, delegate: { task: "carry state", createdAt: Date.now() }, sequence: 0 },
    captureOpenClawStateWorkerContext({ env }),
  );
}

beforeEach(() => {
  const stateDir = tempDirs.make("subagent-maintenance-");
  storePath = path.join(stateDir, "sessions.json");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  vi.stubEnv("OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE", "1");
  clearSubagentRunsReadCacheForTest();
  subagentRuns.clear();
});

afterEach(async () => {
  subagentRuns.clear();
  clearSubagentRunsReadCacheForTest();
  await closeOpenClawStateDatabaseAsync();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("subagent maintenance protection", () => {
  it.each(["pending", "dispatching", "correction"] as const)(
    "protects requester work after child cleanup, including restored rows (%s)",
    async (status) => {
      const run = createRun({
        cleanupCompletedAt: 3,
        ...(status === "correction"
          ? {
              completionTarget: "parent",
              delivery: { status: "delivered" },
              lateExecCompletion: { runId: "continued", pendingMessage: "Task completed" },
            }
          : { requesterSettleWake: { status, attemptCount: 1 } }),
      });
      saveSubagentRegistryToSqlite(new Map([[run.runId, run]]));
      expect(await protectedKeys()).toEqual([run.childSessionKey]);
      subagentRuns.set(run.runId, run);
      expect(await protectedKeys()).toEqual([run.childSessionKey]);
      subagentRuns.set(run.runId, {
        ...run,
        requesterSettleWake: undefined,
        lateExecCompletion: run.lateExecCompletion && { runId: "continued", settled: true },
        delivery: { status: "delivered" },
      });
      expect(await protectedKeys()).toEqual([]);
    },
  );

  it("protects no session for a suspended outcome restart custody left unbound", async () => {
    // Continuation (karmaterminal, 🌊's T1): restored or live, its child entry is gone and nothing
    // at its requester key is owed it. A bound suspended outcome keeps both.
    const run = createRun({
      delivery: { status: "suspended", suspendedAt: 3 },
      continuationRecipientAuthorityBinding: {
        version: 1,
        selection: "pending",
        fanoutMode: "all",
      },
      continuationLineageMissing: { recordedAt: 3, unresolved: "requester-session-missing" },
    });
    saveSubagentRegistryToSqlite(new Map([[run.runId, run]]));
    expect(await protectedKeys()).toEqual([]);
    subagentRuns.set(run.runId, run);
    expect(await protectedKeys()).toEqual([]);
    subagentRuns.set(run.runId, { ...run, continuationLineageMissing: undefined });
    expect(await protectedKeys()).toEqual([run.requesterSessionKey, run.childSessionKey]);
  });

  it("does not revisit settled live facts while capturing current protection", async () => {
    const pending = createRun();
    const rows = new Map([[pending.runId, pending]]);
    let settledFactReads = 0;
    for (let index = 0; index < 200; index++) {
      const settled = createRun({
        runId: `settled-${index}`,
        childSessionKey: `agent:main:subagent:settled-${index}`,
      });
      Object.defineProperty(settled, "cleanupCompletedAt", {
        enumerable: true,
        get() {
          settledFactReads++;
          return 3;
        },
      });
      rows.set(settled.runId, settled);
      subagentRuns.set(settled.runId, settled);
    }
    saveSubagentRegistryToSqlite(rows);
    const prepared = await prepareSessionMaintenancePreservation(storePath);
    try {
      settledFactReads = 0;
      expect(prepared.capture().providerKeys).toEqual([pending.childSessionKey]);
      expect(prepared.capture().providerKeys).toEqual([pending.childSessionKey]);
      expect(settledFactReads).toBe(0);
      subagentRuns.set(pending.runId, { ...pending, cleanupCompletedAt: 4 });
      expect(prepared.capture().providerKeys).toEqual([]);
      subagentRuns.delete(pending.runId);
      expect(prepared.capture().providerKeys).toEqual([pending.childSessionKey]);
    } finally {
      prepared.dispose();
    }
  });

  it("reads continuation custody without creating a missing state database", async () => {
    const run = createRun();
    subagentRuns.set(run.runId, run);
    expect(await protectedKeys()).toEqual([run.childSessionKey]);
    expect(fs.existsSync(resolveOpenClawStateSqlitePath())).toBe(false);
  });

  it("keeps one preparation's captures equal while custody changes; the next one keeps the elector", async () => {
    openOpenClawStateDatabase();
    const elector = "agent:main:subagent:elector";
    const prepared = await prepareSessionMaintenancePreservation(storePath);
    try {
      const before = prepared.capture().providerKeys;
      await createContinuationRecord({
        recordId: newContinuationRecordId(),
        kind: "delegate",
        ownerSessionKey: elector,
        status: "queued",
        createdAt: Date.now(),
        stateJson: "{}",
      });
      // A replacement commits only while its captures are deep-equal.
      expect(prepared.capture().providerKeys).toEqual(before);
    } finally {
      prepared.dispose();
    }
    expect(await protectedKeys()).toEqual([elector]);
  });

  it("reads continuation rows from the maintained store's state root, never the ambient one", async () => {
    const env = { OPENCLAW_STATE_DIR: tempDirs.make("subagent-maintenance-store-") };
    await enqueueContinuationRow("agent:main:ambient-row");
    await enqueueContinuationRow("agent:main:store-row", env);
    expect(await protectedKeys(storePath, env)).toEqual(["agent:main:store-row"]);
    expect(await protectedKeys()).toEqual(["agent:main:ambient-row"]);
  });

  it("keeps a memory store's live custody owners without reading rows or awaiting readiness", async () => {
    const elector = "agent:main:subagent:elector";
    await enqueueContinuationRow("agent:main:row");
    await createContinuationRecord({
      recordId: newContinuationRecordId(),
      kind: "delegate",
      ownerSessionKey: elector,
      status: "queued",
      createdAt: Date.now(),
      stateJson: "{}",
    });
    const rows = vi.spyOn(deliveryRows, "listPendingContinuationSessionDeliveryKeys");
    const readiness = vi.spyOn(custodyStore, "whenContinuationCustodyReady");
    // The incognito store shares the Gateway's state root, whose database holds the row.
    const memoryStore = resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main" });
    expect(await protectedKeys(memoryStore)).toEqual([elector]);
    expect([rows.mock.calls.length, readiness.mock.calls.length]).toEqual([0, 0]);
    expect(await protectedKeys()).toEqual(["agent:main:row", elector]);
    expect([rows.mock.calls.length, readiness.mock.calls.length]).toEqual([1, 1]);
  });

  it("prepares a durable store holding no rows or custody without the state worker", async () => {
    openOpenClawStateDatabase();
    const run = createRun();
    subagentRuns.set(run.runId, run);
    const worker = vi.spyOn(stateWorker, "runOpenClawStateWorkerOperation");
    const readiness = vi.spyOn(custodyStore, "whenContinuationCustodyReady");
    expect(await protectedKeys()).toEqual([run.childSessionKey]);
    expect([worker.mock.calls.length, readiness.mock.calls.length]).toEqual([0, 0]);
  });

  it("waits for custody readiness when this process has not hydrated live custody", async () => {
    openOpenClawStateDatabase();
    const elector = "agent:main:subagent:elector";
    await createContinuationRecord({
      recordId: newContinuationRecordId(),
      kind: "delegate",
      ownerSessionKey: elector,
      status: "queued",
      createdAt: Date.now(),
      stateJson: "{}",
    });
    // Closing the state database retires this process's custody projection.
    await closeOpenClawStateDatabaseAsync();
    const readiness = vi.spyOn(custodyStore, "whenContinuationCustodyReady");
    expect(await protectedKeys()).toEqual([elector]);
    expect(readiness).toHaveBeenCalledOnce();
  });

  it("loads protection once without decoding retained task and reply text", async () => {
    const publicRun = createRun();
    const privateRun = createRun({
      runId: "private",
      childSessionKey: "agent:main:subagent:private",
      completionTarget: "parent",
    });
    saveSubagentRegistryToSqlite(
      new Map([publicRun, privateRun].map((entry) => [entry.runId, entry])),
    );
    subagentRuns.set("duplicate", {
      ...publicRun,
      runId: "duplicate",
      childSessionKey: `  ${publicRun.childSessionKey}  `,
    });
    subagentRuns.set("blank", { ...publicRun, runId: "blank", childSessionKey: "  " });
    const parse = vi.spyOn(JSON, "parse");
    const read = vi.spyOn(stateReads, "executeExistingOpenClawStateRead");
    try {
      expect(await protectedKeys()).toEqual([
        publicRun.childSessionKey,
        privateRun.childSessionKey,
      ]);
      expect(await protectedKeys()).toEqual([
        publicRun.childSessionKey,
        privateRun.childSessionKey,
      ]);
      expect(
        read.mock.calls.filter(
          ([, command]) =>
            command.type === "subagents.runs" && command.scope.kind === "maintenance",
        ),
      ).toHaveLength(1);
      expect(
        parse.mock.calls.some(
          ([text]) =>
            text.includes("retained-task-marker:") || text.includes("retained-reply-marker"),
        ),
      ).toBe(false);
    } finally {
      parse.mockRestore();
      read.mockRestore();
    }
  });

  it("preserves canonical parser and protection decisions for persisted payloads", async () => {
    const run = createRun();
    saveSubagentRegistryToSqlite(new Map([[run.runId, run]]));
    const write = openOpenClawStateDatabase().db.prepare(
      "UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?",
    );
    const payload = (patch: Record<string, unknown>) => JSON.stringify({ ...run, ...patch });
    const active = payload({ execution: { status: "running" } });
    const done = payload({ cleanupCompletedAt: 3, delivery: { status: "delivered" } });
    const suspended = (suspendedAt?: unknown) =>
      payload({
        expectsCompletionMessage: undefined,
        delivery: { status: "suspended", suspendedAt },
      });
    const afterCleanup = (patch: Record<string, unknown>) =>
      payload({ cleanupCompletedAt: 3, ...patch });
    const privateEnvelope = (value: string) => `${value.slice(0, -1)},"completionTarget":"parent"}`;
    const cases: Array<[string, string, boolean]> = [
      ["active", active, true],
      ["cleanup completed", payload({ cleanupCompletedAt: 3 }), false],
      ["string cleanup", payload({ cleanupCompletedAt: "3" }), true],
      ["delivered", payload({ delivery: { status: "delivered" } }), false],
      ["in progress", payload({ delivery: { status: "in_progress" } }), true],
      ["no completion expected", payload({ expectsCompletionMessage: false }), false],
      ["pending without expectation", payload({ expectsCompletionMessage: undefined }), true],
      ["suspended", suspended(0), true],
      ["suspended without timestamp", suspended(), true],
      ["suspended string timestamp", suspended("1"), true],
      [
        "kill reconciliation after cleanup",
        afterCleanup({ killReconciliation: { killedAt: 0 } }),
        true,
      ],
      [
        "invalid kill reconciliation",
        afterCleanup({ killReconciliation: { killedAt: "0" } }),
        false,
      ],
      [
        "kill intent after cleanup",
        afterCleanup({ killIntent: { requestedAt: 0, reason: " stop " } }),
        true,
      ],
      ["invalid kill intent", afterCleanup({ killIntent: { requestedAt: 0, reason: " " } }), false],
      [
        "duplicate execution",
        payload({}).replace('"execution":', '"execution":{"status":"invalid"},"execution":'),
        true,
      ],
      [
        "last private envelope completed",
        `{"parentCompletion":${privateEnvelope(active)},"parentCompletion":${privateEnvelope(done)}}`,
        false,
      ],
      [
        "last private envelope active",
        `{"parentCompletion":${privateEnvelope(done)},"parentCompletion":${privateEnvelope(active)}}`,
        true,
      ],
      ["literal NUL", active + "\u0000invalid", false],
      ["malformed", "{", false],
      ["retired state", payload({ execution: undefined }), false],
      [
        "overdepth",
        active.slice(0, -1) + ',"unused":' + "[".repeat(1001) + "0" + "]".repeat(1001) + "}",
        true,
      ],
    ];
    for (const [name, text, protectedRun] of cases) {
      write.run(text, run.runId);
      clearSubagentRunsReadCacheForTest();
      expect(await protectedKeys(), name).toEqual(protectedRun ? [run.childSessionKey] : []);
    }
  });

  it("uses committed registry writes for prepared protection without rereading SQLite", async () => {
    const first = createRun({
      runId: "first",
      childSessionKey: "agent:main:subagent:first",
      cleanupCompletedAt: 3,
    });
    const second = createRun({
      runId: "second",
      childSessionKey: "agent:main:subagent:second",
    });
    saveSubagentRegistryToSqlite(new Map([first, second].map((entry) => [entry.runId, entry])));
    const runs = new Map<string, SubagentRunRecord>();
    const prepared = await prepareSessionMaintenancePreservation(storePath, { native: true });
    try {
      const previous = prepared.capture();
      expect(previous.providerKeys).toEqual([second.childSessionKey]);
      await mutateSubagentRuns(
        [first.runId],
        () => ({
          value: undefined,
          postimages: new Map([[first.runId, { ...first, cleanupCompletedAt: undefined }]]),
        }),
        { runs },
      );
      const observation = observeSqliteReadSql(StatementSync.prototype);
      try {
        expect(prepared.refreshCandidates([first.childSessionKey]).providerKeys).toEqual([
          first.childSessionKey,
          second.childSessionKey,
        ]);
        expect(observation.queries).toEqual([]);
      } finally {
        observation.restore();
      }
      expect(previous.providerKeys).toEqual([second.childSessionKey]);
      expect(await protectedKeys()).toEqual([first.childSessionKey, second.childSessionKey]);
      await mutateSubagentRuns(
        [first.runId],
        () => ({ value: undefined, postimages: new Map([[first.runId, null]]) }),
        { runs },
      );
      expect(prepared.capture().providerKeys).toEqual([second.childSessionKey]);
      expect(await protectedKeys()).toEqual([second.childSessionKey]);
    } finally {
      prepared.dispose();
    }
  });

  it("retains live overlays and acknowledged row publications", async () => {
    const run = createRun();
    saveSubagentRegistryToSqlite(new Map([[run.runId, run]]));
    expect(await protectedKeys()).toEqual([run.childSessionKey]);
    persistRegistryFixture(new Map([[run.runId, { ...run, cleanupCompletedAt: 3 }]]), [run.runId]);
    expect(await protectedKeys()).toEqual([]);
    subagentRuns.set(run.runId, run);
    expect(await protectedKeys()).toEqual([run.childSessionKey]);
    const completed = { ...run, cleanupCompletedAt: Number.NaN };
    subagentRuns.set(run.runId, completed);
    expect(await protectedKeys()).toEqual([]);
    subagentRuns.set(run.runId, {
      ...completed,
      killIntent: { requestedAt: Number.NaN, reason: "live pending intent" },
    });
    expect(await protectedKeys()).toEqual([run.childSessionKey]);
    subagentRuns.clear();
    const changed = createRun({ expectsCompletionMessage: false });
    subagentRuns.set(changed.runId, changed);
    persistRegistryFixture(new Map([[changed.runId, changed]]), [changed.runId]);
    expect(await protectedKeys()).toEqual([run.childSessionKey]);
    const prepared = await prepareSessionMaintenancePreservation(storePath);
    try {
      const cleaned = { ...changed, cleanupCompletedAt: 4 };
      saveSubagentRegistryToSqlite(new Map([[cleaned.runId, cleaned]]));
      subagentRuns.set(cleaned.runId, cleaned);
      publishSubagentRunsAfterAtomicStore(new Map([[cleaned.runId, cleaned]]), [cleaned.runId]);
      expect(prepared.capture().providerKeys).toEqual([]);
    } finally {
      prepared.dispose();
    }
    expect(await protectedKeys()).toEqual([]);
  });
});
