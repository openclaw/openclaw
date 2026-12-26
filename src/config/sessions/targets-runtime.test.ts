import fs from "node:fs";
import { expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { collectCanonicalSessionRepairPlan } from "../../commands/doctor-session-canonical-candidates.js";
import { repairCanonicalSessionKeys } from "../../commands/doctor-session-canonical-keys.js";
import { listExistingAgentDatabaseTargets } from "../../infra/session-sqlite-migration-readers.js";
import * as worker from "../../infra/sqlite-worker-store.js";
import { createDeferredCore } from "../../shared/deferred.js";
import * as admission from "../../state/agent-database-admission.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import * as execution from "../../state/openclaw-agent-execution.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import * as migrationClaims from "./legacy-main-session-migration-claims.js";
import { migrateLegacyMainSessionKeys } from "./legacy-main-session-migration.js";
import { loadSessionEntryReadOnly, replaceSessionEntry } from "./session-accessor.js";
import { replaceSessionEntryInDatabase } from "./session-accessor.sqlite-entry-mutation.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { readTranscriptEventRows } from "./session-accessor.sqlite-read.js";
import { appendTranscriptEventInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import { withSessionStoreReaderInWorker } from "./session-entry-read-runtime.js";
import { resolveSqliteTargetFromSessionStorePath } from "./session-sqlite-target.js";
import { runSessionStartupMigration } from "./startup-migration-runtime.js";
import {
  listKnownSessionStoreAgentIdsAsync as knownOwners,
  resolveAllAgentSessionStoreTargetsAsync as allTargets,
  resolveExistingAgentSessionStoreTargetsAsync as existingTargets,
} from "./targets-runtime.js";
import { resolveAllAgentSessionStoreCandidateTargetsSync } from "./targets.js";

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

it("recovers a registered historical database without turning its directory into an agent", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg = config({ scribe: {} });
    const env = state.env;
    const retained = state.statePath("agents", "former", "agent", "openclaw-agent.sqlite");
    const expected = { agentId: "scribe", storePath: retained };
    for (const path of [
      state.statePath("agents", "scribe", "agent", "openclaw-agent.sqlite"),
      retained,
    ]) {
      openOpenClawAgentDatabase({ agentId: "scribe", env, path });
    }
    await closeOpenClawAgentDatabasesAsync(state.stateDir);

    const legacy = state.statePath("agents", "former", "sessions", "sessions.json");
    fs.mkdirSync(state.statePath("agents", "former", "sessions"), { recursive: true });
    fs.writeFileSync(legacy, "{}");
    expect(resolveAllAgentSessionStoreCandidateTargetsSync(cfg, { env })).toContainEqual({
      agentId: "former",
      storePath: legacy,
    });
    expect(listExistingAgentDatabaseTargets(cfg, env)).toContainEqual({
      ...expected,
      sqlitePath: retained,
    });
    expect(() =>
      resolveAllAgentSessionStoreCandidateTargetsSync(cfg, {
        env,
        recoverRegisteredDatabases: true,
        registeredDatabases: [
          { agentId: "scribe", path: retained },
          { agentId: "other", path: retained },
        ],
      }),
    ).toThrow("multiple core database owners");
    const stale = [{ agentId: "other", path: retained }];
    const live = await allTargets(cfg, { env, registeredDatabases: stale });
    expect(live).toContainEqual({
      agentId: "scribe",
      storePath: state.statePath("agents", "scribe", "sessions", "sessions.json"),
    });
    expect(() =>
      listExistingAgentDatabaseTargets(cfg, env, { registeredDatabases: stale }),
    ).toThrow("Cannot verify registered session database owner");
    const pending = listExistingAgentDatabaseTargets(cfg, env, {
      registeredDatabases: stale,
      excludedDatabasePaths: new Set([retained]),
    });
    expect(pending.map((item) => item.sqlitePath)).not.toContain(retained);
    const migration = await migrateLegacyMainSessionKeys({
      cfg: { agents: { ownership: "explicit", entries: { scribe: {} } } },
      env,
      mode: "doctor-fix",
    });
    expect(migration.outcomes).toContainEqual(
      expect.objectContaining({ kind: "legacy-json-store", paths: [legacy] }),
    );
    expect(fs.readFileSync(legacy, "utf8")).toBe("{}");
  });
});

it("keeps an unreadable registered file available for per-store Doctor diagnostics", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const file = state.statePath("agents", "former", "agent", "openclaw-agent.sqlite");
    openOpenClawAgentDatabase({ agentId: "scribe", env: state.env });
    await closeOpenClawAgentDatabasesAsync(state.stateDir);
    fs.mkdirSync(state.agentDir("former"), { recursive: true });
    fs.writeFileSync(file, "unreadable SQLite fixture");
    const targets = listExistingAgentDatabaseTargets(config({ scribe: {} }), state.env, {
      registeredDatabases: [{ agentId: "scribe", path: file }],
    });
    expect(targets).toContainEqual({
      agentId: "former",
      sqlitePath: file,
      storePath: state.statePath("agents", "former", "sessions", "sessions.json"),
    });
    expect(fs.readFileSync(file, "utf8")).toBe("unreadable SQLite fixture");
  });
});

it("reads and migrates a historical main claim once under its verified owner", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = { agents: { ownership: "explicit", entries: { scribe: {} } } };
    const env = state.env;
    const agentId = "scribe";
    const path = state.statePath("agents", "former", "agent", "openclaw-agent.sqlite");
    const active = state.statePath("agents", "scribe", "agent", "openclaw-agent.sqlite");
    const sessionKey = "agent:main:main";
    const entry = { sessionId: "retained", updatedAt: 1 };
    openOpenClawAgentDatabase({ agentId, env, path: active });
    openOpenClawAgentDatabase({ agentId, env, path });
    runOpenClawAgentWriteTransaction((db) => replaceSessionEntryInDatabase(db, sessionKey, entry), {
      agentId,
      env,
      path,
    });
    await closeOpenClawAgentDatabasesAsync(state.stateDir);

    const scope = { agentId, env, storePath: path };
    await withSessionStoreReaderInWorker(scope, async ({ reader }) => {
      const read = await reader.readEntryResult({
        scope: { ...scope, sessionKey, databaseAgentId: agentId },
      });
      expect(read.ok && read.value).toMatchObject({ sessionId: entry.sessionId });
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      await migrateLegacyMainSessionKeys({ cfg, env, mode: "doctor-fix" });
      expect(await migrateLegacyMainSessionKeys({ cfg, env, mode: "detect" })).toMatchObject({
        complete: true,
        ledgerComplete: true,
      });
      expect(loadSessionEntryReadOnly({ ...scope, sessionKey })).toBeUndefined();
      expect(
        loadSessionEntryReadOnly({ ...scope, storePath: active, sessionKey: "agent:scribe:main" }),
      ).toMatchObject({ sessionId: entry.sessionId });
    }
  });
});

it("keeps historical conflicts separate from a recovery key already in the active store", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = { agents: { ownership: "explicit", entries: { scribe: {} } } };
    const env = state.env;
    const agentId = "scribe";
    const active = state.statePath("agents", "scribe", "agent", "openclaw-agent.sqlite");
    const retained = state.statePath("agents", "former", "agent", "openclaw-agent.sqlite");
    const seed = (path: string, key: string, sessionId: string) => {
      openOpenClawAgentDatabase({ agentId, env, path });
      runOpenClawAgentWriteTransaction(
        (db) =>
          writeSessionEntry(
            db,
            key,
            { sessionId, updatedAt: 1 },
            { allowStoredAliases: true, previousEntry: null },
          ),
        { agentId, env, path },
      );
    };
    seed(active, "agent:scribe:chat", "current");
    seed(active, "agent:scribe:legacy-main-conflict-1", "prior");
    seed(active, "agent:scribe:legacy-main-conflict-2 ", "prior-alias");
    seed(retained, "agent:main:chat", "historical");
    await closeOpenClawAgentDatabasesAsync(state.stateDir);
    for (let attempt = 0; attempt < 2; attempt++) {
      await migrateLegacyMainSessionKeys({ cfg, env, mode: "doctor-fix" });
      await repairCanonicalSessionKeys({ cfg, env, apply: true });
      const read = (suffix: string) =>
        loadSessionEntryReadOnly({
          agentId,
          env,
          storePath: active,
          sessionKey: `agent:scribe:${suffix}`,
        })?.sessionId;
      expect(
        ["chat", "legacy-main-conflict-1", "legacy-main-conflict-2", "legacy-main-conflict-3"].map(
          read,
        ),
      ).toEqual(["current", "prior", "prior-alias", "historical"]);
    }
  });
});

it.each([
  "distinct",
  "copy",
  "archive",
  "interrupted",
  "shared generation",
  "copies",
  "overlap",
  "alias",
  "external child",
  "newer target",
  "reset parent",
  "large family",
] as const)("preserves recovery identities across consolidation (%s)", async (scenario) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = { agents: { ownership: "explicit", entries: { scribe: {} } } };
    const env = state.env;
    const agentId = "scribe";
    const active = state.statePath("agents", "scribe", "agent", "openclaw-agent.sqlite");
    const retained = state.statePath("agents", "former", "agent", "openclaw-agent.sqlite");
    const key = (n: number) => `agent:scribe:legacy-main-conflict-${n}`;
    const files =
      scenario === "alias" || scenario === "large family" ? [active] : [active, retained];
    if (scenario === "copies") {
      files.push(state.statePath("agents", "older", "agent", "openclaw-agent.sqlite"));
    }
    for (const path of files) {
      openOpenClawAgentDatabase({ agentId, env, path });
      runOpenClawAgentWriteTransaction(
        (database) => {
          if (path === active) {
            database.db
              .prepare(
                "INSERT INTO session_transcript_archives (session_id,generation,session_key,reason,encoding,archive_blob,archive_sha256,archive_name,created_at,published_at) VALUES (?, 'generation', ?, 'deleted', 'identity', ?, ?, ?, 1, 1)",
              )
              .run("archived", key(2), Buffer.of(0), "0".repeat(64), "history.jsonl");
            replaceSessionEntryInDatabase(database, key(1), {
              sessionId: "current",
              updatedAt: 1,
            });
            if (scenario === "external child") {
              replaceSessionEntryInDatabase(database, "agent:scribe:separate", {
                sessionId: "separate",
                parentSessionKey: key(1),
                parentSessionId: "historical",
                spawnedBy: key(5),
                updatedAt: 2,
              });
              replaceSessionEntryInDatabase(database, "agent:scribe:external", {
                sessionId: "external",
                parentSessionKey: key(1),
                parentSessionId: "historical",
                spawnedBy: key(1),
                spawnedBySessionId: "historical",
                forkSource: { sessionKey: key(1), sessionId: "historical" },
                updatedAt: 2,
              });
            }
            if (scenario === "reset parent") {
              replaceSessionEntryInDatabase(database, "agent:scribe:early", {
                sessionId: "early",
                parentSessionKey: key(1),
                parentSessionId: "first",
                spawnedBy: key(1),
                spawnedBySessionId: "first",
                forkSource: { sessionKey: key(1), sessionId: "first" },
                updatedAt: 2,
              });
            }
            if (scenario === "alias" || scenario === "large family") {
              writeSessionEntry(
                database,
                key(1) + " ",
                {
                  sessionId: "historical",
                  updatedAt: 1,
                },
                { allowStoredAliases: true, previousEntry: null },
              );
            }
            if (scenario === "interrupted") {
              writeSessionEntry(
                database,
                "agent:scribe:resumed",
                {
                  sessionId: "resumed",
                  parentSessionKey: "legacy-main-conflict-3",
                  updatedAt: 2,
                },
                { allowStoredAliases: true, previousEntry: null },
              );
              for (let i = 0; i < 64; i++) {
                replaceSessionEntryInDatabase(database, `agent:scribe:existing-${i}`, {
                  sessionId: `existing-${i}`,
                  parentSessionKey: key(3),
                  updatedAt: 2,
                });
              }
            }
            if (scenario === "interrupted" || scenario === "overlap") {
              replaceSessionEntryInDatabase(database, key(3), {
                sessionId: "historical",
                updatedAt: 1,
              });
            }
            if (scenario === "large family") {
              for (let i = 0; i < 65; i++) {
                replaceSessionEntryInDatabase(database, `agent:scribe:dependent-${i}`, {
                  sessionId: `child-${i}`,
                  parentSessionKey: key(1),
                  parentSessionId: "historical",
                  updatedAt: 2,
                });
              }
            }
            if (scenario === "archive") {
              replaceSessionEntryInDatabase(database, "agent:scribe:chat", {
                sessionId: "winner",
                updatedAt: 2,
              });
            }
          } else {
            if (scenario === "reset parent") {
              replaceSessionEntryInDatabase(database, key(1), { sessionId: "first", updatedAt: 1 });
              replaceSessionEntryInDatabase(database, key(1), {
                sessionId: "second",
                previousSessionId: "first",
                updatedAt: 2,
              });
            }
            replaceSessionEntryInDatabase(
              database,
              scenario === "archive" ? "agent:main:chat" : key(1),
              {
                sessionId: scenario === "copy" ? "current" : "historical",
                ...(scenario === "reset parent" ? { previousSessionId: "second" } : {}),
                ...(scenario === "shared generation" ? { previousSessionId: "current" } : {}),
                updatedAt: 1,
              },
            );
            if (scenario === "overlap") {
              replaceSessionEntryInDatabase(database, key(3), { sessionId: "third", updatedAt: 1 });
              replaceSessionEntryInDatabase(database, "agent:scribe:independent", {
                sessionId: "independent",
                updatedAt: 2,
              });
            }
            if (scenario === "newer target") {
              writeSessionEntry(
                database,
                key(3),
                {
                  sessionId: "historical",
                  label: "Latest",
                  updatedAt: 3,
                },
                { allowStoredAliases: true, previousEntry: null },
              );
            }
            if (scenario === "distinct") {
              writeSessionEntry(
                database,
                "short",
                {
                  sessionId: "short",
                  parentSessionKey: key(1),
                  updatedAt: 2,
                },
                { allowStoredAliases: true, previousEntry: null },
              );
              replaceSessionEntryInDatabase(database, "agent:scribe:linked", {
                sessionId: "linked",
                spawnedBy: key(1),
                parentSessionId: "current",
                updatedAt: 2,
              });
              replaceSessionEntryInDatabase(database, "agent:scribe:child", {
                sessionId: "child",
                parentSessionKey: key(1),
                updatedAt: 2,
              });
            }
          }
        },
        { agentId, env, path },
      );
    }
    await closeOpenClawAgentDatabasesAsync(state.stateDir);
    if (scenario === "overlap") {
      expect(await repairCanonicalSessionKeys({ cfg, env, apply: true })).toMatchObject({
        deferredRecoveryGroups: 2,
      });
      expect(
        loadSessionEntryReadOnly({
          agentId,
          env,
          storePath: active,
          sessionKey: "agent:scribe:independent",
        })?.sessionId,
      ).toBe("independent");
      for (const [storePath, expected] of [
        [active, ["current", "historical"]],
        [retained, ["historical", "third"]],
      ] as const) {
        expect(
          [1, 3].map(
            (n) =>
              loadSessionEntryReadOnly({ agentId, env, storePath, sessionKey: key(n) })?.sessionId,
          ),
        ).toEqual(expected);
      }
      return;
    }
    if (scenario === "large family") {
      const plan = collectCanonicalSessionRepairPlan(
        { cfg, env },
        listExistingAgentDatabaseTargets(cfg, env),
      );
      expect(plan.preparation.length).toBeLessThanOrEqual(64);
    }
    if (scenario === "shared generation") {
      expect(await repairCanonicalSessionKeys({ cfg, env, apply: true })).toMatchObject({
        deferredRecoveryGroups: 1,
      });
      return;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      await migrateLegacyMainSessionKeys({ cfg, env, mode: "doctor-fix" });
      const result = await repairCanonicalSessionKeys({ cfg, env, apply: true });
      expect(result.deferredRecoveryGroups).toBeUndefined();
      if (scenario === "distinct" || scenario === "interrupted") {
        const id = scenario === "distinct" ? "short" : "resumed";
        expect(
          loadSessionEntryReadOnly({
            agentId,
            env,
            storePath: active,
            sessionKey: `agent:scribe:${id}`,
          }),
        ).toMatchObject({
          sessionId: id,
          parentSessionKey: key(3),
        });
      }
      if (scenario === "interrupted") {
        expect(
          loadSessionEntryReadOnly({ agentId, env, storePath: retained, sessionKey: key(1) }),
        ).toBeUndefined();
      }
      if (scenario === "reset parent") {
        expect(
          loadSessionEntryReadOnly({
            agentId,
            env,
            storePath: active,
            sessionKey: "agent:scribe:early",
          }),
        ).toMatchObject({
          parentSessionKey: key(3),
          parentSessionId: "first",
          spawnedBy: key(3),
          spawnedBySessionId: "first",
          forkSource: { sessionKey: key(3), sessionId: "first" },
        });
      }
      if (scenario === "large family") {
        expect(
          loadSessionEntryReadOnly({
            agentId,
            env,
            storePath: active,
            sessionKey: "agent:scribe:dependent-64",
          })?.parentSessionKey,
        ).toBe(key(3));
      }
      if (scenario === "external child") {
        expect(
          loadSessionEntryReadOnly({
            agentId,
            env,
            storePath: active,
            sessionKey: "agent:scribe:separate",
          }),
        ).toMatchObject({
          parentSessionKey: key(3),
          parentSessionId: "historical",
          spawnedBy: key(5),
        });
        expect(
          loadSessionEntryReadOnly({
            agentId,
            env,
            storePath: active,
            sessionKey: "agent:scribe:external",
          }),
        ).toMatchObject({
          parentSessionKey: key(3),
          parentSessionId: "historical",
          spawnedBy: key(3),
          spawnedBySessionId: "historical",
          forkSource: { sessionKey: key(3), sessionId: "historical" },
        });
      }
      if (scenario === "newer target") {
        expect(
          loadSessionEntryReadOnly({ agentId, env, storePath: active, sessionKey: key(3) })?.label,
        ).toBe("Latest");
      }
      if (scenario === "alias") {
        expect(result.repairedGroups).toBe(attempt === 0 ? 1 : 0);
        const db = openOpenClawAgentDatabase({ agentId, env, path: active });
        expect(
          db.db
            .prepare("SELECT session_key FROM session_windows WHERE session_id = ?")
            .get("current")?.session_key,
        ).toBe(key(1));
        expect(
          db.db
            .prepare("SELECT session_key FROM session_windows WHERE session_id = ?")
            .get("historical")?.session_key,
        ).toBe(key(3));
      }
      const read = (n: number) =>
        loadSessionEntryReadOnly({ agentId, env, storePath: active, sessionKey: key(n) })
          ?.sessionId;
      expect([1, 2, 3, 4].map(read)).toEqual([
        "current",
        undefined,
        scenario === "copy" ? undefined : "historical",
        undefined,
      ]);
      if (scenario === "distinct") {
        expect(
          loadSessionEntryReadOnly({
            agentId,
            env,
            storePath: active,
            sessionKey: "agent:scribe:linked",
          })?.spawnedBy,
        ).toBe(key(1));
        expect(
          loadSessionEntryReadOnly({
            agentId,
            env,
            storePath: active,
            sessionKey: "agent:scribe:child",
          })?.parentSessionKey,
        ).toBe(key(3));
      }
    }
  });
});

it.each(["stored alias", "third store"] as const)(
  "defers an unsafe key-only dependency without blocking independent repair (%s)",
  async (scenario) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const cfg: OpenClawConfig = { agents: { ownership: "explicit", entries: { scribe: {} } } };
      const env = state.env;
      const agentId = "scribe";
      const store = (name: string) => {
        const path = state.statePath("agents", name, "agent", "openclaw-agent.sqlite");
        return openOpenClawAgentDatabase({ agentId, env, path });
      };
      const active = store("scribe");
      const historical = store("former");
      const children = scenario === "stored alias" ? historical : store("older");
      const canonical = "agent:scribe:legacy-main-conflict-1";
      const parent = scenario === "stored alias" ? canonical : "legacy-main-conflict-1";
      const child = "agent:scribe:child";
      const linked = scenario === "stored alias" ? child + " " : child;
      const seed = (db: typeof active, key: string, id: string, parentSessionKey?: string) => {
        runOpenClawAgentWriteTransaction(
          (database) =>
            writeSessionEntry(
              database,
              key,
              { sessionId: id, updatedAt: 1, label: id, parentSessionKey },
              { allowStoredAliases: true, previousEntry: null },
            ),
          { agentId, env, path: db.path },
        );
      };
      seed(active, canonical, "current");
      seed(historical, parent, "previous");
      if (scenario === "stored alias") {
        seed(children, child, "other");
      }
      seed(children, linked, "linked", parent);
      seed(historical, "agent:scribe:independent", "independent");
      const snapshot = () =>
        [...new Set([active, historical, children])].map((db) =>
          db.db
            .prepare(
              "SELECT session_key,current_session_id,parent_session_key,entry_json FROM session_nodes WHERE session_key <> ? ORDER BY session_key",
            )
            .all("agent:scribe:independent"),
        );
      const original = snapshot();
      for (let pass = 0; pass < 2; pass++) {
        const result = await repairCanonicalSessionKeys({ cfg, env, apply: true });
        expect(snapshot()).toEqual(original);
        expect(result.deferredRecoveryGroups).toBe(1);
        expect(result.repairedGroups).toBe(pass === 0 ? 1 : 0);
        expect(
          loadSessionEntryReadOnly({
            agentId,
            env,
            storePath: active.path,
            sessionKey: "agent:scribe:independent",
          })?.sessionId,
        ).toBe("independent");
      }
    });
  },
);

it.each([
  "reordered events",
  "ordinary key",
  "saved tab",
  "receipt",
  "delivery",
  "cold archive",
  "different metadata",
  "legacy parent",
  "legacy JSON",
  "legacy only",
  "legacy cold",
  "legacy child",
  "renamed destination",
  "renamed previous generation",
  "renamed foreign",
  "renamed malformed",
] as const)(
  "keeps divergent retained histories readable across Doctor passes (%s)",
  async (scenario) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const cfg: OpenClawConfig = { agents: { ownership: "explicit", entries: { scribe: {} } } };
      const env = state.env;
      const agentId = "scribe";
      const legacy = scenario.startsWith("legacy ");
      const renamed = scenario.startsWith("renamed ");
      const foreign = scenario === "renamed foreign";
      if (foreign) {
        cfg.agents = { ownership: "explicit", entries: { scribe: {}, editor: {} } };
      }
      const suffix = scenario === "legacy JSON" ? "main" : "chat";
      if (scenario === "legacy JSON") {
        cfg.session = { mainKey: "work" };
      }
      const current =
        renamed || scenario === "legacy only"
          ? "agent:scribe:renamed"
          : legacy || scenario === "ordinary key"
            ? `agent:scribe:${suffix}`
            : "agent:scribe:legacy-main-conflict-1";
      const previous = legacy
        ? `agent:main:${suffix}`
        : foreign
          ? "agent:scribe:legacy-main-conflict-1"
          : renamed
            ? "agent:scribe:chat"
            : current;
      const directories =
        scenario === "ordinary key"
          ? ["earlier", "former"]
          : ["scribe", foreign ? "editor" : "former"];
      const stores = directories.map((directory, index) => {
        const path = state.statePath("agents", directory, "agent", "openclaw-agent.sqlite");
        const sessionId =
          (legacy || scenario === "renamed malformed") && index ? "historical" : "shared";
        const sessionKey = index ? previous : current;
        const scope = { agentId: foreign && index ? "editor" : agentId, env, path };
        const db = openOpenClawAgentDatabase(scope);
        runOpenClawAgentWriteTransaction((database) => {
          if (scenario === "ordinary key" && !index) {
            replaceSessionEntryInDatabase(database, "agent:scribe:grandchild", {
              sessionId: "grandchild",
              updatedAt: 1,
              spawnedBy: "agent:scribe:before",
            });
            replaceSessionEntryInDatabase(database, "agent:scribe:before", {
              sessionId: "before",
              updatedAt: 1,
              parentSessionKey: current,
            });
          }
          writeSessionEntry(
            database,
            sessionKey,
            {
              sessionId,
              updatedAt: 1,
              label: scenario === "different metadata" ? directory : "same",
            },
            { allowStoredAliases: true, previousEntry: null },
          );
          const events =
            index && (renamed || scenario === "reordered events" || scenario === "ordinary key")
              ? ["second", "first"]
              : ["first", "second"];
          for (const id of events) {
            appendTranscriptEventInTransaction(
              database,
              { agentId: scope.agentId, path, sessionId, sessionKey },
              { type: "message", id },
              { allowStoredAlias: true },
            );
          }
          if (!index && scenario === "renamed previous generation") {
            replaceSessionEntryInDatabase(database, sessionKey, {
              sessionId: "newer",
              previousSessionId: sessionId,
              updatedAt: 2,
            });
          }
          if (index) {
            if (scenario === "renamed malformed") {
              database.db
                .prepare(
                  "UPDATE session_windows SET previous_session_id='shared' WHERE session_id=?",
                )
                .run(sessionId);
              database.db
                .prepare(
                  "UPDATE session_nodes SET entry_json='{', entry_valid=0 WHERE session_key=?",
                )
                .run(sessionKey);
            }
            if (scenario === "delivery") {
              database.db.exec(
                "INSERT INTO conversations (conversation_id, channel, account_id, kind, peer_id, delivery_target, metadata_json, created_at, updated_at) VALUES ('chat','webchat','default','direct','peer','peer','{}',1,1)",
              );
              database.db
                .prepare(
                  "INSERT INTO conversation_deliveries (operation_id, operation_kind, conversation_id, source_session_key, message_hash, status, created_at, updated_at) VALUES ('receipt','turn','chat',?,'message','sent',1,1)",
                )
                .run(sessionKey);
            }
            if (scenario === "receipt") {
              database.db
                .prepare(
                  "INSERT INTO session_input_completions(session_key,session_id,idempotency_key,run_id,request_hash,outcome_json,succeeded,completed_at) VALUES (?, ?, 'input', 'run', 'request', '{}', 1, 1)",
                )
                .run(sessionKey, sessionId);
            }
            if (scenario === "saved tab") {
              database.db
                .prepare(
                  "INSERT INTO board_tabs (session_key, tab_id, title, position, created_by, revision) VALUES (?, 'plan', 'Plan', 0, 'user', 1)",
                )
                .run(sessionKey);
            }
            if (scenario === "cold archive" || scenario === "legacy cold") {
              // A deferred collision must not even require the external file to be mounted.
              database.db
                .prepare(
                  "INSERT INTO session_transcript_cold_archives (session_id,generation,archive_name,archive_sha256,event_count,raw_bytes,archive_bytes,last_seq,archived_at,storage) VALUES (?, 'generation', ?, ?, 2, 1, 1, 1, 1, 'file')",
                )
                .run(sessionId, "a".repeat(64) + ".jsonl.zst", "a".repeat(64));
            }
            if (legacy) {
              replaceSessionEntryInDatabase(
                database,
                scenario === "legacy child" ? "agent:main:child" : "agent:scribe:child",
                {
                  sessionId: "child",
                  updatedAt: 1,
                  parentSessionKey: previous,
                  spawnedBy: previous,
                },
              );
              if (scenario === "legacy JSON") {
                database.db
                  .prepare(
                    "UPDATE session_nodes SET parent_session_key=NULL, spawned_by=NULL WHERE session_key=?",
                  )
                  .run("agent:scribe:child");
              }
            }
            replaceSessionEntryInDatabase(database, "agent:scribe:independent", {
              sessionId: "independent",
              updatedAt: 1,
            });
          }
        }, scope);
        return { db, sessionId };
      });
      const snapshot = () =>
        stores.map(({ db, sessionId }) => ({
          entries: db.db
            .prepare(
              "SELECT session_key, current_session_id, entry_json, parent_session_key, spawned_by FROM session_nodes WHERE session_key <> ? ORDER BY session_key",
            )
            .all("agent:scribe:independent"),
          tabs: db.db
            .prepare("SELECT session_key, tab_id, title FROM board_tabs ORDER BY tab_id")
            .all(),
          receipts: db.db.prepare("SELECT * FROM session_input_completions").all(),
          windows: db.db
            .prepare(
              "SELECT session_key, session_id FROM session_windows WHERE session_id <> 'independent' ORDER BY session_id",
            )
            .all(),
          deliveries: db.db.prepare("SELECT * FROM conversation_deliveries").all(),
          events:
            readSessionColdTranscript(db.db, sessionId) ??
            readTranscriptEventRows(db, sessionId).map((row) => row.eventJson),
        }));
      const original = snapshot();
      for (let pass = 0; pass < 2; pass++) {
        const migration = await migrateLegacyMainSessionKeys({ cfg, env, mode: "doctor-fix" });
        using compare = vi.spyOn(migrationClaims, "readComparisonClaim");
        const result = await repairCanonicalSessionKeys({
          cfg,
          env,
          apply: true,
          legacyMigration: migration,
        });
        expect(snapshot()).toEqual(original);
        expect(result.repairedGroups).toBe(pass === 0 ? 1 : 0);
        if (legacy) {
          expect(migration.complete).toBe(false);
          expect(migration.warnings.join(" ")).toContain("parent");
        } else {
          expect(result.deferredRecoveryGroups).toBe(1);
          expect(compare).toHaveBeenCalledTimes(renamed ? 0 : 2);
        }
      }
    });
  },
);

it("keeps conflicting global sessions scoped to their owner and repairs proven aliases", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = {
      agents: { ownership: "explicit", entries: { scribe: {}, editor: {} } },
    };
    const env = state.env;
    const seed = (agentId: string, directory: string) => {
      const path = state.statePath("agents", directory, "agent", "openclaw-agent.sqlite");
      const scope = { env, agentId, path };
      const db = openOpenClawAgentDatabase(scope);
      runOpenClawAgentWriteTransaction((database) => {
        replaceSessionEntryInDatabase(database, "global", { sessionId: directory, updatedAt: 1 });
        if (agentId === "scribe") {
          const key = directory === agentId ? "agent:scribe:notes" : "notes";
          writeSessionEntry(
            database,
            key,
            { sessionId: "notes", updatedAt: 1 },
            { allowStoredAliases: true, previousEntry: null },
          );
          database.db
            .prepare(
              "INSERT INTO board_tabs (session_key, tab_id, title, position, created_by, revision) VALUES (?, 'plan', 'Plan', 0, 'user', 1)",
            )
            .run(key);
          database.db
            .prepare(
              "INSERT INTO heartbeat_outcomes (session_key, run_session_key, outcome, summary, occurred_at, updated_at) VALUES (?, ?, 'done', 'Done', 1, 1)",
            )
            .run(key, key);
          database.db
            .prepare(
              "INSERT INTO session_pending_inputs (seq,input_id,session_key,session_id,idempotency_key,run_id,request_hash,message_json,lifecycle_generation,state,accepted_at) VALUES (?,'input',?,'notes','once','run','request','{}','generation','queued',1)",
            )
            .run(directory === agentId ? 5 : 10, key);
        } else {
          writeSessionEntry(
            database,
            "agent:scribe:misplaced",
            { sessionId: "linked", parentSessionKey: "global", updatedAt: 1 },
            { allowStoredAliases: true, previousEntry: null },
          );
        }
      }, scope);
      return db.db;
    };
    const current = seed("scribe", "scribe");
    const former = seed("scribe", "former");
    const prior = seed("editor", "prior");
    await repairCanonicalSessionKeys({ cfg, env, apply: true });
    expect(prior.prepare("SELECT session_key FROM session_nodes").all()).toEqual([
      { session_key: "agent:scribe:misplaced" },
    ]);
    expect(
      current
        .prepare("SELECT current_session_id FROM session_nodes WHERE session_key='global'")
        .get(),
    ).toMatchObject({ current_session_id: "scribe" });
    expect(
      former.prepare("SELECT session_key, current_session_id FROM session_nodes").all(),
    ).toEqual([{ session_key: "global", current_session_id: "former" }]);
    expect(current.prepare("SELECT session_key, title FROM board_tabs").all()).toEqual([
      { session_key: "agent:scribe:notes", title: "Plan" },
    ]);
    expect(
      loadSessionEntryReadOnly({ agentId: "editor", env, sessionKey: "global" })?.sessionId,
    ).toBe("prior");
  });
});

it("splits 65 independent recovery renames across bounded transactions", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = { agents: { ownership: "explicit", entries: { scribe: {} } } };
    const env = state.env;
    const path = state.statePath("agents", "scribe", "agent", "openclaw-agent.sqlite");
    const scope = { agentId: "scribe", env, path };
    const store = openOpenClawAgentDatabase(scope);
    const ids = new Set<string>();
    runOpenClawAgentWriteTransaction((db) => {
      for (let i = 1; i <= 65; i++) {
        for (const suffix of ["", " "]) {
          const sessionId = `recovery-${i}-${suffix ? "old" : "active"}`;
          ids.add(sessionId);
          writeSessionEntry(
            db,
            `agent:scribe:legacy-main-conflict-${i}${suffix}`,
            { sessionId, updatedAt: 1 },
            { allowStoredAliases: true, previousEntry: null },
          );
        }
      }
    }, scope);
    const plan = collectCanonicalSessionRepairPlan(
      { cfg, env },
      listExistingAgentDatabaseTargets(cfg, env),
    );
    expect(plan.preparation).toHaveLength(64);
    expect(await repairCanonicalSessionKeys({ cfg, env, apply: true })).toMatchObject({
      repairBatches: 2,
      repairedGroups: 65,
    });
    const rows = store.db.prepare("SELECT current_session_id FROM session_nodes").all();
    expect(new Set(rows.map((row) => row.current_session_id))).toEqual(ids);
    expect(await repairCanonicalSessionKeys({ cfg, env, apply: true })).toMatchObject({
      foundGroups: 0,
    });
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
