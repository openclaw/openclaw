import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, aroundEach, describe, expect, it, vi } from "vitest";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { loadSessionEntry, replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { resolveSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as workerRequests from "../infra/worker-request-diagnostics.js";
import {
  createAgentDatabaseInspectionRefusal,
  preparePendingAgentDatabase,
  recordAgentDatabaseAdmissions,
  type AgentDatabaseAdmissionRefusal,
} from "../state/agent-database-admission.js";
import { reconstructAgentDeletionJournal } from "../state/agent-deletion-journal-recovery.js";
import { withAgentDatabaseCloseFence } from "../state/openclaw-agent-db-resources.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { beginAgentDeletionJournal } from "../test-utils/agent-deletion-journal.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import type { OpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { makeCronJob } from "./delivery.test-helpers.js";
import { runSessionRegistryMaintenance } from "./session-registry-maintenance.js";
import * as cronStore from "./store.js";
import * as cronReadStore from "./store/read-only.js";

const DAY_MS = 24 * 60 * 60_000;
let state: OpenClawTestState;
const maintain = (apply = true, cronStorePath = state.statePath("cron/jobs.json")) =>
  runSessionRegistryMaintenance({ apply, cronStorePath });
async function configure(config: OpenClawConfig) {
  await state.writeConfig(config);
  setRuntimeConfigSnapshot(config);
}

async function writeStaleCronSession(
  agentId: string,
  storePath = path.join(state.sessionsDir(agentId), "sessions.json"),
) {
  const sessionKey = `agent:${agentId}:cron:done-job:run:old-run`;
  const scope = { sessionKey, storePath };
  await replaceSessionEntry(scope, {
    sessionId: `${agentId}-old-run`,
    updatedAt: Date.now() - 8 * DAY_MS,
  });
  return scope;
}

describe("runSessionRegistryMaintenance", () => {
  aroundEach((run) =>
    withOpenClawTestState(
      { layout: "state-only", label: "session-registry-maintenance" },
      async (fixture) => {
        state = fixture;
        setRuntimeConfigSnapshot({});
        await run();
      },
    ),
  );
  afterEach(() => vi.restoreAllMocks());

  it("skips the sweep instead of pruning when the cron store is unreadable", async () => {
    const stale = await writeStaleCronSession("main");
    vi.spyOn(cronReadStore, "loadCronJobsStoreWithConfigJobsReadOnly").mockRejectedValue(
      new Error("cron store load unavailable"),
    );

    const summary = await maintain();

    expect(summary.skippedReason).toContain("cron store unreadable");
    expect(summary.pruned).toBe(0);
    expect(loadSessionEntry(stale)).toBeDefined();
  });

  it("keeps expired cron run sessions when cron.sessionRetention disables pruning", async () => {
    await configure({ cron: { sessionRetention: false } });
    const stale = await writeStaleCronSession("main");

    const summary = await maintain();

    expect(summary.pruned).toBe(0);
    expect(loadSessionEntry(stale)).toBeDefined();
  });

  it("respects the 7-day registry backstop when cron.sessionRetention is shorter", async () => {
    await configure({ cron: { sessionRetention: "1h" } });
    const run = {
      storePath: path.join(state.sessionsDir("main"), "sessions.json"),
      sessionKey: "agent:main:cron:done-job:run:media-run",
    };
    await replaceSessionEntry(run, {
      sessionId: "media-run",
      updatedAt: Date.now() - 2 * 60 * 60_000,
    });
    const { registerGeneratedMediaTaskActivity } =
      await import("../agents/media-generation-activity.js");
    registerGeneratedMediaTaskActivity("pending-video", run.sessionKey, "main");

    const summary = await maintain();

    expect(summary.pruned).toBe(0);
    expect(loadSessionEntry(run)).toBeDefined();
  });

  it("respects the 7-day registry backstop for cronRunContinuation with shorter retention", async () => {
    await configure({ cron: { sessionRetention: "1h" } });
    const run = {
      storePath: path.join(state.sessionsDir("main"), "sessions.json"),
      sessionKey: "agent:main:cron:done-job:run:continuation-run",
    };
    await replaceSessionEntry(run, {
      sessionId: "continuation-run",
      updatedAt: Date.now() - 2 * 60 * 60_000,
      cronRunContinuation: {
        lifecycleRevision: "fixture",
        phase: "ready",
        basePersisted: true,
      },
    });

    const summary = await maintain();

    expect(summary.pruned).toBe(0);
    expect(loadSessionEntry(run)).toBeDefined();
  });

  it.each([
    "agent-database-inspection-pending",
    "agent-database-inspection-failed",
    "agent-database-ownership-mismatch",
  ] as const)(
    "defers registry pruning while another agent has %s",
    async (code: AgentDatabaseAdmissionRefusal["code"]) => {
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now);
      await configure({
        agents: { ownership: "explicit", entries: { slow: {}, healthy: {} } },
      });
      const slow = await writeStaleCronSession("slow");
      const healthy = await writeStaleCronSession("healthy");
      const child = {
        storePath: slow.storePath,
        sessionKey: "agent:slow:dashboard:child",
      };
      const childEntry = {
        sessionId: "cross-agent-child",
        updatedAt: now,
        spawnedBy: healthy.sessionKey,
      };
      await replaceSessionEntry(child, childEntry);
      const inspection = createAgentDatabaseInspectionRefusal({
        agentId: "slow",
        paths: [resolveSqliteTargetFromSessionStorePath(slow.storePath).path],
        pending: code === "agent-database-inspection-pending",
        reason: "Database is unavailable",
      });
      const refusal: AgentDatabaseAdmissionRefusal =
        code === "agent-database-ownership-mismatch"
          ? { ...inspection, code, embeddedOwnerId: "other-owner" }
          : inspection;
      recordAgentDatabaseAdmissions([refusal]);
      const waiting = await maintain();

      expect(waiting).toMatchObject({
        pruned: 0,
        skippedStores: 1,
        nextSweepAtMs: now + 60_000,
        skippedReason: "session child inventory incomplete",
        stores: expect.arrayContaining([
          {
            agentId: "slow",
            storePath: refusal.paths[0],
            skippedReason: code,
          },
        ]),
      });
      expect(loadSessionEntry(healthy)).toBeDefined();
      if (code !== "agent-database-inspection-pending") {
        return;
      }
      await preparePendingAgentDatabase(refusal, { assertCurrent() {} }, async () => {
        expect(loadSessionEntry(slow)).toBeDefined();
      });

      const resumed = await maintain();

      expect(resumed).toMatchObject({ pruned: 1, skippedStores: 0 });
      expect(loadSessionEntry(slow)).toBeUndefined();
      expect(loadSessionEntry(healthy)).toBeDefined();
      await replaceSessionEntry(child, { ...childEntry, archivedAt: now });

      expect(await maintain()).toMatchObject({ pruned: 1, skippedStores: 0 });
      expect(loadSessionEntry(healthy)).toBeUndefined();
    },
  );

  it.each(["per-agent", "fixed selector", "exact database"])(
    "prunes every configured agent's stale cron rows with a %s store",
    async (kind: string) => {
      const store =
        kind === "per-agent"
          ? undefined
          : state.statePath(kind === "fixed selector" ? "shared.json" : "shared.sqlite");
      await configure({
        agents: { ownership: "explicit", entries: { main: {}, beta: {} } },
        ...(store ? { session: { store } } : {}),
      });
      const scopes = [];
      for (const agentId of ["main", "beta"]) {
        scopes.push({
          agentId,
          ...(await writeStaleCronSession(agentId, store)),
        });
      }

      if (kind === "per-agent") {
        // Preview isolates discovery from the lifecycle writer's live commit guards.
        const cronPath = state.statePath("cron/jobs.json");
        await cronStore.saveCronStore(cronPath, {
          version: 1,
          jobs: [
            makeCronJob({
              id: "done-job",
              agentId: "main",
              state: { runningAtMs: Date.now() },
            }),
          ],
        });
        const requests = vi.spyOn(workerRequests, "trackWorkerRequest");
        const observation = observeHostDataSql();
        try {
          expect(await maintain()).toMatchObject({
            runningCronJobs: 1,
            pruned: 0,
          });
          expect(
            requests.mock.calls.filter(
              ([workerKind, label]) => workerKind === "sqlite_writer" && label === "cron",
            ),
          ).toHaveLength(0);
          requests.mockRestore();
          await cronStore.saveCronStore(cronPath, { version: 1, jobs: [] });
          const preview = await maintain(false);
          expect(preview.pruned).toBe(2);
          expect(
            observation.queries.filter((sql) =>
              /ambient-group-watch|database_paths_json|cleanup_paths_json/u.test(sql),
            ),
          ).toEqual([]);
        } finally {
          observation.restore();
        }
      }
      const summary = await maintain();
      expect(summary.pruned).toBe(2);
      expect(summary.skippedReason).toBeUndefined();
      for (const scope of scopes) {
        expect(loadSessionEntry(scope)).toBeUndefined();
      }
    },
  );

  it.each(["missing", "reconstructed"])(
    "defers registry pruning while stores are held by %s deletion history",
    async (history: string) => {
      const main = await writeStaleCronSession("main");
      const retained = await writeStaleCronSession("retained");
      const databasePath = resolveSqliteTargetFromSessionStorePath(retained.storePath).path;
      await closeOpenClawAgentDatabasesAsync(state.stateDir);
      runOpenClawStateWriteTransaction((database) => {
        database.db.exec("DROP TABLE agent_deletion_journal");
        if (history === "reconstructed") {
          reconstructAgentDeletionJournal(database, [{ agentId: "retained", path: databasePath }]);
        }
      });
      const bytes = await fs.readFile(databasePath);

      const summary = await maintain();

      expect(summary).toMatchObject({
        pruned: 0,
        skippedStores: history === "missing" ? 2 : 1,
        skippedReason: "session child inventory incomplete",
      });
      expect(summary.stores).toContainEqual({
        agentId: "retained",
        storePath: retained.storePath,
        skippedReason: "agent-store-held",
        warning: expect.stringContaining("openclaw doctor --fix"),
      });
      expect(await fs.readFile(databasePath)).toEqual(bytes);
      expect(loadSessionEntry(retained)).toBeDefined();
      expect(loadSessionEntry(main)).toBeDefined();
    },
  );

  it("keeps a corrupt store terminal", async () => {
    const retiredStorePath = path.join(state.sessionsDir("retired"), "sessions.json");
    openOpenClawStateDatabase();
    const sqlitePath = resolveSqliteTargetFromSessionStorePath(retiredStorePath).path;
    await fs.mkdir(path.dirname(sqlitePath), { recursive: true });
    await fs.writeFile(sqlitePath, "not a sqlite database");
    await expect(maintain(false)).rejects.toThrow();
  });

  it("skips detaching agents with active close fences while maintaining healthy agents", async () => {
    await configure({
      agents: { ownership: "explicit", entries: { main: {}, detaching: {} } },
    });
    const healthy = await writeStaleCronSession("main");
    const detaching = await writeStaleCronSession("detaching");
    const detachingDbPath = resolveSqliteTargetFromSessionStorePath(detaching.storePath).path;
    beginAgentDeletionJournal({
      agentId: "detaching",
      operationId: "detach-op",
      agentDir: state.agentDir("detaching"),
      workspaceDir: state.path("detaching-workspace"),
      sessionsDir: state.sessionsDir("detaching"),
      deleteFiles: false,
    });

    const summary = await withAgentDatabaseCloseFence(
      { agentId: "detaching", path: detachingDbPath },
      () => maintain(),
    );

    expect(summary).toMatchObject({
      pruned: 1,
      skippedStores: 1,
      stores: expect.arrayContaining([
        expect.objectContaining({
          agentId: "detaching",
          skippedReason: "agent-deletion-pending",
        }),
      ]),
    });
    expect(summary.skippedReason).toBeUndefined();
    expect(loadSessionEntry(healthy)).toBeUndefined();
    using detachingDb = new DatabaseSync(detachingDbPath, { readOnly: true });
    expect(
      detachingDb
        .prepare("SELECT session_key FROM session_nodes WHERE session_key = ?")
        .get(detaching.sessionKey),
    ).toEqual({ session_key: detaching.sessionKey });
  });

  it("defers pruning cleanly when a non-deleted agent database is actively closing", async () => {
    await configure({
      agents: { ownership: "explicit", entries: { main: {}, closing: {} } },
    });
    const healthy = await writeStaleCronSession("main");
    const closing = await writeStaleCronSession("closing");
    const closingDbPath = resolveSqliteTargetFromSessionStorePath(closing.storePath).path;

    const summary = await withAgentDatabaseCloseFence(
      { agentId: "closing", path: closingDbPath },
      () => maintain(),
    );

    expect(summary).toMatchObject({
      pruned: 0,
      skippedStores: 1,
      skippedReason: "session child inventory incomplete",
      stores: expect.arrayContaining([
        expect.objectContaining({
          agentId: "closing",
          skippedReason: "agent-database-closing",
        }),
      ]),
    });
    expect(loadSessionEntry(healthy)).toBeDefined();
    expect(loadSessionEntry(closing)).toBeDefined();
  });

  it("preserves a parent with a live child in a path-only closing store even during another agent's named deletion", async () => {
    await configure({
      agents: {
        ownership: "explicit",
        entries: { main: {}, detaching: {}, closing: {} },
      },
    });
    const healthy = await writeStaleCronSession("main");
    const detaching = await writeStaleCronSession("detaching");
    const closing = await writeStaleCronSession("closing");
    await replaceSessionEntry(
      {
        storePath: closing.storePath,
        sessionKey: "agent:closing:dashboard:child",
      },
      {
        sessionId: "live-child-in-closing-store",
        updatedAt: Date.now(),
        spawnedBy: healthy.sessionKey,
      },
    );
    const detachingDbPath = resolveSqliteTargetFromSessionStorePath(detaching.storePath).path;
    const closingDbPath = resolveSqliteTargetFromSessionStorePath(closing.storePath).path;
    beginAgentDeletionJournal({
      agentId: "detaching",
      operationId: "detach-op-overlap",
      agentDir: state.agentDir("detaching"),
      workspaceDir: state.path("detaching-workspace"),
      sessionsDir: state.sessionsDir("detaching"),
      deleteFiles: false,
    });

    const summary = await withAgentDatabaseCloseFence(
      { agentId: "detaching", path: detachingDbPath },
      () => withAgentDatabaseCloseFence({ path: closingDbPath }, () => maintain()),
    );

    expect(summary).toMatchObject({
      pruned: 0,
      skippedReason: "session child inventory incomplete",
    });
    expect(loadSessionEntry(healthy)).toBeDefined();
  });

  it("defers pruning when an unconstrained global database close fence is active", async () => {
    await configure({
      agents: { ownership: "explicit", entries: { main: {} } },
    });
    const healthy = await writeStaleCronSession("main");

    const summary = await withAgentDatabaseCloseFence({}, () => maintain());

    expect(summary).toMatchObject({
      pruned: 0,
      skippedReason: "agent database closing",
    });
    expect(loadSessionEntry(healthy)).toBeDefined();
  });
});
