import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { afterEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntry, type TranscriptEvent } from "../config/sessions/session-accessor.js";
import * as archive from "../config/sessions/session-accessor.sqlite-archive.js";
import { readTranscriptEventRows } from "../config/sessions/session-accessor.sqlite-read.js";
import { appendTranscriptEventsInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import { waitForSessionTranscriptIndexReconcile } from "../config/sessions/session-transcript-reconcile.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { loadCronJobsStore, saveCronJobsStore } from "../cron/store.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { listExistingAgentDatabaseTargets } from "../infra/session-sqlite-migration-readers.js";
import { buildUpdateRehearsalPathEnv } from "../infra/update-rehearsal-paths.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import * as stateEngine from "../state/openclaw-state-db-engine-input.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import * as migrationBackup from "./doctor-migration-backup.js";
import * as retirement from "./doctor-retired-memory.js";
import * as workerPrompts from "./doctor-session-legacy-worker-prompts.js";
import { noteSessionTranscriptHealth } from "./doctor-session-transcripts.js";
import { planDoctorStartupMigrations } from "./doctor-startup-migrations.js";

afterEach(() => vi.restoreAllMocks());

it.each(["legacy-source", "archived-session"] as const)(
  "converges every registered startup owner on unchanged %s input",
  async (fixture) => {
    await withOpenClawTestState(
      { label: "startup-owner-contract", env: { OPENAI_API_KEY: "synthetic-offline-key" } },
      async (state) => {
        const cfg = {
          agents: {
            entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
            defaults: { model: "openai/gpt-5.5" },
          },
          plugins: { enabled: false },
        };
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Offline contract"));
        if (fixture === "legacy-source") {
          const source = state.statePath("cron", "jobs-quarantine.json");
          fs.mkdirSync(path.dirname(source), { recursive: true });
          fs.writeFileSync(source, JSON.stringify({ version: 1, jobs: [] }));
        } else {
          await saveCronJobsStore(state.statePath("cron", "jobs.json"), {
            version: 1,
            jobs: [makeCronJob({ id: "archived-job", enabled: false })],
          });
          await replaceSessionEntry(
            { agentId: "main", sessionKey: "agent:main:cron:archived-job" },
            { sessionId: "archived-job", updatedAt: 1, archivedAt: 1 },
          );
        }
        const owners = await planDoctorStartupMigrations({ cfg, env: state.env });
        if (fixture === "legacy-source") {
          expect(owners.some((owner) => owner.pending === "work")).toBe(true);
        }
        for (const owner of owners) {
          if (owner.pending !== "work") {
            continue;
          }
          const result = await owner.apply();
          expect(
            result.changes.length,
            `${owner.id} must write when it plans work`,
          ).toBeGreaterThan(0);
          const next = await planDoctorStartupMigrations({ cfg, env: state.env });
          expect(next.find((entry) => entry.id === owner.id)?.pending, owner.id).toBe("none");
        }
      },
    );
  },
);

it.each(["healthy", "planning", "backup", "apply"] as const)(
  "retires only the managed sweep with %s workspace retirement",
  async (failure) => {
    await withOpenClawTestState({ label: "retired-sweep" }, async (state) => {
      const store = state.statePath("cron", "jobs.json");
      const name = "Memory Dreaming Promotion";
      const authored = makeCronJob({ id: "authored", name, enabled: false });
      await saveCronJobsStore(store, {
        version: 1,
        jobs: [
          makeCronJob({
            id: "managed",
            name,
            declarationKey: "memory-core:memory-dreaming-promotion",
            payload: {
              kind: "agentTurn",
              message: "__openclaw_memory_core_short_term_promotion_dream__",
            },
          }),
          authored,
        ],
      });
      const plan = () =>
        planDoctorStartupMigrations({ cfg: { plugins: { enabled: false } }, env: state.env });
      const error = new Error("workspace unavailable");
      const planner = vi.spyOn(retirement, "planRetiredMemoryStartup");
      if (failure === "planning") {
        planner.mockRejectedValueOnce(error);
      }
      const apply = vi.fn(async () => ({ changes: [], warnings: [] }));
      if (failure === "backup") {
        planner.mockResolvedValueOnce({
          id: "retired-memory-state",
          pending: "work",
          databasePaths: [state.statePath("agents", "main", "agent", "openclaw-agent.sqlite")],
          prepareBackup: async () => {
            throw error;
          },
          apply,
        });
      }
      if (failure === "apply") {
        planner.mockResolvedValueOnce({
          id: "retired-memory-state",
          pending: "work",
          databasePaths: [],
          apply: async () => {
            throw error;
          },
        });
      }
      const run = async () => {
        for (const migration of await plan()) {
          if (migration.pending === "work") {
            await migration.apply();
          }
        }
      };
      if (failure === "healthy") {
        await run();
      } else {
        await expect(run()).rejects.toBe(error);
      }
      expect(apply).not.toHaveBeenCalled();
      expect((await loadCronJobsStore(store)).jobs).toEqual([
        expect.objectContaining({
          id: authored.id,
          name,
          payload: authored.payload,
          enabled: false,
        }),
      ]);
      expect((await plan()).every((owner) => owner.pending === "none")).toBe(true);
    });
  },
);

it.each(["missing-anchor", "cleanup-warning", "backup-failure"])(
  "distinguishes PostgreSQL backup failure from recoverable cleanup: %s",
  async (failure) => {
    await withOpenClawTestState({ label: "retirement-anchor" }, async (state) => {
      const workspace = state.workspaceDir;
      const source = path.join(workspace, "memory/.dreams/events.jsonl");
      fs.mkdirSync(path.dirname(source), { recursive: true });
      const raw =
        JSON.stringify({
          type: "memory.dream.completed",
          timestamp: "2026-01-01T00:00:00Z",
          phase: "light",
          outcome: "completed",
          lineCount: 0,
          storageMode: "separate",
        }) + "\n";
      fs.writeFileSync(source, raw);
      const plan = await retirement.planRetiredMemoryStartup(
        { agents: { defaults: { workspace } } },
        state.env,
      );
      expect(plan?.pending).toBe("work");
      const db = state.statePath("state", "openclaw.sqlite");
      expect(fs.existsSync(db)).toBe(false);
      vi.spyOn(stateEngine, "stateEngineInput").mockReturnValue({
        connection: "postgresql://localhost/test",
        schemaPrefix: "test",
      });
      if (failure === "missing-anchor") {
        await expect(plan!.prepareBackup!()).rejects.toThrow(/anchor/iu);
      } else {
        fs.mkdirSync(path.dirname(db), { recursive: true });
        fs.writeFileSync(db, "synthetic anchor");
        const backup = vi
          .spyOn(migrationBackup, "backupDoctorMigrationDatabases")
          .mockImplementation(async (params) => {
            params.onPostgresCleanupWarning?.("old capture cleanup failed");
            return {
              changes: ["saved original copy"],
              warnings: failure === "backup-failure" ? ["backup incomplete"] : [],
            };
          });
        if (failure === "backup-failure") {
          await expect(plan!.prepareBackup!()).rejects.toThrow("backup incomplete");
        } else {
          await expect(plan!.prepareBackup!()).resolves.toEqual({
            changes: ["saved original copy"],
            warnings: ["old capture cleanup failed"],
          });
          await expect(plan!.prepareBackup!()).resolves.toEqual({ changes: [], warnings: [] });
          expect(backup).toHaveBeenCalledTimes(1);
        }
      }
      expect(fs.readFileSync(source, "utf8")).toBe(raw);
    });
  },
);

it("keeps worker instruction repair off startup and update paths and leaves it to Doctor", async () => {
  await withOpenClawTestState({ label: "legacy-worker", layout: "state-only" }, async (state) => {
    const cfg = { agents: { entries: { main: {} } }, plugins: { enabled: false } };
    setRuntimeConfigSnapshot(cfg);
    const scope = {
      agentId: "main",
      sessionId: "legacy-worker",
      sessionKey: "agent:main:legacy-worker",
      env: state.env,
    };
    let database = openOpenClawAgentDatabase(scope);
    const plan = () =>
      workerPrompts.planLegacyWorkerPrompts({
        env: state.env,
        targets: listExistingAgentDatabaseTargets(cfg, state.env),
      });
    const prefix = "## Rules\nInitial rule.";
    const renderedPrefix = "## Rules\nOld rule.";
    const suffix = `\n\nSystem prompt update. The sections below replace their earlier versions; everything else in the system prompt is unchanged.\n\n${renderedPrefix}`;
    const checkpoint = {
      prefix,
      renderedPrefix: prefix,
      hash: sha256Hex(prefix),
      routeKey: JSON.stringify([
        "provider",
        "model",
        "api",
        null,
        false,
        null,
        "openclaw",
        "direct",
      ]),
      historyId: null,
      restart: true,
    };
    const canonical = `Explain this example:${suffix}`;
    const metadata = { media: [{ path: "/attachment.png" }], unrelated: "keep" };
    const message = {
      role: "user",
      content: [
        { type: "text", text: canonical },
        { type: "image", mimeType: "image/png", data: "a".repeat(2048) },
        { type: "text", text: "More context." },
      ],
      __openclaw: { ...metadata, modelPromptProjection: { version: 1, text: canonical + suffix } },
    };
    const base = {
      type: "custom",
      customType: "openclaw.system-prompt",
      id: "pin",
      parentId: null,
      data: checkpoint,
    };
    const events: TranscriptEvent[] = [
      { type: "session", version: 3, id: scope.sessionId, timestamp: "2026-12-12T12:00:00.000Z" },
      base,
      { type: "message", id: "user", parentId: "pin", message },
      {
        type: "message",
        id: "reply",
        parentId: "user",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "OK" }],
          stopReason: "stop",
          provider: "provider",
          model: "model",
          api: "api",
          idempotencyKey: `worker-commit-${"a".repeat(43)}`,
          __openclaw: { runId: "worker-turn" },
        },
      },
      {
        ...base,
        id: "update",
        parentId: "reply",
        data: { ...checkpoint, restart: false, renderedPrefix },
      },
    ];
    const other = { ...scope, sessionId: "ambiguous", sessionKey: "agent:main:ambiguous" };
    runOpenClawAgentWriteTransaction((writer) => {
      appendTranscriptEventsInTransaction(writer, scope, events);
      appendTranscriptEventsInTransaction(writer, other, [
        { type: "session", version: 3, id: other.sessionId, timestamp: "2026-12-12T12:00:00.000Z" },
        ...events.slice(1, -1),
        {
          ...base,
          id: "update",
          parentId: "reply",
          data: { ...checkpoint, restart: false, renderedPrefix: "## Rules\nDifferent rule." },
        },
      ]);
    }, scope);
    await waitForSessionTranscriptIndexReconcile(scope);
    await waitForSessionTranscriptIndexReconcile(other);
    const original = readTranscriptEventRows(database, scope.sessionId);
    const unchanged = readTranscriptEventRows(database, other.sessionId);
    const inspections = vi.spyOn(archive, "runSqliteTranscriptArchiveWorkerOperation");
    const startup = await planDoctorStartupMigrations({ cfg, env: state.env });
    expect(startup.map((owner) => owner.id)).not.toContain("session-legacy-worker-prompts");
    expect(inspections).not.toHaveBeenCalled();
    const planner = vi.spyOn(workerPrompts, "planLegacyWorkerPrompts");
    const stateDir = state.env.OPENCLAW_STATE_DIR!;
    for (const env of [
      { ...state.env, OPENCLAW_UPDATE_IN_PROGRESS: "1" },
      {
        ...state.env,
        ...buildUpdateRehearsalPathEnv(stateDir),
        OPENCLAW_UPDATE_IN_PROGRESS: "0",
        OPENCLAW_SERVICE_REPAIR_POLICY: "external",
        OPENCLAW_UPDATE_PARENT_ALLOWS_GATEWAY_SERVICE_REPAIR: "0",
        OPENCLAW_UPDATE_PARENT_ALLOWS_GATEWAY_ACTIVATION: "0",
      },
    ]) {
      await noteSessionTranscriptHealth({ cfg, env, shouldRepair: true });
    }
    expect(planner).not.toHaveBeenCalled();
    // Doctor maintenance closes cached agent handles when it finishes.
    database = openOpenClawAgentDatabase(scope);
    expect(readTranscriptEventRows(database, scope.sessionId)).toEqual(original);
    const stale = await plan();
    const current = await plan();
    expect(current.pending).toBe("work");
    await current.apply();
    const repaired = readTranscriptEventRows(database, scope.sessionId).map((row) =>
      JSON.parse(row.eventJson),
    );
    expect(repaired[2].message).toEqual({ ...message, __openclaw: metadata });
    expect(repaired.at(-1).data).toEqual({ ...checkpoint, restart: false });
    expect(readTranscriptEventRows(database, other.sessionId)).toEqual(unchanged);
    expect((await plan()).pending).toBe("none");
    const directory = path.dirname(database.path);
    const backups = fs
      .readdirSync(directory)
      .filter((name) => name.startsWith("openclaw-transcript-directives-recovery-"));
    expect(backups).toHaveLength(1);
    using db = openNodeSqliteDatabase(path.join(directory, backups[0]!, "database.sqlite"), {
      readOnly: true,
    });
    expect(readTranscriptEventRows({ db }, scope.sessionId)).toEqual(original);
    await expect(stale.apply()).rejects.toThrow(
      /Transcript changed[\s\S]*Saved pre-repair SQLite backup: .*database\.sqlite/,
    );
  });
});
