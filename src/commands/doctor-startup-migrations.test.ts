import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { loadCronJobsStore, saveCronJobsStore } from "../cron/store.js";
import { createSqliteReadOnlyWorkerScope } from "../infra/sqlite-readonly-worker-context.js";
import { createOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import * as stateEngine from "../state/openclaw-state-db-engine-input.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import * as retirement from "./doctor-retired-memory.js";
import * as legacyPrompts from "./doctor-session-legacy-worker-prompts.js";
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

it.each(["healthy", "planning", "backup", "apply", "legacy-planning"] as const)(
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
      const memorySource = path.join(state.workspaceDir, "memory/.dreams/daily-ingestion.json");
      if (failure === "legacy-planning") {
        fs.mkdirSync(path.dirname(memorySource), { recursive: true });
        fs.writeFileSync(memorySource, '{"version":1,"files":{}}');
      }
      const cfg = {
        plugins: { enabled: false },
        ...(failure === "legacy-planning"
          ? { agents: { defaults: { workspace: state.workspaceDir } } }
          : {}),
      };
      const plan = () => planDoctorStartupMigrations({ cfg, env: state.env });
      const error = new Error("workspace unavailable");
      const planner = vi.spyOn(retirement, "planRetiredMemoryStartup");
      if (failure === "planning") {
        planner.mockRejectedValueOnce(error);
      }
      if (failure === "legacy-planning") {
        vi.spyOn(legacyPrompts, "repairSessionLegacyWorkerPrompts").mockRejectedValueOnce(error);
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
        const migrations = await plan();
        if (failure === "legacy-planning") {
          expect(migrations.find((owner) => owner.id === "retired-memory-state")?.pending).toBe(
            "work",
          );
          expect(
            migrations.find((owner) => owner.id === "session-legacy-worker-prompts"),
          ).toMatchObject({ pending: "work", databasePaths: [] });
        }
        for (const migration of migrations) {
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
      if (failure === "legacy-planning") {
        expect(fs.existsSync(memorySource)).toBe(false);
      }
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

it.each(["cancel", "owner"] as const)(
  "propagates %s loss during legacy startup planning instead of deferring it",
  async (failure) => {
    await withOpenClawTestState({ label: "startup-planning-stop" }, async (state) => {
      const refusal = new Error("startup planning stopped");
      const controller = new AbortController();
      let valid = true;
      const assertCurrent = () => {
        if (!valid) {
          throw refusal;
        }
      };
      const maintenance = createOpenClawDatabaseMaintenanceScope({
        assertOwnerCurrent: assertCurrent,
        assertDatabaseAccess: assertCurrent,
      });
      const inspection = createSqliteReadOnlyWorkerScope({
        signal: controller.signal,
        deadlineOwnedByCaller: true,
      });
      const planner = vi
        .spyOn(legacyPrompts, "repairSessionLegacyWorkerPrompts")
        .mockImplementation(async () => {
          if (failure === "cancel") {
            controller.abort(refusal);
          } else {
            valid = false;
          }
          throw new Error("transcript inspection failed");
        });
      try {
        await expect(
          maintenance.run(() =>
            inspection.run(() =>
              planDoctorStartupMigrations({ cfg: { plugins: { enabled: false } }, env: state.env }),
            ),
          ),
        ).rejects.toBe(refusal);
        expect(planner).toHaveBeenCalledOnce();
        expect(controller.signal.aborted).toBe(failure === "cancel");
      } finally {
        valid = true;
        await inspection.close();
        await maintenance.close();
      }
    });
  },
);

it("refuses retirement when the selected PostgreSQL store lacks its recovery anchor", async () => {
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
    await expect(plan!.prepareBackup!()).rejects.toThrow(/anchor/iu);
    expect(fs.readFileSync(source, "utf8")).toBe(raw);
  });
});
