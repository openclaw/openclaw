import fs from "node:fs";
import { expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { listExistingAgentDatabaseTargets } from "../../infra/session-sqlite-migration-readers.js";
import * as worker from "../../infra/sqlite-worker-store.js";
import { createDeferredCore } from "../../shared/deferred.js";
import * as admission from "../../state/agent-database-admission.js";
import { registerOpenClawAgentDatabase } from "../../state/openclaw-agent-db-registry.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import * as execution from "../../state/openclaw-agent-execution.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { migrateLegacyMainSessionKeys } from "./legacy-main-session-migration.js";
import { replaceSessionEntry } from "./session-accessor.js";
import { resolveSqliteTargetFromSessionStorePath } from "./session-sqlite-target.js";
import { runSessionStartupMigration } from "./startup-migration-runtime.js";
import {
  listKnownSessionStoreAgentIdsAsync as knownOwners,
  resolveAllAgentSessionStoreTargetsAsync as allTargets,
  resolveExistingAgentSessionStoreTargetsAsync as existingTargets,
} from "./targets-runtime.js";
import {
  createFormerSessionDatabaseLookup,
  createStartupSessionDatabaseExclusion,
} from "./targets.js";

type Entries = NonNullable<OpenClawConfig["agents"]>["entries"];
const config = (entries: Entries, store?: string): OpenClawConfig => ({
  agents: { ownership: "explicit", defaults: { sessionStore: { agentId: "main" } }, entries },
  ...(store ? { session: { store } } : {}),
});
type Scope = Parameters<typeof replaceSessionEntry>[0];
const write = (agentId: string, scope: Omit<Scope, "agentId" | "sessionKey">) =>
  replaceSessionEntry(
    { ...scope, agentId, sessionKey: `agent:${agentId}:main` },
    { sessionId: `${agentId}-session`, updatedAt: 1 },
  );

it("does not discover a nested native database as another agent's session store", async () => {
  await withOpenClawTestState({ label: "native-directory-discovery" }, async (state) => {
    const agentDir = state.statePath("agents", "archive", "agent");
    const cfg = config({ main: { agentDir } });
    for (const agentId of ["main", "retired"]) {
      await write(agentId, {
        env: state.env,
        storePath: state.statePath("agents", agentId, "sessions", "sessions.json"),
      });
    }
    openOpenClawAgentDatabase({
      agentId: "main",
      env: state.env,
      path: state.statePath("agents", "archive", "agent", "openclaw-agent.sqlite"),
    });
    await closeOpenClawAgentDatabasesAsync(state.stateDir);
    const targets = await allTargets(cfg, state);
    expect(targets.map((target) => target.agentId).toSorted()).toEqual(["main", "retired"]);
    const sessions = state.statePath("agents", "archive", "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    const legacy = state.statePath("agents", "archive", "sessions", "sessions.json");
    fs.writeFileSync(legacy, "{}");
    const log = { info() {}, warn: vi.fn() };
    await runSessionStartupMigration({ cfg, env: state.env, log });
    expect(log.warn).not.toHaveBeenCalled();
    const history = JSON.stringify({ "agent:archive:main": { sessionId: "old", updatedAt: 1 } });
    fs.writeFileSync(legacy, history);
    await expect(runSessionStartupMigration({ cfg, env: state.env, log })).rejects.toThrow(
      "Legacy session store requires migration",
    );
    expect(fs.readFileSync(legacy, "utf8")).toBe(history);
  });
});

it("keeps a former session database under its owner without adopting sibling JSON", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = { agents: { ownership: "explicit", entries: { scribe: {} } } };
    const { env } = state;
    const former = state.statePath("agents", "former", "agent", "openclaw-agent.sqlite");
    const current = state.statePath("agents", "scribe", "agent", "openclaw-agent.sqlite");
    for (const path of [current, former]) {
      openOpenClawAgentDatabase({ agentId: "scribe", env, path });
    }
    await closeOpenClawAgentDatabasesAsync(state.stateDir);
    registerOpenClawAgentDatabase({ env, agentId: "scribe", path: former, schemaVersion: 1 });
    const sessions = state.statePath("agents", "former", "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    const legacy = state.statePath("agents", "former", "sessions", "sessions.json");
    fs.writeFileSync(legacy, "{}");
    expect(listExistingAgentDatabaseTargets(cfg, env)).toContainEqual({
      agentId: "scribe",
      sqlitePath: former,
      storePath: former,
    });
    const updating = listExistingAgentDatabaseTargets(cfg, {
      ...env,
      OPENCLAW_UPDATE_IN_PROGRESS: "1",
    });
    expect(updating.map((target) => target.sqlitePath)).toEqual([current]);
    const active = listExistingAgentDatabaseTargets(cfg, env, { excludeFormer: true });
    expect(active.map((target) => target.sqlitePath)).toEqual([current]);
    const log = { info() {}, warn: vi.fn() };
    await runSessionStartupMigration({ cfg, env, log });
    registerOpenClawAgentDatabase({ env, agentId: "former", path: former });
    expect(() => listExistingAgentDatabaseTargets(cfg, env)).toThrow(
      "multiple core database owners",
    );
    await runSessionStartupMigration({ cfg, env, log });
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("verify the registered owners"));
    const history = JSON.stringify({ "agent:former:main": { sessionId: "old", updatedAt: 1 } });
    fs.writeFileSync(legacy, history);
    await expect(runSessionStartupMigration({ cfg, env, log })).rejects.toThrow(
      "Legacy session store requires migration",
    );
    expect(fs.readFileSync(legacy, "utf8")).toBe(history);
  });
});

it.each(["ELOOP", "ENOTDIR"])("defers unverified startup targets on %s", async (code) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const loop = state.path("loop");
    if (code === "ELOOP") {
      fs.symlinkSync(loop, loop);
    } else {
      fs.writeFileSync(loop, "");
    }
    const warn = vi.fn();
    const exclude = createStartupSessionDatabaseExclusion(
      config({ scribe: {} }),
      state.env,
      [{ agentId: "retired", path: state.path("loop", "openclaw-agent.sqlite") }],
      warn,
    );
    const target = (agentId: string) => ({
      agentId,
      storePath: state.statePath("agents", agentId, "sessions", "sessions.json"),
    });
    expect(exclude(target("former"))).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(code));
    expect(exclude(target("scribe"))).toBe(false);
  });
});

it("reuses registry path identities across former-store owner checks", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = { agents: { ownership: "explicit", entries: { scribe: {} } } };
    const { env } = state;
    const probe = state.path("unrelated.sqlite");
    registerOpenClawAgentDatabase({ env, agentId: "other", path: probe, schemaVersion: 1 });
    const counts: number[] = [];
    for (let i = 1; i <= 4; i++) {
      const path = state.statePath("agents", "former-" + i, "agent", "openclaw-agent.sqlite");
      openOpenClawAgentDatabase({ agentId: "scribe", env, path });
      registerOpenClawAgentDatabase({ env, agentId: "scribe", path, schemaVersion: 1 });
      if (i !== 1 && i !== 4) {
        continue;
      }
      const realpath = vi.spyOn(fs.realpathSync, "native");
      try {
        expect(listExistingAgentDatabaseTargets(cfg, env)).toHaveLength(i);
        counts.push(realpath.mock.calls.filter(([file]) => file === probe).length);
      } finally {
        realpath.mockRestore();
      }
    }
    expect(counts[0]).toBeGreaterThan(0);
    expect(counts[1]).toBe(counts[0]);
  });
});

it("keeps explicit database claims through a hard link to a former folder", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agentDir = state.path("custom-agent");
    const formerDir = state.statePath("agents", "former", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(formerDir, { recursive: true });
    const custom = state.path("custom-agent", "openclaw-agent.sqlite");
    const former = state.statePath("agents", "former", "agent", "openclaw-agent.sqlite");
    fs.writeFileSync(custom, "");
    fs.linkSync(custom, former);
    const lookup = createFormerSessionDatabaseLookup(
      config({ ops: { agentDir }, scribe: {} }),
      state.env,
      [{ agentId: "scribe", path: former }],
    );
    expect(
      lookup({
        agentId: "former",
        storePath: state.statePath("agents", "former", "sessions", "sessions.json"),
      }),
    ).toBeUndefined();
  });
});

it("preserves configured claims even when both configured paths are custom", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg = config(
      { scribe: {}, former: { agentDir: state.path("custom-agent") } },
      state.path("custom-sessions", "{agentId}", "sessions.json"),
    );
    const lookup = createFormerSessionDatabaseLookup(cfg, state.env, [
      {
        agentId: "scribe",
        path: state.statePath("agents", "former", "agent", "openclaw-agent.sqlite"),
      },
    ]);
    expect(
      lookup({
        agentId: "former",
        storePath: state.statePath("agents", "former", "sessions", "sessions.json"),
      }),
    ).toBeUndefined();
  });
});

it("discovers committed owners and stores without executing host SQL", async () => {
  await withOpenClawTestState({ label: "target-discovery-worker" }, async (state) => {
    const storePath = state.path("shared.sqlite");
    const cfg = config({ main: {}, ops: {} }, storePath);
    const existing = () => existingTargets(cfg, "ops");
    await write("main", { env: state.env, storePath });
    expect(await existing()).toEqual([]);
    await write("ops", { env: state.env, storePath });
    const observed = observeHostDataSql();
    using _ = { [Symbol.dispose]: observed.restore };
    expect(await existing()).toEqual([{ agentId: "ops", storePath }]);
    expect(await knownOwners(cfg, state)).toEqual(["main", "ops"]);
    expect(await allTargets(cfg, state)).toContainEqual({ agentId: "main", storePath });
    expect(observed.queries).toEqual([]);
  });
});
it.for(["canonical", "refused unsuffixed", "refused suffixed"] as const)(
  "discovers healthy stores while a refused agent's native database open is pending (%s)",
  async (layout, { signal }) => {
    await withOpenClawTestState({ label: "target-discovery-pending-open" }, async (state) => {
      const storePath = layout === "canonical" ? undefined : state.statePath("shared.json");
      const cfg = config({ slow: {}, main: {}, ...(storePath ? { fresh: {} } : {}) }, storePath);
      const discover = () => allTargets(cfg, state);
      const targets = ["slow", "main"].map((agentId) => ({
        agentId,
        storePath: storePath ?? state.statePath("agents", agentId, "sessions", "sessions.json"),
      }));
      for (const target of targets) {
        await write(target.agentId, {
          storePath: target.storePath,
          defaultAgentId: layout === "refused unsuffixed" ? "slow" : "main",
          env: state.env,
        });
      }
      await closeOpenClawAgentDatabasesAsync(state.stateDir);
      const dbScope = { agentId: "slow", env: state.env };
      const db = resolveSqliteTargetFromSessionStorePath(targets[0]!.storePath, dbScope).path;
      const refusal = admission.createAgentDatabaseInspectionRefusal({
        agentId: dbScope.agentId,
        paths: [db],
        reason: "Database integrity check is running",
        pending: true,
      });
      admission.recordAgentDatabaseAdmissions([refusal], state);
      const [entered, release] = [createDeferredCore(), createDeferredCore()];
      const open = worker.openAgentDatabaseSqliteWorkerStore;
      const gate = vi.spyOn(worker, "openAgentDatabaseSqliteWorkerStore");
      gate.mockImplementationOnce(async (...args) => {
        entered.resolve();
        await release.promise;
        return open(...args);
      });
      const opening = admission.preparePendingAgentDatabase(
        refusal,
        { env: state.env, assertCurrent() {} },
        async () => {
          await execution.prepareOpenClawAgentDatabaseExecution({ ...dbScope, path: db }, () => {});
          expect(await discover()).toEqual(expect.arrayContaining(targets));
        },
      );
      try {
        await withinTest(entered.promise, signal);
        expect(execution.getPendingOpenClawAgentDatabasePreparation(db)).toBeDefined();
        expect(await withinTest(discover(), signal)).toEqual(targets.slice(1));
        expect(fs.existsSync(state.statePath("shared.fresh.sqlite"))).toBe(false);
      } finally {
        release.resolve();
        gate.mockRestore();
        await opening;
      }
      expect(await discover()).toEqual(expect.arrayContaining(targets));
      expect(fs.existsSync(state.statePath("shared.fresh.sqlite"))).toBe(false);
    });
  },
);

it("prepares a healthy custom agent while a sibling database is still opening", async ({
  signal,
}) => {
  await withOpenClawTestState({ label: "startup-migration-pending-sibling" }, async (state) => {
    const cfg: OpenClawConfig = {
      agents: { ownership: "explicit", entries: { healthy: {}, slow: {} } },
    };
    setRuntimeConfigSnapshot(cfg);
    for (const agentId of ["healthy", "slow"]) {
      await write(agentId, { env: state.env });
    }
    await closeOpenClawAgentDatabasesAsync(state.stateDir);
    const dbScope = { agentId: "slow", env: state.env };
    const db = state.statePath("agents", "slow", "agent", "openclaw-agent.sqlite");
    const refusal = admission.createAgentDatabaseInspectionRefusal({
      agentId: "slow",
      paths: [db],
      reason: "Database integrity check is running",
      pending: true,
    });
    admission.recordAgentDatabaseAdmissions([refusal], state);
    const [entered, release] = [createDeferredCore(), createDeferredCore()];
    const open = worker.openAgentDatabaseSqliteWorkerStore;
    const gate = vi.spyOn(worker, "openAgentDatabaseSqliteWorkerStore");
    gate.mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return open(...args);
    });
    const opening = admission.preparePendingAgentDatabase(
      refusal,
      { env: state.env, assertCurrent() {} },
      () => execution.prepareOpenClawAgentDatabaseExecution({ ...dbScope, path: db }, () => {}),
    );
    let migration: Promise<void> | undefined;
    try {
      await withinTest(entered.promise, signal);
      const handoffDatabase = vi.fn(async () => {});
      migration = runSessionStartupMigration({
        cfg,
        env: state.env,
        agentIds: new Set(["healthy"]),
        log: { info() {}, warn() {} },
        handoffDatabase,
      });
      await withinTest(migration, signal);
      expect(handoffDatabase).toHaveBeenCalledOnce();
      expect(handoffDatabase).toHaveBeenCalledWith(expect.objectContaining({ agentId: "healthy" }));
      expect(admission.readAgentDatabaseAdmissionRefusal("slow", state)).toBe(refusal);
      const warn = vi.fn();
      await withinTest(
        runSessionStartupMigration({ cfg, env: state.env, log: { info() {}, warn } }),
        signal,
      );
      expect(warn).not.toHaveBeenCalled();
      expect(
        await migrateLegacyMainSessionKeys({ cfg, env: state.env, mode: "detect" }),
      ).toMatchObject({
        complete: false,
        ledgerComplete: false,
      });
      expect(
        await migrateLegacyMainSessionKeys({
          cfg: {
            ...cfg,
            agents: { ...cfg.agents, defaults: { sessionStore: { agentId: "healthy" } } },
          },
          env: state.env,
          mode: "detect",
        }),
      ).toMatchObject({ armed: true, complete: false, ledgerComplete: false });
    } finally {
      release.resolve();
      gate.mockRestore();
      await opening;
      await migration;
    }
    expect(
      await migrateLegacyMainSessionKeys({ cfg, env: state.env, mode: "detect" }),
    ).toMatchObject({ complete: true });
  });
});
