import "../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../config/config.js";
import {
  loadExactSessionEntry,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { withTranscriptDatabase } from "../config/sessions/session-transcript-fixture.test-support.js";
import {
  historyLane,
  sessionStoreLane,
} from "../config/sessions/session-transcript-worker-resources.js";
import { hasSqliteDatabaseSchemaAdmissionForPath } from "../infra/sqlite-database-admission.js";
import { DEFAULT_WORKER_PENDING_TASKS } from "../infra/worker-task-capacity.js";
import { hasOpenClawAgentDatabaseAsyncResources } from "../state/openclaw-agent-db-resources.js";
import {
  closeOpenClawAgentDatabaseByPathAsync as closeDatabase,
  openOpenClawAgentDatabase as openDatabase,
} from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareGitHubPublicationSession } from "./github-publication-availability.js";
import { prepareChatAbortSessionSnapshot } from "./server-methods/chat-aborted-partial.js";
import { createSessionLifecyclePersistenceOwner } from "./session-lifecycle-persistence-owner.js";
import { fillSessionStoreQueue } from "./session-read-capacity.test-support.js";
import { retainGatewaySessionEntryReadOnly as retainRead } from "./session-utils-read-lifetime.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

it.each(["alias replacement", "cold-store close", "same-file reopen"] as const)(
  "rejects a retained metadata read after %s",
  async (change) => {
    await withOpenClawTestState({ label: "metadata-read-owner" }, async (state) => {
      const originalDirectory = state.statePath("original");
      const replacementDirectory = state.statePath("replacement");
      const aliasDirectory = state.statePath("selected");
      const original = state.statePath("original", "catalog.sqlite");
      const replacement = state.statePath("replacement", "catalog.sqlite");
      const alias = state.statePath("selected", "catalog.sqlite");
      const sessionKey = "agent:main:saved";
      const entry = { sessionId: "same", lifecycleRevision: "same", updatedAt: 1 };
      for (const storePath of [original, replacement]) {
        await upsertSessionEntryCore({ agentId: "main", storePath, sessionKey }, entry);
        await closeDatabase(storePath);
        openDatabase({ agentId: "main", path: storePath });
      }
      fs.symlinkSync(originalDirectory, aliasDirectory, "junction");
      const config = {
        agents: { entries: { main: { workspace: state.workspaceDir } } },
        session: { store: alias },
      };
      await state.writeConfig(config);
      setRuntimeConfigSnapshot(config);
      if (change === "cold-store close") {
        await closeDatabase(original);
      } else if (change === "same-file reopen") {
        openDatabase({ agentId: "main", path: alias });
      }
      const read = await retainRead(sessionKey, "main");
      try {
        expect(read.entry?.sessionId).toBe("same");
        expect(read.isCurrentAtResponse()).toBe(true);
        if (change === "alias replacement") {
          fs.rmSync(aliasDirectory, { recursive: true });
          fs.symlinkSync(replacementDirectory, aliasDirectory, "junction");
        } else {
          await closeDatabase(read.readSource!.path);
          if (change === "same-file reopen") {
            const successor = await retainRead(sessionKey, "main");
            expect(successor.isCurrentAtResponse()).toBe(true);
            successor.release();
          }
        }
        expect(read.isCurrentAtResponse()).toBe(false);
      } finally {
        read.release();
      }
      expect(read.isCurrent()).toBe(false);
      await closeDatabase(read.readSource!.path);
      expect(hasOpenClawAgentDatabaseAsyncResources()).toBe(false);
    });
  },
);

it("keeps retired-owner discovery on ordinary reads even for a requested point read", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {}, research: {} } } };
    setRuntimeConfigSnapshot(cfg);
    using reads = vi.spyOn(sessionStoreLane.pool, "run");
    const target = await loadGatewaySessionEntryReadOnlyInWorker({
      cfg,
      key: "agent:retired:previous",
      pointRead: true,
      reuseAdmittedStore: true,
    });
    expect(target.entry).toBeUndefined();
    expect(reads).toHaveBeenCalled();
    expect(reads.mock.calls.some(([, options]) => options.pointRead)).toBe(false);
  }));

it("leaves a recovery snapshot on ordinary admission", () =>
  withTranscriptDatabase("retry", async ({ scope }) => {
    const cfg = {};
    setRuntimeConfigSnapshot(cfg);
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    using reads = vi.spyOn(sessionStoreLane.pool, "run");
    const snapshot = await prepareChatAbortSessionSnapshot({
      cfg,
      key: scope.sessionKey,
      agentId: scope.agentId,
    });
    expect(snapshot).toMatchObject({ ok: true, value: { entry: { sessionId: scope.sessionId } } });
    expect(reads).toHaveBeenCalled();
    expect(reads.mock.calls.some(([, options]) => options.pointRead)).toBe(false);
  }));

it.for(["sessions", "receipts"] as const)(
  "saves only the stopped chat in order while the %s pool is full",
  (kind, test) =>
    withTranscriptDatabase("busy-start", async ({ database, scope }) => {
      setRuntimeConfigSnapshot({});
      const target = { agentId: scope.agentId, sessionKey: scope.sessionKey };
      const sessionId = scope.sessionId;
      const runId = "busy-start-run";
      replaceSessionEntrySync(target, {
        sessionId,
        updatedAt: 1,
        startedAt: 1,
        lifecycleRunId: "previous",
        queueOrder: ["previous"],
      });
      const other = { agentId: "main", sessionKey: "agent:main:other" };
      replaceSessionEntrySync(other, {
        sessionId: "other",
        updatedAt: 1,
        startedAt: 1,
        lifecycleRunId: "other",
        queueOrder: ["other"],
      });
      if (kind === "receipts") {
        expect(hasSqliteDatabaseSchemaAdmissionForPath(database.path)).toBe(true);
      }
      const owner = createSessionLifecyclePersistenceOwner();
      await using queue = fillSessionStoreQueue(
        kind === "sessions" ? sessionStoreLane : historyLane,
      );
      const previous = owner.observe({
        ...target,
        event: {
          sessionId,
          runId: "previous",
          seq: 1,
          stream: "lifecycle",
          ts: 50,
          data: { phase: "end", startedAt: 1, endedAt: 50 },
        },
      });
      let unrelated: Promise<void> | undefined;
      try {
        expect(
          await withinTest(
            Promise.race([queue.blocked.then(() => "blocked"), previous.then(() => "saved")]),
            test.signal,
          ),
        ).toBe("blocked");
        unrelated = owner.observe({
          ...other,
          event: {
            sessionId: "other",
            runId: "other",
            seq: 1,
            stream: "lifecycle",
            ts: 80,
            data: { phase: "end", startedAt: 1, endedAt: 80, aborted: true, stopReason: "timeout" },
          },
        });
        const start = owner.persist({
          ...target,
          event: { sessionId, runId, ts: 100, data: { phase: "start", startedAt: 100 } },
        });
        const stopped = owner.observe({
          ...target,
          stopRequested: true,
          event: {
            sessionId,
            runId,
            seq: 2,
            stream: "lifecycle",
            ts: 200,
            data: { phase: "end", status: "cancelled", aborted: true, endedAt: 200 },
          },
        });
        await withinTest(Promise.all([previous, start, stopped]), test.signal);
        expect(loadExactSessionEntry(target)?.entry).toMatchObject({
          startedAt: 100,
          endedAt: 200,
          status: "killed",
          lastRunId: runId,
        });
        expect(loadExactSessionEntry(target)?.entry.queueOrder).toBeUndefined();
        expect(loadExactSessionEntry(other)?.entry.lifecycleRunId).toBe("other");
        expect(queue.pool.getSnapshot().pendingTasks).toBe(128);
      } finally {
        queue.release();
        await Promise.allSettled([previous, unrelated, owner.drain()]);
      }
      await unrelated;
      expect(loadExactSessionEntry(other)?.entry.lastRunId).toBe("other");
    }),
);

it.for([
  {
    reader: "stopped partial reply",
    read: async (key: string) => {
      const snapshot = await prepareChatAbortSessionSnapshot({
        cfg: getRuntimeConfig(),
        key,
        pointRead: true,
      });
      if (!snapshot.ok) {
        throw snapshot.error;
      }
      return snapshot.value.entry?.sessionId;
    },
  },
  {
    reader: "retained session entry",
    read: async (key: string) => {
      const selected = await retainRead(key, "main");
      selected.release();
      return selected.entry?.sessionId;
    },
  },
  {
    reader: "GitHub publication session",
    read: async (key: string) => {
      using selected = await prepareGitHubPublicationSession(key, { agentId: "main" });
      return selected.readCurrent().entry?.sessionId;
    },
  },
])(
  "finishes a $reader read while bulk reads fill the session store pool",
  async ({ read }, { signal }) => {
    await withOpenClawTestState({ label: "point-read-under-load" }, async (state) => {
      const storePath = state.statePath("sessions", "catalog.sqlite");
      const sessionKey = "agent:main:under-load";
      await upsertSessionEntryCore(
        { agentId: "main", storePath, sessionKey },
        { sessionId: "under-load", updatedAt: 1 },
      );
      await closeDatabase(storePath);
      const config = {
        agents: { entries: { main: { workspace: state.workspaceDir } } },
        session: { store: storePath },
      };
      await state.writeConfig(config);
      setRuntimeConfigSnapshot(config);
      const held = createDeferred<never>();
      const bulk = Array.from({ length: DEFAULT_WORKER_PENDING_TASKS }, () =>
        sessionStoreLane.pool.run(() => held.promise, { diagnosticOperation: "synthetic-bulk" }),
      );
      const run = vi.spyOn(sessionStoreLane.pool, "run");
      try {
        await expect(withinTest(read(sessionKey), signal)).resolves.toBe("under-load");
        expect(run).toHaveBeenCalled();
        expect(run.mock.calls.filter(([, options]) => !options.pointRead)).toEqual([]);
      } finally {
        run.mockRestore();
        held.reject(new Error("synthetic bulk released"));
        await Promise.allSettled(bulk);
      }
    });
  },
);
