import { afterEach, expect, test, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import {
  observeHostDataSql,
  trackSqliteStatementExecutions,
} from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { upsertAcpSessionMeta } from "../../acp/runtime/session-meta.js";
import * as thinking from "../../auto-reply/thinking.js";
import { captureRuntimeConfigAsyncReader } from "../../config/io.runtime.js";
import type { SessionEntry } from "../../config/sessions.js";
import {
  appendTranscriptMessage,
  loadSessionEntry,
  loadTranscriptEvents,
  loadTranscriptEventsSync,
  replaceSessionEntrySync,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { writeSessionEntry } from "../../config/sessions/session-accessor.sqlite-entry-store.js";
import * as replacementProjection from "../../config/sessions/session-accessor.sqlite-replacement-projection.js";
import * as sessionWrite from "../../config/sessions/session-accessor.sqlite-scope.js";
import * as childEntriesRead from "../../config/sessions/session-entry-children-read.js";
import { prepareSessionEntrySourceAssertions } from "../../config/sessions/session-entry-source-authority.js";
import { SqliteSessionMutationConflictError } from "../../config/sessions/session-mutation-conflict-error.js";
import { archiveSubagentDescendants } from "../../config/sessions/session-subagent-archive.js";
import {
  historyLane,
  rotateDatabaseWorkers,
} from "../../config/sessions/session-transcript-worker-resources.js";
import { registerSessionMaintenancePreserveKeysProvider } from "../../config/sessions/store-maintenance-preserve.js";
import { promptReport } from "../../config/sessions/system-prompt-report.test-support.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-error.js";
import * as admission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { runOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as patchProjection from "../sessions-patch.js";
import type { WorkerSessionPlacementRecord } from "../worker-environments/placement-record.js";
import { sessionMutationHandlers } from "./sessions-mutations.js";
import { createSessionMutationContext } from "./sessions-mutations.native-consent.test-support.js";
import { createSessionMutationTestClient } from "./sessions-mutations.owner.test-support.js";
import type { GatewayClient } from "./types.js";

afterEach(() => closeOpenClawAgentDatabasesForTest());

function humanClient(): GatewayClient {
  const client = createSessionMutationTestClient("perf-reviewer");
  client.authenticatedUserProfile!.displayName = "Performance Reviewer";
  client.connect.scopes = ["operator.read", "operator.write", "operator.admin"];
  return client;
}

const archivedBy = { type: "human", id: "perf-reviewer", label: "Performance Reviewer" };
const normalizeSql = (sql: string) => sql.toLowerCase().replaceAll(/\s+/g, " ").trim();
const sessionScope = (sessionKey: string) => ({ agentId: "main", sessionKey });
const seedSession = (key: string, sessionId: string, entry: Partial<SessionEntry>) =>
  upsertSessionEntryCore(sessionScope(key), { sessionId, ...entry });
const treeRootTarget = (node: { key: string; sessionId: string }) => ({
  key: node.key,
  expectedSessionId: node.sessionId,
  expectedSidebarParentKey: null,
  expectedSidebarRoot: false,
  expectedCategory: null,
  expectedArchived: false,
});
const treeChildTarget = (
  child: { key: string; sessionId: string },
  parent: { key: string; sessionId: string },
) => ({
  key: child.key,
  expectedSessionId: child.sessionId,
  expectedSidebarParentKey: parent.key,
  expectedSidebarRoot: false,
  expectedCategory: null,
  expectedArchived: false,
  expectedSidebarAncestors: [
    {
      key: parent.key,
      agentId: "main",
      expectedSessionId: parent.sessionId,
      expectedSidebarParentKey: null,
      expectedSidebarRoot: false,
      expectedCategory: null,
    },
  ],
});

test.for([
  { patch: { unread: false }, count: 1, stale: false, noop: false },
  { patch: { unread: true }, count: 1, stale: false, noop: false },
  { patch: { fastMode: true }, count: 1, stale: false, noop: false },
  { patch: { fastMode: null }, count: 1, stale: false, noop: false },
  { patch: { unread: false }, count: 2, stale: false, noop: false },
  { patch: { unread: false }, count: 2, stale: false, noop: false, mixed: true },
  { patch: { unread: false }, count: 2, stale: false, noop: false, raced: "changed marker" },
  { patch: { unread: false }, count: 2, stale: false, noop: false, raced: "matching marker" },
  { patch: { unread: false }, count: 2, stale: true, noop: false },
  { patch: { unread: false, expectedMarkedUnreadAt: 0 }, count: 1, stale: false, noop: true },
  { patch: { unread: false, expectedMarkedUnreadAt: 1 }, count: 1, stale: false, noop: false },
])(
  "prepares archived metadata %j from committed state while a writer is pending",
  async ({ patch, count, stale, noop, mixed, raced }, { signal }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      await captureRuntimeConfigAsyncReader()();
      const keys = Array.from({ length: count }, (_, index) => `agent:main:contended-${index}`);
      const skillsSnapshot = {
        prompt: "synthetic cold snapshot ".repeat(patch.fastMode === null ? 400_000 : 1_000),
        skills: [],
      };
      const baseline = (sessionId: string, fingerprint: string) => ({
        version: 1 as const,
        sessionId,
        root: "/synthetic",
        files: [{ path: "file.txt", fingerprint }],
      });
      for (const key of keys) {
        await seedSession(key, key, {
          lifecycleRevision: "before",
          archivedAt: 1,
          updatedAt: 1,
          markedUnreadAt: 1,
          fastMode: patch.fastMode !== true,
          agentStatus: { note: "Synthetic status", expiresAt: Date.now() + 60_000 },
          skillsSnapshot,
          systemPromptReport: promptReport(1, 30_000, 30_000),
          sessionDiffBaseline: baseline(key, "before"),
        });
      }
      const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
      const entered = createDeferredCore();
      const release = createDeferredCore();
      const projected = createDeferredCore();
      const reserved = createDeferredCore();
      const newerMessage = patch.expectedMarkedUnreadAt === 1;
      const projections = noop ? 0 : raced === "changed marker" ? 1 : count;
      let coldProjections = 0;
      const project = patchProjection.prepareSessionsPatchEntry;
      let projectedCount = 0;
      using projection = vi
        .spyOn(patchProjection, "prepareSessionsPatchEntry")
        .mockImplementation((input) => {
          for (const field of ["skillsSnapshot", "systemPromptReport", "sessionDiffBaseline"]) {
            if (Object.hasOwn(input.existingEntry ?? {}, field)) {
              coldProjections++;
            }
          }
          if (++projectedCount === projections) {
            projected.resolve();
          }
          return project(input);
        });
      const reserve = sessionWrite.runExclusiveSqliteSessionWrite;
      using reservation = vi
        .spyOn(sessionWrite, "runExclusiveSqliteSessionWrite")
        .mockImplementation((...args) => {
          if (args[2] === "session.entry-replacements") {
            reserved.resolve();
          }
          return reserve(...args);
        });
      const writer = runOpenClawAgentWriteAdmission(database, async () => {
        entered.resolve();
        await release.promise;
        runOpenClawAgentWriteTransaction(
          (current) => {
            for (const [index, key] of keys.entries()) {
              writeSessionEntry(current, key, {
                ...loadSessionEntry(sessionScope(key))!,
                inputTokens: 123,
                updatedAt: 100,
                ...(newerMessage || (mixed && index === 1) || (raced && index === 0)
                  ? { lastActivityAt: 100 }
                  : {}),
                ...(!newerMessage && !mixed && !raced
                  ? { agentStatus: undefined, lastReadAt: 77 }
                  : {}),
                sessionDiffBaseline: baseline(key, "after"),
                lifecycleRevision: stale && index === 1 ? "after" : "before",
              });
            }
          },
          { agentId: "main", env: state.env, path: database.path },
        );
      });
      await entered.promise;
      const respond = vi.fn();
      if (noop) {
        respond.mockImplementation(() => projected.resolve());
      }
      const method = count === 1 ? "sessions.patch" : "sessions.patchMany";
      const request = sessionMutationHandlers[method]!({
        req: { type: "req", id: "archived-metadata", method },
        params:
          count === 1
            ? { key: keys[0], ...patch }
            : {
                targets: keys.map((key, index) => ({
                  key,
                  ...((mixed || raced) && index === 0
                    ? { expectedMarkedUnreadAt: raced === "changed marker" ? 0 : 1 }
                    : {}),
                  expectedSessionId: key,
                  expectedLifecycleRevision: "before",
                })),
                patch,
              },
        respond,
        context: createSessionMutationContext(),
        client: humanClient(),
      } as never);
      let first: string;
      try {
        first = await withinTest(
          Promise.race([
            projected.promise.then(() => "snapshot"),
            reserved.promise.then(() => "writer"),
          ]),
          signal,
        );
      } finally {
        release.resolve();
        await Promise.allSettled([writer, request]);
      }
      await Promise.all([writer, request]);
      expect(first).toBe("snapshot");
      expect(projection).toHaveBeenCalledTimes(projections);
      expect(
        reservation.mock.calls.filter((args) => args[2] === "session.entry-replacements"),
      ).toHaveLength(0);
      expect(coldProjections).toBe(0);
      if (newerMessage) {
        expect(respond.mock.calls[0]).toMatchObject([
          false,
          undefined,
          { code: "UNAVAILABLE", retryable: true },
        ]);
        const committed = loadSessionEntry(sessionScope(keys[0]!));
        expect(committed).toMatchObject({
          markedUnreadAt: 1,
          lastActivityAt: 100,
          agentStatus: { note: "Synthetic status" },
        });
        expect(committed?.lastReadAt).toBeUndefined();
        return;
      }
      expect(respond.mock.calls[0]?.[0]).toBe(true);
      if (raced) {
        const [racedEntry, otherEntry] = keys.map((key) => loadSessionEntry(sessionScope(key)));
        expect(respond.mock.calls[0]?.[1].outcomes).toMatchObject([
          { key: keys[0], ok: raced === "changed marker" },
          { key: keys[1], ok: true },
        ]);
        expect(racedEntry).toMatchObject({
          markedUnreadAt: 1,
          lastActivityAt: 100,
          agentStatus: { note: "Synthetic status" },
        });
        expect(racedEntry?.lastReadAt).toBeUndefined();
        expect(otherEntry).toMatchObject({ inputTokens: 123, lastReadAt: expect.any(Number) });
        expect(otherEntry?.markedUnreadAt).toBeUndefined();
        return;
      }
      if (count > 1) {
        expect(respond.mock.calls[0]?.[1].outcomes).toEqual(
          keys.map((key) => expect.objectContaining({ key, ok: !stale })),
        );
      }
      for (const [index, key] of keys.entries()) {
        const committed = loadSessionEntry(sessionScope(key));
        expect(committed).toMatchObject({
          archivedAt: 1,
          inputTokens: 123,
          skillsSnapshot,
          ...(patch.unread === false && !stale && !noop
            ? { updatedAt: 100, lastReadAt: expect.any(Number) }
            : { lastReadAt: 77 }),
        });
        if (mixed && index === 1) {
          expect(committed?.lastActivityAt).toBe(100);
        }
        expect(committed?.agentStatus).toBeUndefined();
        expect(committed?.fastMode).toBe(patch.fastMode === null ? undefined : true);
        expect(committed?.lifecycleRevision).toBe(stale && index === 1 ? "after" : "before");
        if (stale || noop) {
          expect(committed?.markedUnreadAt).toBe(1);
        } else if (patch.unread === false) {
          expect(committed?.lastReadAt).toBeGreaterThan(77);
          expect(committed?.markedUnreadAt).toBeUndefined();
        } else if (patch.unread === true) {
          expect(committed?.markedUnreadAt).toBeGreaterThan(1);
        }
      }
      if (count === 1) {
        expect(respond.mock.calls[0]?.[1].entry).toMatchObject({
          ...(noop ? {} : { inputTokens: 123 }),
          sessionDiffBaseline: baseline(keys[0]!, noop ? "before" : "after"),
        });
        expect(respond.mock.calls[0]?.[1].entry).not.toHaveProperty("skillsSnapshot");
        expect(respond.mock.calls[0]?.[1].entry).not.toHaveProperty("systemPromptReport");
      }
    });
  },
);

function trackReads(database: ReturnType<typeof openOpenClawAgentDatabase>) {
  return trackSqliteStatementExecutions(
    requireNativeSqliteDatabase(database.db),
    ["whole-store-projection", "transcript-full-hydration"] as const,
    (sql) => {
      const normalized = normalizeSql(sql);
      if (isWholeSessionStoreProjection(normalized)) {
        return "whole-store-projection";
      }
      const fromIndex = normalized.indexOf(" from ");
      const columns = fromIndex > 0 ? normalized.slice("select ".length, fromIndex) : "";
      return normalized.startsWith("select ") &&
        /\b(?:from|join) "transcript_events"(?: |$)/.test(normalized) &&
        (columns.includes("event_json") || /(?:^|, )(?:(?:"[^"]+"\.)?\*)/.test(columns)) &&
        !normalized.includes(" limit ") &&
        !/(?:"[^"]+"\.)?"(?:event_id|seq)" = (?:\?|\$\d+)/.test(normalized)
        ? "transcript-full-hydration"
        : null;
    },
  );
}

function isWholeSessionStoreProjection(normalizedSql: string): boolean {
  const source = ' from "session_nodes" order by "session_key"';
  if (!normalizedSql.startsWith("select ") || !normalizedSql.endsWith(source)) {
    return false;
  }
  const selection = normalizedSql.slice("select ".length, -source.length);
  return (
    selection === "*" ||
    ['"current_session_id"', '"entry_json"', '"session_key"', '"updated_at"'].every((column) =>
      selection.includes(column),
    )
  );
}

test.each([{ color: "purple" }, { label: "Renamed" }, { label: " Taken " }])(
  "sessions.patch %j avoids transcript-worker startup, unrelated hydration, and host ACP reads",
  async (patch) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      await captureRuntimeConfigAsyncReader()();
      const targetKey = "agent:main:single-patch-target";
      const snapshots = {
        skillsSnapshot: { prompt: "synthetic skill instructions ".repeat(1_000), skills: [] },
        systemPromptReport: promptReport(1, 30_000, 30_000),
      };
      await seedSession(targetKey, "session-single-patch-target", { updatedAt: 1, ...snapshots });
      await upsertAcpSessionMeta({
        cfg: {},
        agentId: "main",
        sessionKey: targetKey,
        mutate: () => ({
          backend: "acpx",
          agent: "main",
          runtimeSessionName: "single-patch-target",
          mode: "persistent",
          state: "idle",
          lastActivityAt: 1,
        }),
      });
      for (let index = 0; index < 20; index += 1) {
        const id = `single-patch-unrelated-${index}`;
        await seedSession(`agent:main:${id}`, `session-${id}`, {
          updatedAt: index + 2,
          ...(index === 0 ? { label: "Taken" } : {}),
        });
      }

      await rotateDatabaseWorkers(historyLane);
      const historyWorkers = historyLane.pool.getSnapshot();
      expect(historyWorkers.workers).toBe(0);
      const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
      const statements = trackReads(database);
      const respond = vi.fn();
      const hostSql = observeHostDataSql();
      const thinkingReads = vi.spyOn(thinking, "resolveThinkingProfile");
      try {
        await sessionMutationHandlers["sessions.patch"]!({
          req: { type: "req", id: "patch-session", method: "sessions.patch" },
          params: { key: targetKey, ...patch },
          respond,
          context: createSessionMutationContext({
            agents: { defaults: { model: { primary: "openai/gpt-6-astra" } } },
          }),
          client: humanClient(),
        } as never);
        expect(historyLane.pool.getSnapshot().workersCreated).toBe(historyWorkers.workersCreated);
        expect(thinkingReads.mock.calls.length).toBe(0);
      } finally {
        thinkingReads.mockRestore();
        hostSql.restore();
        statements.restore();
      }

      const labelConflict = patch.label?.trim() === "Taken";
      expect(respond.mock.calls[0]?.[0]).toBe(!labelConflict);
      expect(statements.counts["whole-store-projection"]).toBe(0);
      expect(hostSql.queries.filter((sql) => /\bacp_sessions\b/i.test(sql))).toEqual([]);
      const target = loadSessionEntry(sessionScope(targetKey));
      expect(target).toMatchObject(snapshots);
      if (labelConflict) {
        expect(respond.mock.calls[0]?.[2]).toHaveProperty("message", "label already in use: Taken");
        expect(target?.label).toBeUndefined();
      } else {
        const receipt = respond.mock.calls[0]?.[1];
        expect(receipt.entry).not.toHaveProperty("skillsSnapshot");
        expect(receipt.entry).not.toHaveProperty("systemPromptReport");
        expect(respond.mock.calls[0]?.[1]).toMatchObject({
          resolved: { runtimeSelectionLocked: true, agentRuntime: { id: "acpx" } },
        });
        expect(target).toHaveProperty("label" in patch ? "label" : "color");
      }
      expect(
        loadSessionEntry(sessionScope("agent:main:single-patch-unrelated-0")),
      ).not.toHaveProperty("color");
    });
  },
);

test("sessions.patch archives sibling workers in one additional transaction", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    await captureRuntimeConfigAsyncReader()();
    const key = "agent:main:archive-parent";
    await seedSession(key, "parent", { updatedAt: 1 });
    const siblings = Array.from({ length: 8 }, (_, index) => "agent:main:subagent:child-" + index);
    const pinned = "agent:main:subagent:pinned";
    for (const child of [...siblings, pinned]) {
      await seedSession(child, child, {
        spawnedBy: key,
        updatedAt: 2,
        ...(child === pinned ? { pinnedAt: 1 } : {}),
      });
    }
    const activity = new Map(
      siblings.map((child) => [child, loadSessionEntry(sessionScope(child))!.updatedAt]),
    );
    let commits = 0;
    using _ = probe.admission(admission, (request, grant, callback) => {
      callback(request, () => {
        const granted = grant();
        if (granted && request.stage === "commit") {
          commits++;
        }
        return granted;
      });
    });
    const respond = vi.fn();
    const method = "sessions.patch";
    await sessionMutationHandlers[method]!({
      req: { type: "req", id: "archive-parent", method },
      params: { key, archived: true, expectedSessionId: "parent" },
      isWebchatConnect: () => false,
      respond,
      context: createSessionMutationContext(),
      client: humanClient(),
    });
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    for (const child of siblings) {
      expect(loadSessionEntry(sessionScope(child))).toMatchObject({
        archivedAt: expect.any(Number),
        updatedAt: activity.get(child),
      });
    }
    expect(loadSessionEntry(sessionScope(pinned))?.archivedAt).toBeUndefined();
    expect(commits).toBe(2);
  });
});

test("rechecks a changed pin before archiving the other siblings", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    await captureRuntimeConfigAsyncReader()();
    const parent = "agent:main:archived";
    const child = "agent:main:subagent:finished";
    const pinned = "agent:main:subagent:new-pin";
    await seedSession(parent, "parent", { archivedAt: 1 });
    for (const key of [child, pinned]) {
      await seedSession(key, key, { spawnedBy: parent });
    }
    let changed = false;
    const unregister = registerSessionMaintenancePreserveKeysProvider(async () => {
      const fresh = changed;
      return {
        capture: () => (fresh ? [pinned] : []),
        refreshCandidates(keys) {
          if (!fresh && changed) {
            throw new SqliteSessionMutationConflictError("personal session pins changed");
          }
          changed ||= keys.includes(pinned);
          return fresh ? [pinned] : [];
        },
        dispose() {},
      };
    });
    try {
      await archiveSubagentDescendants({ cfg: {}, root: sessionScope(parent) });
      expect(loadSessionEntry(sessionScope(child))?.archivedAt).toEqual(expect.any(Number));
      expect(loadSessionEntry(sessionScope(pinned))?.archivedAt).toBeUndefined();
    } finally {
      unregister();
    }
  });
});

test("sessions.patchMany archives 30 human sessions without transcript hydration", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    await captureRuntimeConfigAsyncReader()();
    const targets = Array.from({ length: 30 }, (_, index) => ({
      key: `agent:main:archive-perf-${index}`,
      expectedSessionId: `session-archive-perf-${index}`,
    }));
    const scopeFor = (target: (typeof targets)[number]) => ({
      agentId: "main",
      sessionId: target.expectedSessionId,
      sessionKey: target.key,
    });
    for (const [index, target] of targets.entries()) {
      const scope = scopeFor(target);
      await seedSession(target.key, target.expectedSessionId, { updatedAt: index + 1 });
      const root = await appendTranscriptMessage(scope, {
        message: { role: "user", content: `history root ${index}`, timestamp: 1 },
        now: 1,
      });
      await appendTranscriptMessage(scope, {
        message: { role: "assistant", content: `history tail ${index}`, timestamp: 2 },
        now: 2,
        parentId: root.messageId,
      });
    }

    const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
    const statements = trackReads(database);
    loadTranscriptEventsSync(scopeFor(targets[0]!));
    expect(statements.counts["transcript-full-hydration"]).toBe(1);
    statements.counts["transcript-full-hydration"] = 0;
    const originalExec = database.db.exec.bind(database.db);
    const hostTransactions: string[] = [];
    const workerGrants: string[] = [];
    const admissionSpy = probe.admission(admission, (request, grant, callback) => {
      callback(request, () => {
        const granted = grant();
        if (granted && (request.stage === "transaction" || request.stage === "commit")) {
          workerGrants.push(request.stage);
        }
        return granted;
      });
    });
    const execSpy = vi.spyOn(database.db, "exec").mockImplementation((sql) => {
      const normalized = sql.trim().toUpperCase();
      if (["BEGIN IMMEDIATE", "COMMIT"].includes(normalized)) {
        hostTransactions.push(normalized);
      }
      return originalExec(sql);
    });
    const targetKeys = new Set(targets.map(({ key }) => key));
    const publications = new Map<string, number>();
    const unsubscribe = sessionChanges.subscribe((change) => {
      if ("sessionKey" in change && targetKeys.has(change.sessionKey)) {
        publications.set(change.sessionKey, (publications.get(change.sessionKey) ?? 0) + 1);
      }
    });
    try {
      const respond = vi.fn();
      await sessionMutationHandlers["sessions.patchMany"]!({
        req: { type: "req", id: "archive-sessions", method: "sessions.patchMany" },
        params: { targets, patch: { archived: true } },
        respond,
        context: createSessionMutationContext({}, undefined, {
          list: async () => [],
          getDefaultAgentId: () => "main",
          updateWithPrecondition: async () => {
            throw new Error("No cron jobs should be updated");
          },
        }),
        client: humanClient(),
      } as never);
      const outcomes = targets.map(({ key }) => ({ ok: true, key }));
      expect(respond).toHaveBeenCalledWith(
        true,
        { outcomes, automationPause: { status: "completed", paused: 0 } },
        undefined,
      );
      expect(statements.counts).toEqual({
        "whole-store-projection": 0,
        "transcript-full-hydration": 0,
      });
      expect(hostTransactions).toEqual([]);
      expect(workerGrants).toEqual(["transaction", "commit"]);
      expect(publications).toEqual(new Map(targets.map(({ key }) => [key, 1])));
    } finally {
      unsubscribe();
      admissionSpy.mockRestore();
      execSpy.mockRestore();
      statements.restore();
    }
    for (const target of targets) {
      const scope = scopeFor(target);
      expect(loadSessionEntry(sessionScope(target.key))).toMatchObject({
        archivedAt: expect.any(Number),
        archivedBy,
      });
      expect(await loadTranscriptEvents(scope)).not.toContainEqual(
        expect.objectContaining({
          message: expect.objectContaining({ customType: "openclaw.system-note" }),
        }),
      );
    }
  });
});

test("sessions.patchMany batches nested sidebar tree archive by depth and archives subagents in one pass", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    await captureRuntimeConfigAsyncReader()();
    const parents = Array.from({ length: 3 }, (_, index) => ({
      key: `agent:main:tree-parent-${index}`,
      sessionId: `session-tree-parent-${index}`,
    }));
    const children = parents.flatMap((parent, pIdx) =>
      Array.from({ length: 3 }, (_, cIdx) => ({
        key: `agent:main:tree-child-${pIdx}-${cIdx}`,
        sessionId: `session-tree-child-${pIdx}-${cIdx}`,
        parent,
      })),
    );
    const subagents = parents.map((parent, index) => ({
      key: `agent:main:subagent:tree-worker-${index}`,
      sessionId: `session-tree-worker-${index}`,
      parentKey: parent.key,
    }));
    for (const [index, parent] of parents.entries()) {
      await seedSession(parent.key, parent.sessionId, { updatedAt: index + 1 });
    }
    for (const [index, child] of children.entries()) {
      await seedSession(child.key, child.sessionId, {
        updatedAt: index + 10,
        parentSessionKey: child.parent.key,
        $sidebarParentKey: child.parent.key,
      });
    }
    for (const [index, worker] of subagents.entries()) {
      await seedSession(worker.key, worker.sessionId, {
        updatedAt: index + 30,
        spawnedBy: worker.parentKey,
      });
    }

    let commits = 0;
    using _ = probe.admission(admission, (request, grant, callback) => {
      callback(request, () => {
        const granted = grant();
        if (granted && request.stage === "commit") {
          commits++;
        }
        return granted;
      });
    });

    const targets = [
      ...children.map((child) => treeChildTarget(child, child.parent)),
      ...parents.map(treeRootTarget),
    ];

    const respond = vi.fn();
    await sessionMutationHandlers["sessions.patchMany"]!({
      req: { type: "req", id: "archive-tree-batch", method: "sessions.patchMany" },
      params: { targets, patch: { archived: true } },
      respond,
      context: createSessionMutationContext(),
      client: humanClient(),
    } as never);

    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(respond.mock.calls[0]?.[1].outcomes).toEqual(
      targets.map(({ key }) => ({ ok: true, key })),
    );
    expect(commits).toBe(3);
    for (const item of [...children, ...parents, ...subagents]) {
      expect(loadSessionEntry(sessionScope(item.key))?.archivedAt).toEqual(expect.any(Number));
    }
  });
});

test("sessions.patchMany isolates a late tree-ancestor conflict and archives the healthy sibling", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    await captureRuntimeConfigAsyncReader()();
    const parentA = { key: "agent:main:iso-parent-a", sessionId: "session-iso-parent-a" };
    const parentB = { key: "agent:main:iso-parent-b", sessionId: "session-iso-parent-b" };
    const childA = { key: "agent:main:iso-child-a", sessionId: "session-iso-child-a" };
    const childB = { key: "agent:main:iso-child-b", sessionId: "session-iso-child-b" };
    await seedSession(parentA.key, parentA.sessionId, { updatedAt: 1 });
    await seedSession(parentB.key, parentB.sessionId, { updatedAt: 2 });
    await seedSession(childA.key, childA.sessionId, {
      updatedAt: 3,
      parentSessionKey: parentA.key,
      $sidebarParentKey: parentA.key,
    });
    await seedSession(childB.key, childB.sessionId, {
      updatedAt: 4,
      parentSessionKey: parentB.key,
      $sidebarParentKey: parentB.key,
    });

    let mutated = false;
    const originalProject = patchProjection.projectSessionsPatchEntry;
    using _ = vi
      .spyOn(patchProjection, "projectSessionsPatchEntry")
      .mockImplementation((params) => {
        if (!mutated && params.storeKey === childB.key) {
          mutated = true;
          replaceSessionEntrySync(sessionScope(parentA.key), {
            ...loadSessionEntry(sessionScope(parentA.key))!,
            archivedAt: 99,
          });
        }
        return originalProject(params);
      });

    const targets = [treeChildTarget(childA, parentA), treeChildTarget(childB, parentB)];

    const respond = vi.fn();
    await sessionMutationHandlers["sessions.patchMany"]!({
      req: { type: "req", id: "archive-tree-isolate", method: "sessions.patchMany" },
      params: { targets, patch: { archived: true } },
      respond,
      context: createSessionMutationContext(),
      client: humanClient(),
    } as never);

    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(respond.mock.calls[0]?.[1].outcomes).toMatchObject([
      { key: childA.key, ok: false },
      { key: childB.key, ok: true },
    ]);
    expect(loadSessionEntry(sessionScope(childA.key))?.archivedAt).toBeUndefined();
    expect(loadSessionEntry(sessionScope(childB.key))?.archivedAt).toEqual(expect.any(Number));
  });
});

test("sessions.patchMany isolates a late placement refusal in the root wave of a tree archive", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    await captureRuntimeConfigAsyncReader()();
    const rootA = { key: "agent:main:root-wave-a", sessionId: "session-root-wave-a" };
    const rootB = { key: "agent:main:root-wave-b", sessionId: "session-root-wave-b" };
    const childA = { key: "agent:main:root-wave-child-a", sessionId: "session-root-wave-child-a" };
    await seedSession(rootA.key, rootA.sessionId, { updatedAt: 1 });
    await seedSession(rootB.key, rootB.sessionId, { updatedAt: 2 });
    await seedSession(childA.key, childA.sessionId, {
      updatedAt: 3,
      parentSessionKey: rootA.key,
      $sidebarParentKey: rootA.key,
    });

    const placements = new Map<string, WorkerSessionPlacementRecord>();
    let commitStageCount = 0;
    using _ = probe.admission(admission, (request, grant, callback) => {
      if (request.stage === "commit" && ++commitStageCount === 2) {
        placements.set(rootA.sessionId, {
          sessionId: rootA.sessionId,
          agentId: "main",
          sessionKey: rootA.key,
          state: "requested",
          generation: 1,
          executionMode: "worker-turn",
          turnClaim: null,
          createdAtMs: 1,
          updatedAtMs: 1,
          stateChangedAtMs: 1,
          environmentId: null,
          activeOwnerEpoch: null,
          workspaceBaseManifestRef: null,
          remoteWorkspaceDir: null,
          workerBundleHash: null,
          lastTranscriptAckCursor: null,
          lastLiveEventAckCursor: null,
          terminalReason: null,
          terminalAtMs: null,
          recoveryError: null,
        });
      }
      callback(request, grant);
    });

    const context = {
      ...createSessionMutationContext(),
      workerSessionPlacementService: {
        getMany: (sessionIds: readonly string[]) => {
          const found = new Map<string, WorkerSessionPlacementRecord>();
          for (const sessionId of sessionIds) {
            const record = placements.get(sessionId);
            if (record) {
              found.set(sessionId, record);
            }
          }
          return found;
        },
        getManyAsync: async (sessionIds: readonly string[]) => {
          const found = new Map<string, WorkerSessionPlacementRecord>();
          for (const sessionId of sessionIds) {
            const record = placements.get(sessionId);
            if (record) {
              found.set(sessionId, record);
            }
          }
          return found;
        },
      },
    };

    const respond = vi.fn();
    await sessionMutationHandlers["sessions.patchMany"]!({
      req: { type: "req", id: "archive-root-wave-isolate", method: "sessions.patchMany" },
      params: {
        targets: [treeChildTarget(childA, rootA), treeRootTarget(rootA), treeRootTarget(rootB)],
        patch: { archived: true },
      },
      respond,
      context,
      client: humanClient(),
    } as never);

    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(respond.mock.calls[0]?.[1].outcomes).toMatchObject([
      { key: childA.key, ok: true },
      { key: rootA.key, ok: false },
      { key: rootB.key, ok: true },
    ]);
    expect(loadSessionEntry(sessionScope(childA.key))?.archivedAt).toEqual(expect.any(Number));
    expect(loadSessionEntry(sessionScope(rootA.key))?.archivedAt).toBeUndefined();
    expect(loadSessionEntry(sessionScope(rootB.key))?.archivedAt).toEqual(expect.any(Number));
  });
});

test("sessions.patchMany reconciles committed tree waves and avoids retry on outcome-unknown", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    await captureRuntimeConfigAsyncReader()();
    const parentA = { key: "agent:main:unk-parent-a", sessionId: "session-unk-parent-a" };
    const parentB = { key: "agent:main:unk-parent-b", sessionId: "session-unk-parent-b" };
    const childA = { key: "agent:main:unk-child-a", sessionId: "session-unk-child-a" };
    const childB = { key: "agent:main:unk-child-b", sessionId: "session-unk-child-b" };
    const subagentA = {
      key: "agent:main:subagent:unk-child-a",
      sessionId: "session-unk-subagent-a",
    };
    await seedSession(parentA.key, parentA.sessionId, { updatedAt: 1 });
    await seedSession(parentB.key, parentB.sessionId, { updatedAt: 2 });
    await seedSession(childA.key, childA.sessionId, {
      updatedAt: 3,
      parentSessionKey: parentA.key,
      $sidebarParentKey: parentA.key,
    });
    await seedSession(childB.key, childB.sessionId, {
      updatedAt: 4,
      parentSessionKey: parentB.key,
      $sidebarParentKey: parentB.key,
    });
    await seedSession(subagentA.key, subagentA.sessionId, {
      updatedAt: 5,
      spawnedBy: childA.key,
    });

    const originalApply = replacementProjection.applySessionEntryCanonicalReplacements;
    let committedAttempts = 0;
    {
      using _ = vi
        .spyOn(replacementProjection, "applySessionEntryCanonicalReplacements")
        .mockImplementation(async (params) => {
          committedAttempts++;
          await originalApply({
            ...params,
            onLifecycleCommitted: undefined,
            onCommittedEntries: undefined,
            afterCommitted: undefined,
          });
          throw new SqliteWorkerError("Accepted write outcome is unknown", "outcome-unknown");
        });

      const respond = vi.fn();
      await sessionMutationHandlers["sessions.patchMany"]!({
        req: { type: "req", id: "archive-tree-committed-unknown", method: "sessions.patchMany" },
        params: {
          targets: [treeChildTarget(childA, parentA), treeChildTarget(childB, parentB)],
          patch: { archived: true },
        },
        respond,
        context: createSessionMutationContext(),
        client: humanClient(),
      } as never);

      expect(committedAttempts).toBe(1);
      expect(respond.mock.calls[0]?.[0]).toBe(true);
      expect(respond.mock.calls[0]?.[1].outcomes).toMatchObject([
        { key: childA.key, ok: true },
        { key: childB.key, ok: true },
      ]);
      expect(loadSessionEntry(sessionScope(childA.key))?.archivedAt).toEqual(expect.any(Number));
      expect(loadSessionEntry(sessionScope(childB.key))?.archivedAt).toEqual(expect.any(Number));
      expect(loadSessionEntry(sessionScope(subagentA.key))?.archivedAt).toEqual(expect.any(Number));
    }

    const parentC = { key: "agent:main:unk-parent-c", sessionId: "session-unk-parent-c" };
    const parentD = { key: "agent:main:unk-parent-d", sessionId: "session-unk-parent-d" };
    const childC = { key: "agent:main:unk-child-c", sessionId: "session-unk-child-c" };
    const childD = { key: "agent:main:unk-child-d", sessionId: "session-unk-child-d" };
    await seedSession(parentC.key, parentC.sessionId, { updatedAt: 6 });
    await seedSession(parentD.key, parentD.sessionId, { updatedAt: 7 });
    await seedSession(childC.key, childC.sessionId, {
      updatedAt: 8,
      parentSessionKey: parentC.key,
      $sidebarParentKey: parentC.key,
    });
    await seedSession(childD.key, childD.sessionId, {
      updatedAt: 9,
      parentSessionKey: parentD.key,
      $sidebarParentKey: parentD.key,
    });

    let uncommittedAttempts = 0;
    using _ = vi
      .spyOn(replacementProjection, "applySessionEntryCanonicalReplacements")
      .mockImplementation(async (params) => {
        uncommittedAttempts++;
        params.assertCommitAllowed?.();
        throw new SqliteWorkerError("Accepted write outcome is unknown", "outcome-unknown");
      });

    const respondUncommitted = vi.fn();
    await sessionMutationHandlers["sessions.patchMany"]!({
      req: { type: "req", id: "archive-tree-uncommitted-unknown", method: "sessions.patchMany" },
      params: {
        targets: [treeChildTarget(childC, parentC), treeChildTarget(childD, parentD)],
        patch: { archived: true },
      },
      respond: respondUncommitted,
      context: createSessionMutationContext(),
      client: humanClient(),
    } as never);

    expect(uncommittedAttempts).toBe(1);
    expect(respondUncommitted.mock.calls[0]?.[0]).toBe(true);
    expect(respondUncommitted.mock.calls[0]?.[1].outcomes).toMatchObject([
      {
        key: childC.key,
        ok: false,
        error: { code: "UNAVAILABLE", retryable: false },
      },
      {
        key: childD.key,
        ok: false,
        error: { code: "UNAVAILABLE", retryable: false },
      },
    ]);
  });
});

test("archiveSubagentDescendants keeps archiving healthy stores when another store read fails", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    await captureRuntimeConfigAsyncReader()();
    const cfg = {
      agents: {
        ownership: "explicit" as const,
        entries: { main: {}, other: {} },
      },
    };
    const rootMain = "agent:main:iso-sub-root";
    const childMain = "agent:main:subagent:iso-sub-child";
    const rootOther = "agent:other:iso-sub-root";
    await seedSession(rootMain, "root-main", { archivedAt: 1 });
    await seedSession(childMain, "child-main", { spawnedBy: rootMain, updatedAt: 2 });
    await upsertSessionEntryCore(
      { agentId: "other", sessionKey: rootOther },
      { sessionId: "root-other", archivedAt: 1 },
    );

    const originalList = childEntriesRead.listSessionChildEntriesReadOnly;
    using _ = vi
      .spyOn(childEntriesRead, "listSessionChildEntriesReadOnly")
      .mockImplementation(async (scope, parentKeys) => {
        if (scope.agentId === "other") {
          throw new Error("other store unavailable");
        }
        return originalList(scope, parentKeys);
      });

    const reported: Array<{ agentId: string; stage: string }> = [];
    await archiveSubagentDescendants({
      cfg,
      roots: [
        { agentId: "main", sessionKey: rootMain },
        { agentId: "other", sessionKey: rootOther },
      ],
      onError: (_error, scope) => {
        reported.push({ agentId: scope.store.agentId, stage: scope.stage });
      },
    });

    expect(reported).toEqual([
      { agentId: "other", stage: "read" },
      { agentId: "other", stage: "read" },
    ]);
    expect(loadSessionEntry(sessionScope(childMain))?.archivedAt).toEqual(expect.any(Number));
  });
});

test("prepareSessionEntrySourceAssertions keeps unreadable store errors local to the affected target", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    await captureRuntimeConfigAsyncReader()();
    const healthyKey = "agent:main:source-iso-healthy";
    await seedSession(healthyKey, "healthy-sid", { updatedAt: 1 });
    const healthyEntry = loadSessionEntry(sessionScope(healthyKey))!;
    const database = openOpenClawAgentDatabase({ agentId: "main" });
    const results = await prepareSessionEntrySourceAssertions([
      {
        scope: {
          agentId: "other",
          sessionKey: "agent:other:missing",
          storePath: "\0invalid-store-path",
        },
        readSource: {
          agentId: "other",
          path: "\0invalid-store-path",
          databaseIdentity: "missing",
        },
        expected: undefined,
        fields: ["sessionId"],
        assertCurrent() {},
        refuse() {
          throw new Error("refused");
        },
      },
      {
        scope: { agentId: "main", sessionKey: healthyKey, storePath: database.path },
        expected: healthyEntry,
        fields: ["sessionId"],
        assertCurrent() {},
        refuse() {
          throw new Error("refused");
        },
      },
    ]);
    try {
      expect(results[0]?.ok).toBe(false);
      expect(results[1]?.ok).toBe(true);
    } finally {
      for (const result of results) {
        if (result.ok) {
          await result.value.release?.();
        }
      }
    }
  });
});
