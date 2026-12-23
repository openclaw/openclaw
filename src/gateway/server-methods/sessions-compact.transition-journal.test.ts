import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { runGatewayAgentContinuationCustodyBoot } from "../../auto-reply/continuation/custody-boot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  appendTranscriptMessage,
  assignSessionOwner,
  deleteSessionEntryLifecycle,
  loadSessionEntry,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { readSqliteDatabaseScopedWriteTokenForPath } from "../../infra/sqlite-database-admission.js";
import {
  acquireAgentDeliveryLease,
  beginSessionTransitionJournal,
  commitDeliveryAdoptionInAgentDatabase,
} from "../../state/continuation-lineage-adoption.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { expectRpcResult } from "./rpc-response.test-support.js";
import { sessionCompactHandlers } from "./sessions-compact.js";

afterEach(() => vi.restoreAllMocks());

const cfg = { agents: { entries: { main: {} } } };

async function seedSession(state: OpenClawTestState, sessionId: string) {
  await state.writeConfig(cfg);
  const scope = {
    agentId: "main",
    sessionKey: `agent:main:dashboard:${sessionId}`,
    sessionId,
    storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
  };
  await replaceSessionEntry(scope, { sessionId, updatedAt: Date.now() });
  for (const content of ["First question", "Second question", "Third question"]) {
    await appendTranscriptMessage(scope, {
      cwd: state.workspaceDir,
      message: { role: "user", content, timestamp: 1 },
    });
  }
  return scope;
}

const openAgentDb = () =>
  openOpenClawAgentDatabase({ agentId: "main" }).db as unknown as DatabaseSync;

function readJournal(sessionKey: string) {
  return openAgentDb()
    .prepare(`SELECT kind, status FROM session_transition_journal WHERE session_key = ?`)
    .all(sessionKey);
}

async function compact(key: string, respond = vi.fn()) {
  await sessionCompactHandlers["sessions.compact"]!({
    req: { type: "req", id: "compact", method: "sessions.compact" },
    params: { key, maxLines: 2 },
    client: null,
    isWebchatConnect: () => false,
    respond,
    context: createDirectChatContext({ getRuntimeConfig: () => cfg }),
  });
  return respond;
}

function adoptDelivery(scope: { sessionKey: string; sessionId: string }, entryId: string) {
  const db = openAgentDb();
  const now = Date.now();
  const lease = acquireAgentDeliveryLease(db, {
    entryId,
    turnRunId: `turn-${entryId}`,
    leaseTtlMs: 30_000,
    now,
  });
  return commitDeliveryAdoptionInAgentDatabase(db, {
    entryId,
    rootEntryId: entryId,
    sourceRecordId: null,
    originSummaryJson: "{}",
    turnRunId: `turn-${entryId}`,
    fencingGeneration: lease.fencingGeneration,
    bootEpoch: 1,
    agentId: "main",
    sessionKey: scope.sessionKey,
    ownerLineageId: "lineage",
    recoveryPrincipalId: null,
    authorityEpoch: 1,
    adoptedSessionId: scope.sessionId,
    adoptedLifecycleRevision: loadSessionEntry(scope)?.lifecycleRevision ?? "v0",
    expectedRecipientEpoch: null,
    payloadJson: "{}",
    now,
  });
}

it("compacts a session without invalidating another session", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const compacted = await seedSession(state, "journal-compacted");
    const unrelated = await seedSession(state, "journal-unrelated");
    const { path } = openOpenClawAgentDatabase({ agentId: "main" });
    const token = (key: string) => readSqliteDatabaseScopedWriteTokenForPath(path, [key]);
    const before = token(compacted.sessionKey);
    const unrelatedBefore = token(unrelated.sessionKey);
    expect(unrelatedBefore).toBeTypeOf("string");

    const respond = await compact(compacted.sessionKey);

    expectRpcResult(respond, expect.objectContaining({ compacted: true, kept: 2 }));
    expect(readJournal(compacted.sessionKey)).toEqual([
      { kind: "compaction", status: "committed" },
    ]);
    expect(token(compacted.sessionKey)).not.toBe(before);
    expect(token(unrelated.sessionKey)).toBe(unrelatedBefore);
  }));

it.each(["delete", "change the owner of", "deliver to"] as const)(
  "can %s a session after a restart interrupts its compaction",
  (action) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const scope = await seedSession(state, "journal-interrupted");
      openOpenClawStateDatabase({ env: state.env });
      beginSessionTransitionJournal(openAgentDb(), {
        intentId: "interrupted-compaction",
        agentId: "main",
        sessionKey: scope.sessionKey,
        kind: "compaction",
        predecessorSessionId: scope.sessionId,
        predecessorLifecycleRevision: "v0",
        predecessorRecipientEpoch: null,
        now: Date.now(),
      });
      expect(adoptDelivery(scope, "during")).toEqual({
        adopted: false,
        reason: "pending_transition",
      });
      await closeOpenClawAgentDatabasesAsync();

      expect(runGatewayAgentContinuationCustodyBoot(state.env).processedAgentIds).toContain("main");

      expect(readJournal(scope.sessionKey)).toEqual([{ kind: "compaction", status: "aborted" }]);
      if (action === "delete") {
        await deleteSessionEntryLifecycle({
          storePath: scope.storePath,
          target: { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] },
          archiveTranscript: false,
        });
        expect(loadSessionEntry(scope)).toBeUndefined();
      } else if (action === "deliver to") {
        expect(adoptDelivery(scope, "after")).toEqual({ adopted: true });
      } else {
        expect(
          assignSessionOwner(scope, {
            owner: { type: "human", id: "new-owner" },
            assignedBy: { type: "system", id: "test" },
          }),
        ).toMatchObject({ actor: { id: "new-owner" } });
      }
    }),
);

it("recovers an interrupted compaction when the state database is missing", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const scope = await seedSession(state, "journal-no-state-db");
    beginSessionTransitionJournal(openAgentDb(), {
      intentId: "interrupted-compaction",
      agentId: "main",
      sessionKey: scope.sessionKey,
      kind: "compaction",
      predecessorSessionId: scope.sessionId,
      predecessorLifecycleRevision: "v0",
      predecessorRecipientEpoch: null,
      now: Date.now(),
    });
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawStateDatabaseForTest();
    const stateDbPath = resolveOpenClawStateSqlitePath(state.env);
    for (const suffix of ["", "-wal", "-shm"]) {
      fs.rmSync(`${stateDbPath}${suffix}`, { force: true });
    }

    expect(runGatewayAgentContinuationCustodyBoot(state.env).bootEpoch).toBeNull();

    expect(readJournal(scope.sessionKey)).toEqual([{ kind: "compaction", status: "aborted" }]);
    expect(adoptDelivery(scope, "after")).toEqual({ adopted: true });
  }));

it("keeps a running compaction fenced when startup recovery overlaps it", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const scope = await seedSession(state, "journal-running");
    openOpenClawStateDatabase({ env: state.env });
    let whileRunning: unknown;
    const respond = await compact(
      scope.sessionKey,
      vi.fn(() => {
        runGatewayAgentContinuationCustodyBoot(state.env);
        whileRunning = readJournal(scope.sessionKey);
      }),
    );

    expectRpcResult(respond, expect.objectContaining({ compacted: true }));
    expect(whileRunning).toEqual([{ kind: "compaction", status: "pending" }]);
    expect(readJournal(scope.sessionKey)).toEqual([{ kind: "compaction", status: "committed" }]);
  }));
