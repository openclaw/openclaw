import assert from "node:assert/strict";
import { on } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { MessageChannel } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import {
  settleOpenClawAgentDatabaseWorkerClose,
  type OpenClawAgentDatabaseWriteAdmission,
} from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseByPath } from "../../state/openclaw-state-db-cache.js";
import { forceFullGc } from "../../test-utils/retention.js";
import {
  runColdMutationWorkerPort,
  runReclamationWorkerPort,
} from "./session-accessor.sqlite-mutation-worker.runtime.js";
import { createSqliteReclamationCommitGate } from "./session-accessor.sqlite-reclamation-commit.js";
import type {
  SqliteReclamationWorkerCloseRequest,
  SqliteReclamationWorkerRequest,
} from "./session-accessor.sqlite-reclamation-worker.types.js";

const gc = vi.hoisted(() => ({
  pending: undefined as (() => void) | undefined,
  collect: vi.fn(),
  result: undefined as WeakRef<object> | undefined,
}));

vi.mock("../../infra/worker-idle-gc.js", () => ({
  scheduleWorkerIdleGc: () => {
    gc.pending = gc.collect;
  },
  cancelWorkerIdleGc: () => {
    gc.pending = undefined;
  },
}));
vi.mock("../../infra/kysely-sync-cache-state.js", () => ({
  clearNodeSqliteKyselyCacheForDatabase: () => {},
}));
vi.mock("../../state/openclaw-agent-canonical-validation-receipt.js", () => ({}));
vi.mock("../../state/openclaw-agent-db-readonly-open.js", () => ({}));
// mock-isolation: Observe checkpoint requests without registering the process SQLite cache.
vi.mock("../../state/openclaw-state-db-cache.js", () => ({
  closeOpenClawStateDatabaseByPath: vi.fn(),
}));
vi.mock("../../state/openclaw-agent-db-identity.js", () => ({
  readOpenClawAgentDatabaseIdentity: () => ({
    identity: "1:2",
    birthtime: "1",
    incarnation: "fixture-incarnation",
    filename: "/fixture/agent.sqlite",
  }),
  createOpenClawAgentDatabaseClaim: () => ({ assertCurrent() {}, release() {} }),
}));
vi.mock("../../state/openclaw-agent-db-lease.js", () => ({
  assertOpenClawAgentDatabaseLease: () => {},
}));
vi.mock("../../state/openclaw-agent-db-lifecycle.js", () => ({
  readOpenClawAgentDatabaseWorkerLeaseReceipt: () => ({ leaseId: "fixture-lease" }),
}));
vi.mock("../../state/openclaw-agent-db-validation-cache.js", () => ({
  getOpenClawAgentDatabaseValidation: () => undefined,
}));
// mock-isolation: Observe worker close settlement without opening a real SQLite database.
vi.mock("../../state/openclaw-agent-db.js", () => {
  const database = { db: { isOpen: true, isTransaction: false } };
  return {
    borrowOpenClawAgentDatabase: () => ({ release() {} }),
    settleOpenClawAgentDatabaseWorkerClose: vi.fn(() => ({ errors: [], settled: true })),
    withOpenClawAgentDatabaseAdmission: <T>(
      _options: unknown,
      withAdmission: OpenClawAgentDatabaseWriteAdmission,
      run: (opened: typeof database) => T | Promise<T>,
    ) =>
      withAdmission((assertCurrent) => {
        assertCurrent();
        return run(database);
      }),
  };
});
// mock-isolation: Exercise worker settlement without opening a reclamation database.
vi.mock("./session-accessor.sqlite-reclamation.js", () => ({
  reclaimSqliteSessionInTransaction: () => {
    const result = {
      kind: "maintenance-finalize",
      value: { archivedTranscripts: [], committedEntryIndices: [] },
    };
    gc.result = new WeakRef(result);
    return result;
  },
}));

// mock-isolation: Exercise the worker port without opening or mutating a cold transcript store.
vi.mock("./session-cold-storage-worker.js", () => ({
  assertSessionColdSourceCurrent: () => {},
  prepareColdBatchCommit: () => assert.fail("unexpected batch preparation"),
  prepareColdSweepNavigation: () => assert.fail("unexpected sweep preparation"),
  mutateSessionColdTranscriptInWorker: () => ({
    archivedTranscripts: 0,
    externalizedTranscripts: 0,
    restored: false,
  }),
}));

const databaseOptions = { agentId: "fixture", path: "/fixture/agent.sqlite", env: {} };
const coordination = {
  actorId: "fixture",
  databasePath: "/fixture/state.sqlite",
  stateContext: {
    environment: { OPENCLAW_STATE_DIR: "/fixture" },
  },
};

it("uses a passive checkpoint when a cold worker releases shared state", async () => {
  const { port1: parent, port2: worker } = new MessageChannel();
  try {
    parent.on("message", (message: unknown) => {
      if (isRecord(message) && message.type === "admission-request") {
        parent.postMessage({ type: "admission", operationId: 1, allowed: true }, []);
      }
    });
    const running = runColdMutationWorkerPort(
      worker,
      {
        plan: { kind: "cold-maintain", databaseOptions },
        source: { readIdentity: { key: "file:1:2", canonicalPath: databaseOptions.path } },
        commitGate: createSqliteReclamationCommitGate(),
      },
      1,
    );
    parent.postMessage({ type: "mutate", coordination }, []);
    await running;
    expect(settleOpenClawAgentDatabaseWorkerClose).toHaveBeenCalledExactlyOnceWith(
      databaseOptions.path,
      { skipCheckpoint: true },
    );
    expect(closeOpenClawStateDatabaseByPath).toHaveBeenCalledExactlyOnceWith(
      coordination.databasePath,
      { checkpointMode: "PASSIVE" },
    );
  } finally {
    parent.close();
    worker.close();
  }
});

it("releases replies and preserves idle collection across buffered admissions", async () => {
  const { port1: parentPort, port2: worker } = new MessageChannel();
  const replies = on(parentPort, "message");
  const running = runReclamationWorkerPort(worker, databaseOptions);
  let operationId = 0;
  let pendingAdmission: Record<string, unknown> | undefined;
  const receive = async (type: string) => {
    const [reply]: unknown[] = (await replies.next()).value ?? [];
    assert.ok(isRecord(reply));
    expect(reply.type).toBe(type);
    if (type === "admission-request") {
      pendingAdmission = reply;
    }
    return reply;
  };
  const request = () =>
    parentPort.postMessage(
      {
        type: "reclaim",
        operationId: ++operationId,
        plan: {
          kind: "maintenance-finalize",
          agentId: databaseOptions.agentId,
          databaseOptions,
          entries: [],
          materializedPlans: [],
        },
        coordination,
      } satisfies SqliteReclamationWorkerRequest,
      [],
    );
  const admit = (reply: Record<string, unknown>) => {
    pendingAdmission = undefined;
    parentPort.postMessage(
      {
        type: "admission",
        operationId: reply.operationId,
        allowed: true,
      },
      [],
    );
  };
  try {
    request();
    admit(await receive("admission-request"));
    await receive("lease");
    expect(await receive("reclaimed")).toMatchObject({ operationId: 1, settled: true });
    expect(gc.pending).toBeTypeOf("function");

    request();
    const admission = await receive("admission-request");
    expect(gc.pending).toBeUndefined();
    expect(gc.collect).not.toHaveBeenCalled();
    admit(admission);
    expect(await receive("reclaimed")).toMatchObject({ operationId: 2, settled: true });
    gc.pending?.();
    expect(gc.collect).toHaveBeenCalledOnce();
    const control = new WeakRef({});
    for (let pass = 0; pass < 4; pass++) {
      await nextTurn();
      forceFullGc();
    }
    await nextTurn();
    expect(control.deref()).toBeUndefined();
    expect(gc.result?.deref()).toBeUndefined();
  } finally {
    if (pendingAdmission) {
      admit(pendingAdmission);
    }
    parentPort.postMessage(
      {
        type: "close",
        operationId: ++operationId,
        coordination,
      } satisfies SqliteReclamationWorkerCloseRequest,
      [],
    );
    try {
      await running;
    } finally {
      await replies.return?.();
      parentPort.close();
      worker.close();
      gc.pending = undefined;
      gc.collect.mockClear();
    }
  }
});
