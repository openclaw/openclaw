import { expect, it, vi } from "vitest";
import {
  readPersistedSharedAuthProfileStoreRaw,
  runAuthProfileWriteTransaction,
  writePersistedAuthProfileStoreRaw,
} from "../agents/auth-profiles/sqlite.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveCronJobsStorePath, saveCronJobsStore } from "../cron/store.js";
import type { CronStoredJob } from "../cron/types.js";
import { acquireGatewayStateOwner } from "../infra/gateway-state-owner.js";
import { createOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { planDoctorStartupMigrations } from "./doctor-startup-migrations.js";
import * as cronInference from "./doctor/cron/inference-binding-migration.js";

const cfg: OpenClawConfig = { plugins: { enabled: false } };

function currentJob(id: string): CronStoredJob {
  return {
    id,
    name: id,
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 2,
    schedule: { kind: "every", everyMs: 60_000, anchorMs: 1 },
    sessionTarget: "main",
    systemEventAccount: "session",
    wakeMode: "now",
    payload: { kind: "systemEvent", text: "Synthetic reminder" },
    state: { lastRunAtMs: 123, lastRunStatus: "ok", consecutiveErrors: 0 },
  };
}

it("leaves canonical persisted definitions pending none without modifying them", async () => {
  await withOpenClawTestState({ label: "startup-cron-current" }, async (state) => {
    await saveCronJobsStore(resolveCronJobsStorePath(undefined, state.env), {
      version: 1,
      jobs: [currentJob("current")],
    });
    const database = openOpenClawStateDatabase({ env: state.env });
    const before = database.db.prepare("SELECT * FROM cron_jobs").all();
    const owners = await planDoctorStartupMigrations({ cfg, env: state.env });
    expect(owners.every((owner) => owner.pending === "none")).toBe(true);
    expect(owners.every((owner) => owner.databasePaths.length === 0)).toBe(true);
    expect(database.db.prepare("SELECT * FROM cron_jobs").all()).toEqual(before);
  });
});

it("persists proven creator ownership and pauses unknown creators while preserving runtime state", async () => {
  await withOpenClawTestState({ label: "startup-cron-creators" }, async (state) => {
    await saveCronJobsStore(resolveCronJobsStorePath(undefined, state.env), {
      version: 1,
      jobs: [currentJob("known"), currentJob("unknown")],
    });
    const database = openOpenClawStateDatabase({ env: state.env });
    for (const [id, actorId] of [
      ["known", "person-1"],
      ["unknown", ""],
    ] as const) {
      const row = database.db.prepare("SELECT job_json FROM cron_jobs WHERE job_id = ?").get(id)!;
      const definition = JSON.parse(String(row.job_json));
      definition.createdActor = { type: "human", source: "profile", id: actorId };
      delete definition.ownerProfileId;
      database.db
        .prepare("UPDATE cron_jobs SET job_json = ? WHERE job_id = ?")
        .run(JSON.stringify(definition), id);
    }
    const runtimeBefore = database.db
      .prepare("SELECT job_id, state_json, runtime_updated_at_ms FROM cron_jobs ORDER BY job_id")
      .all();
    const owners = await planDoctorStartupMigrations({ cfg, env: state.env });
    const payloads = owners.find((owner) => owner.id === "cron-payloads")!;
    expect(payloads.pending).toBe("work");
    expect(payloads.databasePaths).toEqual([resolveOpenClawStateSqlitePath(state.env)]);
    // Planning is read-only; both legacy definitions still lack a durable owner.
    expect(
      database.db.prepare("SELECT job_json FROM cron_jobs WHERE job_id = 'known'").get()?.job_json,
    ).not.toContain("ownerProfileId");
    const owner = acquireGatewayStateOwner({ databasePath: database.path });
    const maintenance = createOpenClawDatabaseMaintenanceScope({
      schemaMaintenance: true,
      assertOwnerCurrent: owner.assertCurrent,
      assertDatabaseAccess: owner.assertDatabaseAccess,
    });
    try {
      const result = await maintenance.run(payloads.apply);
      expect(result.warnings).toEqual([]);
      expect(result.changes.join("\n")).toContain("2 stored automation");
    } finally {
      await maintenance.close();
      owner.release();
    }
    const known = JSON.parse(
      String(
        database.db.prepare("SELECT job_json FROM cron_jobs WHERE job_id = 'known'").get()
          ?.job_json,
      ),
    );
    const unknown = JSON.parse(
      String(
        database.db.prepare("SELECT job_json FROM cron_jobs WHERE job_id = 'unknown'").get()
          ?.job_json,
      ),
    );
    expect(known.ownerProfileId).toBe("person-1");
    expect(known.enabled).toBe(true);
    expect(unknown.ownerProfileId).toBeUndefined();
    expect(unknown.enabled).toBe(false);
    expect(
      database.db
        .prepare("SELECT job_id, state_json, runtime_updated_at_ms FROM cron_jobs ORDER BY job_id")
        .all(),
    ).toEqual(runtimeBefore);
    expect(
      (await planDoctorStartupMigrations({ cfg, env: state.env })).every(
        (entry) => entry.pending === "none",
      ),
    ).toBe(true);
  });
});

it("rolls back the cron artifact on a mid-write failure and reports the failed owner", async () => {
  await withOpenClawTestState({ label: "startup-cron-rollback" }, async (state) => {
    await saveCronJobsStore(resolveCronJobsStorePath(undefined, state.env), {
      version: 1,
      jobs: [currentJob("first"), currentJob("fail")],
    });
    const database = openOpenClawStateDatabase({ env: state.env });
    for (const id of ["first", "fail"]) {
      const row = database.db.prepare("SELECT job_json FROM cron_jobs WHERE job_id = ?").get(id)!;
      const definition = JSON.parse(String(row.job_json));
      definition.createdActor = { type: "human", source: "profile", id: "person-1" };
      delete definition.ownerProfileId;
      database.db
        .prepare("UPDATE cron_jobs SET job_json = ? WHERE job_id = ?")
        .run(JSON.stringify(definition), id);
    }
    const before = database.db.prepare("SELECT * FROM cron_jobs ORDER BY sort_order, job_id").all();
    const owners = await planDoctorStartupMigrations({ cfg, env: state.env });
    const payloads = owners.find((entry) => entry.id === "cron-payloads")!;
    expect(payloads.pending).toBe("work");
    database.db.exec(
      "CREATE TRIGGER fail_startup_cron BEFORE UPDATE ON cron_jobs WHEN NEW.job_id = 'fail' BEGIN SELECT RAISE(ABORT, 'synthetic second-row failure'); END",
    );
    const owner = acquireGatewayStateOwner({ databasePath: database.path });
    const maintenance = createOpenClawDatabaseMaintenanceScope({
      schemaMaintenance: true,
      assertOwnerCurrent: owner.assertCurrent,
      assertDatabaseAccess: owner.assertDatabaseAccess,
    });
    try {
      await expect(maintenance.run(payloads.apply)).rejects.toThrow("synthetic second-row failure");
    } finally {
      await maintenance.close();
      owner.release();
    }
    expect(
      database.db.prepare("SELECT * FROM cron_jobs ORDER BY sort_order, job_id").all(),
    ).toEqual(before);
  });
});

it("restores inference enrollment without undoing the earlier payload migration", async () => {
  await withOpenClawTestState(
    { label: "startup-inference-rollback", env: { OPENAI_API_KEY: undefined } },
    async (state) => {
      const inferenceCfg: OpenClawConfig = {
        agents: {
          defaults: { model: "openai/gpt-5.5" },
          entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
        },
        plugins: { allow: ["openai"], slots: { memory: "none" } },
      };
      await state.writeConfig(inferenceCfg);
      setRuntimeConfigSnapshot(inferenceCfg);
      runAuthProfileWriteTransaction(
        undefined,
        (database) =>
          writePersistedAuthProfileStoreRaw(
            {
              version: 1,
              profiles: {
                "openai:default": { type: "api_key", provider: "openai", key: "fixture-key" },
              },
            },
            undefined,
            database,
          ),
        { env: state.env },
      );
      await saveCronJobsStore(resolveCronJobsStorePath(undefined, state.env), {
        version: 1,
        jobs: [
          {
            ...currentJob("unbound"),
            systemEventAccount: undefined,
            sessionTarget: "isolated",
            payload: { kind: "agentTurn", message: "Synthetic work", model: "openai/gpt-5.5" },
            delivery: { mode: "none" },
          },
        ],
      });
      const database = openOpenClawStateDatabase({ env: state.env });
      const row = database.db.prepare("SELECT job_json FROM cron_jobs").get()!;
      const definition = JSON.parse(String(row.job_json));
      definition.createdActor = { type: "human", source: "profile", id: "person-1" };
      delete definition.ownerProfileId;
      database.db.prepare("UPDATE cron_jobs SET job_json = ?").run(JSON.stringify(definition));
      const owner = acquireGatewayStateOwner({ databasePath: database.path });
      const maintenance = createOpenClawDatabaseMaintenanceScope({
        schemaMaintenance: true,
        assertOwnerCurrent: owner.assertCurrent,
        assertDatabaseAccess: owner.assertDatabaseAccess,
      });
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("Unexpected network I/O"));
      try {
        await maintenance.run(async () => {
          const owners = await planDoctorStartupMigrations({ cfg: inferenceCfg, env: state.env });
          const payload = await owners.find((entry) => entry.id === "cron-payloads")!.apply();
          expect(payload.warnings).toEqual([]);
          expect(payload.changes.length).toBeGreaterThan(0);
          const before = database.db.prepare("SELECT * FROM cron_jobs").all();
          const authBefore = readPersistedSharedAuthProfileStoreRaw(state.env);
          const registryBefore = database.db.prepare("SELECT * FROM agent_databases").all();
          const migrate = cronInference.maybeRepairCronInferenceBindings;
          vi.spyOn(cronInference, "maybeRepairCronInferenceBindings").mockImplementationOnce(
            async (params) => {
              const result = await migrate(params);
              expect(result.warnings).toEqual([]);
              throw new Error("synthetic owner failure after commit");
            },
          );
          const inference = owners.find((entry) => entry.id === "cron-inference-bindings")!;
          expect(inference.pending).toBe("work");
          await expect(inference.apply()).rejects.toThrow("synthetic owner failure after commit");
          const restored = openOpenClawStateDatabase({ env: state.env });
          expect(restored.db.prepare("SELECT * FROM cron_jobs").all()).toEqual(before);
          expect(restored.db.prepare("SELECT * FROM agent_databases").all()).toEqual(
            registryBefore,
          );
          expect(readPersistedSharedAuthProfileStoreRaw(state.env)).toEqual(authBefore);
          expect(fetch).not.toHaveBeenCalled();
        });
      } finally {
        fetch.mockRestore();
        await maintenance.close();
        owner.release();
      }
    },
  );
});

it("leaves delivery choices undecidable and names the owner without rewriting the job", async () => {
  await withOpenClawTestState({ label: "startup-cron-choice" }, async (state) => {
    await saveCronJobsStore(resolveCronJobsStorePath(undefined, state.env), {
      version: 1,
      jobs: [currentJob("choice")],
    });
    const database = openOpenClawStateDatabase({ env: state.env });
    const row = database.db.prepare("SELECT job_json FROM cron_jobs").get()!;
    const definition = JSON.parse(String(row.job_json));
    definition.delivery = { mode: "unknown-intent" };
    database.db.prepare("UPDATE cron_jobs SET job_json = ?").run(JSON.stringify(definition));
    const before = database.db.prepare("SELECT * FROM cron_jobs").all();
    const owners = await planDoctorStartupMigrations({ cfg, env: state.env });
    const payloads = owners.find((entry) => entry.id === "cron-payloads")!;
    expect(payloads.pending).toBe("undecidable");
    expect(payloads.databasePaths).toEqual([]);
    const result = await payloads.apply();
    expect(result.changes).toEqual([]);
    expect(result.warnings.join("\n")).toContain("cron-payloads");
    expect(result.warnings.join("\n")).toContain("needs your choice");
    expect(database.db.prepare("SELECT * FROM cron_jobs").all()).toEqual(before);
  });
});
