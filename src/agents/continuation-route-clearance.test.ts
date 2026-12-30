import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as historyWorker from "../config/sessions/session-transcript-worker-runtime.js";
import { ContinuationEffectBlockedError } from "../state/continuation-effect-blocked-error.js";
import { claimContinuationEffectOperation } from "../state/continuation-effect-ledger.js";
import {
  acquireAgentDeliveryLease,
  commitDeliveryAdoptionInAgentDatabase,
} from "../state/continuation-lineage-adoption.js";
import {
  runAgentContinuationCustodyBoot,
  sealContinuationTurnInventory,
} from "../state/continuation-settlement-boot.js";
import { claimActiveContinuationEffect } from "../state/continuation-turn-context.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db-cache.js";
import { observeMainThreadSql } from "../test-utils/main-thread-sql-spies.test-support.js";
import { wrapToolWithBeforeToolCallHook } from "./agent-tools.before-tool-call.wrapper.js";
import { prepareContinuationRouteClearance } from "./continuation-route-clearance.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const sessionKey = "agent:main:main";
const otherKey = "agent:main:other";
const route = { agentId: "main", sessionKey, turnRunId: "T1" };
let db: DatabaseSync;

beforeEach(() => {
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("openclaw-route-clearance-"));
  db = openOpenClawAgentDatabase({ agentId: "main" }).db as DatabaseSync;
});

afterEach(() => {
  vi.restoreAllMocks();
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  vi.unstubAllEnvs();
});

function adopt(entryId: string, turnRunId: string, key = sessionKey, bootEpoch = 1) {
  db.prepare(
    `INSERT OR IGNORE INTO session_nodes(session_key, current_session_id, entry_json, updated_at)
     VALUES (?, ?, '{"lifecycleRevision":"r1"}', 1)`,
  ).run(key, `${key}-session`);
  const now = Date.now();
  const lease = acquireAgentDeliveryLease(db, { entryId, turnRunId, leaseTtlMs: 30_000, now });
  expect(
    commitDeliveryAdoptionInAgentDatabase(db, {
      entryId,
      rootEntryId: entryId,
      sourceRecordId: null,
      originSummaryJson: "{}",
      turnRunId,
      fencingGeneration: lease.fencingGeneration,
      bootEpoch,
      agentId: "main",
      sessionKey: key,
      ownerLineageId: "lineage",
      recoveryPrincipalId: null,
      authorityEpoch: 1,
      adoptedSessionId: `${key}-session`,
      adoptedLifecycleRevision: "r1",
      expectedRecipientEpoch: null,
      payloadJson: "{}",
      now,
    }),
  ).toEqual({ adopted: true });
}

const claim = (routeClearance?: { isCurrent: () => boolean }) =>
  claimActiveContinuationEffect({
    effectKind: "tool",
    conflictScopeKey: "tool:mutate",
    payload: {},
    routeHint: route,
    routeClearance,
  });

const tool = (execute: () => Promise<{ content: []; details: object }>) =>
  wrapToolWithBeforeToolCallHook(
    { name: "mutate", label: "mutate", description: "mutate", parameters: {}, execute },
    { agentId: "main", sessionKey, runId: route.turnRunId },
  );

it("clears an idle route without main-thread SQL", async () => {
  const sql = observeMainThreadSql();
  try {
    sql.calibrate();
    const clearance = await prepareContinuationRouteClearance(route);
    assert(clearance);
    expect(claim(clearance)).toBeUndefined();
    sql.expectIdle();
  } finally {
    sql.restore();
  }
});

it.each([
  { write: "adoption", setup: () => {}, block: () => adopt("e1", "T9") },
  {
    write: "adoption for this turn under another session",
    setup: () => {},
    block: () => adopt("e1", "T1", otherKey),
  },
  {
    write: "effect inventory",
    setup: () => adopt("e1", "T9", otherKey),
    block: () =>
      claimContinuationEffectOperation(db, {
        turnRunId: "T1",
        entryIds: ["e1"],
        rootEntryIds: ["e1"],
        effectKind: "tool",
        conflictScopeKey: "tool:x",
        payloadDigestSha256: "digest",
        payloadJson: "{}",
        now: Date.now(),
      }),
  },
  {
    write: "boot transfer to a fresh turn",
    setup: () => adopt("e1", "T9", otherKey),
    block: () =>
      runAgentContinuationCustodyBoot(db, {
        currentBootEpoch: 2,
        createFreshTurnRunId: () => "T1",
        hasRunTerminalMarker: () => false,
      }),
  },
  {
    write: "carried row bound to this turn",
    setup: () => adopt("e1", "T9", otherKey),
    block: () =>
      db
        .prepare(
          `UPDATE agent_delivery_adoptions
           SET execution_turn_run_id = ?, updated_at = ?
           WHERE entry_id = ? AND dispatch_state = 'not_sent'`,
        )
        .run("T1", Date.now(), "e1"),
  },
])("retires the clearance and refuses after a later $write write", async ({ setup, block }) => {
  setup();
  const clearance = await prepareContinuationRouteClearance(route);
  assert(clearance);
  expect(clearance.isCurrent()).toBe(true);
  block();
  expect(clearance.isCurrent()).toBe(false);
  expect(() => claim(clearance)).toThrow(ContinuationEffectBlockedError);
});

it("retires the clearance when the turn inventory is opened by its seal", async () => {
  const clearance = await prepareContinuationRouteClearance(route);
  assert(clearance);
  sealContinuationTurnInventory(db, { turnRunId: "T1", now: Date.now() });
  expect(clearance.isCurrent()).toBe(false);
});

it("does not run a tool when adoption lands between the worker read and the recheck", async () => {
  const withWorker = historyWorker.withSessionHistoryWorkerDatabase;
  let reads = 0;
  vi.spyOn(historyWorker, "withSessionHistoryWorkerDatabase").mockImplementation(
    async (options, operation, lane) => {
      const value = await withWorker(options, operation, lane);
      if (++reads === 1) {
        expect(value).toBe(false);
        adopt("e1", "T9");
      }
      return value;
    },
  );
  const execute = vi.fn(async () => ({ content: [] as [], details: {} }));
  await expect(tool(execute).execute("call", {})).rejects.toThrow(ContinuationEffectBlockedError);
  expect(reads).toBe(2);
  expect(execute).not.toHaveBeenCalled();
});

it.each([false, true])(
  "falls back to the claim's own read when the worker fails (blocked=%s)",
  async (blocked) => {
    if (blocked) {
      adopt("e1", "T9");
    }
    vi.spyOn(historyWorker, "withSessionHistoryWorkerDatabase").mockRejectedValue(
      new Error("worker unavailable"),
    );
    const execute = vi.fn(async () => ({ content: [] as [], details: {} }));
    const result = tool(execute).execute("call", {});
    if (blocked) {
      await expect(result).rejects.toThrow(ContinuationEffectBlockedError);
    } else {
      await expect(result).resolves.toMatchObject({ content: [] });
    }
    expect(execute).toHaveBeenCalledTimes(blocked ? 0 : 1);
  },
);

it("lets an aborted tool call settle while the worker read is stalled", async () => {
  vi.spyOn(historyWorker, "withSessionHistoryWorkerDatabase").mockReturnValue(
    new Promise(() => {}),
  );
  const controller = new AbortController();
  const execute = vi.fn(async () => ({ content: [] as [], details: {} }));
  const result = tool(execute).execute("call", {}, controller.signal);
  await vi.waitFor(() =>
    expect(historyWorker.withSessionHistoryWorkerDatabase).toHaveBeenCalledOnce(),
  );
  controller.abort(new Error("stopped"));
  await expect(result).rejects.toThrow();
  expect(execute).not.toHaveBeenCalled();
});

it("stops waiting for a stalled worker read at its deadline", async () => {
  adopt("e1", "T9");
  vi.spyOn(historyWorker, "withSessionHistoryWorkerDatabase").mockReturnValue(
    new Promise(() => {}),
  );
  const execute = vi.fn(async () => ({ content: [] as [], details: {} }));
  const startedAt = performance.now();
  await expect(tool(execute).execute("call", {})).rejects.toThrow(ContinuationEffectBlockedError);
  expect(performance.now() - startedAt).toBeLessThan(5_000);
  expect(execute).not.toHaveBeenCalled();
});

it.each([20, 2_000])("waits for the configured %i ms before giving up", async (timeoutMs) => {
  vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "continuation.route-clearance": timeoutMs }));
  vi.spyOn(historyWorker, "withSessionHistoryWorkerDatabase").mockReturnValue(
    new Promise(() => {}),
  );
  const startedAt = performance.now();
  expect(await prepareContinuationRouteClearance(route)).toBeUndefined();
  const waited = performance.now() - startedAt;
  if (timeoutMs < 1_000) {
    expect(waited).toBeLessThan(1_000);
  } else {
    expect(waited).toBeGreaterThan(1_500);
  }
});

it("leaves a replaced database file to the claim's own read", async () => {
  const { path } = openOpenClawAgentDatabase({ agentId: "main" });
  openOpenClawAgentDatabase({ agentId: "main", path: `${path}.foreign` });
  adopt("e1", "T9");
  const worker = vi.spyOn(historyWorker, "withSessionHistoryWorkerDatabase");
  fs.renameSync(path, `${path}.original`);
  fs.renameSync(`${path}.foreign`, path);
  try {
    expect(await prepareContinuationRouteClearance(route)).toBeUndefined();
    expect(worker).not.toHaveBeenCalled();
    expect(() => claim()).toThrow(ContinuationEffectBlockedError);
  } finally {
    fs.renameSync(path, `${path}.foreign`);
    fs.renameSync(`${path}.original`, path);
  }
});
