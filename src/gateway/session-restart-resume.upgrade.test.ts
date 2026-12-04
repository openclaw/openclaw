// Keep host service effects isolated while exercising Doctor's real migration flow.
import "../flows/doctor-health.test-support.js";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { createHotSqliteRollbackJournal } from "../../test/helpers/sqlite-hot-journal.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { restoreSubagentRunsFromDisk } from "../agents/subagents/registry/subagent-registry-persistence.js";
import { clearSubagentRunsReadCacheForTest } from "../agents/subagents/registry/subagent-registry-state.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import * as doctorConfigFlow from "../commands/doctor-config-flow.js";
import { prepareDoctorDatabasePreflight } from "../commands/doctor-database-preflight.js";
import { prepareDoctorMigrationBackups } from "../commands/doctor-heartbeat-migration-backup.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { runDoctorHealthFlow } from "../flows/doctor-health.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import * as sqliteSource from "../infra/sqlite-snapshot-source.js";
import { getOpenClawAgentMigrationSchema } from "../state/openclaw-agent-schema-history.js";
import { stateV22Schema } from "../state/openclaw-historical-imports.test-support.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "../state/openclaw-schema-versions.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { getOpenClawStatePredecessorSchema } from "../state/openclaw-state-schema-runtime.js";
import { discoverDatabases } from "../state/state-upgrade-databases.js";
import { planLegacyYieldRestartUpgrade } from "../state/state-upgrade-restart-yields.js";
import { upgradeStateDirectory } from "../state/state-upgrade.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { VERSION } from "../version.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { resumeMarkedSessions } from "./session-restart-resume.js";

const { mocks: doctorMocks, createDoctorRuntime } =
  await import("../flows/doctor-health.test-support.js");

type ReleasedYieldCase = {
  source: "message" | "interrupted" | "shared-message";
  writer: "released" | "released-11.1" | "current" | "versionless" | "current-agent";
  requester:
    | "none"
    | "current"
    | "revoked"
    | "required-no-source"
    | "wrong-run"
    | "invalid"
    | "conflicting-cohort"
    | "conflicting-root";
  recovered: boolean;
  restartScope?: string;
  journal?: "state" | "agent";
  entry?: "doctor" | "doctor-version";
  cohort?:
    | "retired-member"
    | "invalid-member"
    | "same-source"
    | "settled-history"
    | "delivered-member";
  unrelatedStore?: "unreadable";
};

it.for([
  { source: "message", writer: "released", requester: "none", recovered: true },
  { source: "interrupted", writer: "released", requester: "none", recovered: true },
  { source: "shared-message", writer: "released", requester: "none", recovered: true },
  { source: "message", writer: "current", requester: "none", recovered: false },
  { source: "message", writer: "versionless", requester: "none", recovered: false },
  { source: "message", writer: "current-agent", requester: "none", recovered: false },
  { source: "interrupted", writer: "released", requester: "current", recovered: true },
  { source: "interrupted", writer: "released-11.1", requester: "current", recovered: true },
  { source: "interrupted", writer: "released", requester: "revoked", recovered: false },
  { source: "interrupted", writer: "released", requester: "required-no-source", recovered: false },
  { source: "interrupted", writer: "released", requester: "wrong-run", recovered: false },
  { source: "interrupted", writer: "released", requester: "invalid", recovered: false },
  { source: "interrupted", writer: "released", requester: "conflicting-cohort", recovered: false },
  { source: "interrupted", writer: "released", requester: "conflicting-root", recovered: false },
  { source: "interrupted", writer: "current", requester: "current", recovered: false },
  {
    source: "interrupted",
    writer: "released",
    requester: "none",
    recovered: false,
    restartScope: "successor-scope",
  },
  {
    source: "interrupted",
    writer: "released",
    requester: "current",
    recovered: true,
    journal: "state",
  },
  {
    source: "interrupted",
    writer: "released",
    requester: "current",
    recovered: true,
    journal: "agent",
    cohort: "same-source",
  },
  {
    source: "interrupted",
    writer: "released",
    requester: "current",
    recovered: true,
    entry: "doctor",
  },
  {
    source: "interrupted",
    writer: "released",
    requester: "current",
    recovered: true,
    cohort: "retired-member",
  },
  {
    source: "interrupted",
    writer: "released",
    requester: "current",
    recovered: true,
    cohort: "settled-history",
  },
  {
    source: "interrupted",
    writer: "released",
    requester: "current",
    recovered: true,
    cohort: "delivered-member",
  },
  {
    source: "interrupted",
    writer: "released",
    requester: "current",
    recovered: false,
    cohort: "invalid-member",
  },
  {
    source: "interrupted",
    writer: "released",
    requester: "current",
    recovered: true,
    entry: "doctor-version",
    unrelatedStore: "unreadable",
  },
] as const)(
  "preserves only qualified released requester yields: %j",
  ({
    source,
    writer,
    requester,
    recovered,
    restartScope,
    journal,
    entry,
    cohort,
    unrelatedStore,
  }: ReleasedYieldCase) =>
    withOpenClawTestState(
      {
        scenario: "minimal",
        prepareProfileCatalog: false,
        env: {
          OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1",
          OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE: restartScope,
        },
      },
      async (state) => {
        const storePath =
          source === "shared-message" ? state.statePath("shared.sqlite") : undefined;
        const agentId = storePath ? "other" : "main";
        const waiting = source !== "interrupted";
        const hasRecordedRequester = requester !== "none" && requester !== "required-no-source";
        const cfg: OpenClawConfig = {
          gateway: {
            mode: "local" as const,
            ...(hasRecordedRequester
              ? {
                  roles: {
                    default: "writer",
                    definitions: {
                      writer: {
                        scopes: ["operator.read", "operator.write"],
                        agents: "*" as const,
                        sessions: { others: "write" as const },
                      },
                      reader: {
                        scopes: ["operator.read"],
                        agents: "*" as const,
                        sessions: { others: "view" as const },
                      },
                    },
                  },
                }
              : {}),
          },
          plugins: { enabled: false },
          agents: {
            ...(unrelatedStore ? { ownership: "explicit" as const } : {}),
            entries: {
              main: {},
              ...(storePath ? { other: {} } : {}),
              ...(unrelatedStore ? { unrelated: {} } : {}),
            },
          },
          ...(storePath ? { session: { store: storePath } } : {}),
        };
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        const agentPath = storePath ?? path.join(state.agentDir(), "openclaw-agent.sqlite");
        const sharedPath = state.statePath("state", "openclaw.sqlite");
        const unrelatedPath = unrelatedStore
          ? state.statePath("agents", "unrelated", "agent", "openclaw-agent.sqlite")
          : undefined;
        const unrelatedBytes = "unreadable unrelated SQLite fixture";
        if (unrelatedPath) {
          fs.mkdirSync(path.dirname(unrelatedPath), { recursive: true });
          fs.writeFileSync(unrelatedPath, unrelatedBytes);
        }
        fs.mkdirSync(path.dirname(agentPath), { recursive: true });
        fs.mkdirSync(path.dirname(sharedPath), { recursive: true });
        const target = { agentId, sessionKey: `agent:${agentId}:dashboard:stable-root`, storePath };
        const runId = "stable-root-run";
        const childRunId = "stable-child-run";
        const childRunIds =
          requester === "conflicting-cohort" ||
          cohort === "invalid-member" ||
          cohort === "same-source" ||
          cohort === "delivered-member"
            ? [childRunId, "stable-other-child-run"]
            : [childRunId];
        const historyRunId =
          cohort === "settled-history" ? "stable-delivered-history-run" : undefined;
        const storedRunIds = [...childRunIds, ...(historyRunId ? [historyRunId] : [])];
        let historyPayload: string | undefined;
        // The released writer removes retired rows while retaining the original wake identity.
        const batchRunIds =
          cohort === "retired-member" ? [...childRunIds, "stable-retired-child-run"] : childRunIds;
        const recordedRequester = !hasRecordedRequester
          ? undefined
          : {
              version: requester === "invalid" ? 2 : 1,
              agentId,
              sessionKey: target.sessionKey,
              sessionId: "stable-root",
              lifecycleRevision: "stable-revision",
              sourceRunId: requester === "wrong-run" ? "another-root-run" : runId,
              snapshot: {
                profileId: "released-requester",
                scopes: ["operator.read", "operator.write"],
                assignedRole: "writer",
                githubLogin: null,
                grant: null,
                aliasBindingIds: [],
                controlUiAdmin: false,
                localOperator: false,
                sourceIngress: "internal",
                authPolicy: {
                  generation: "",
                  grantGeneration: "{}",
                  role: "operator",
                  authMethod: "token",
                },
              },
            };
        const session = {
          sessionId: "stable-root",
          lifecycleRevision: "stable-revision",
          lifecycleRunId: runId,
          activeWriterRunId: runId,
          startedAt: 100,
          endedAt: 120,
          updatedAt: 120,
          abortedLastRun: false,
          ...(recordedRequester
            ? {
                createdActor: { type: "human", source: "profile", id: "released-requester" },
                restartRecoveryOperatorSource:
                  requester === "conflicting-root"
                    ? { ...recordedRequester, sourceRunId: "another-root-run" }
                    : recordedRequester,
              }
            : {}),
        };
        // Literal stable writer shapes, not current fixture factories or serialization.
        // v2026.11.1 (4ffdd2047d19) and v2026.11.2 (b556fdf457b0) share this format.
        const releasedWriter = writer === "released-11.1" ? "2026.11.1" : "2026.11.2";
        const stateVersion = writer === "current" ? OPENCLAW_STATE_SCHEMA_VERSION : 22;
        const agentVersion =
          writer === "current" || writer === "current-agent" ? OPENCLAW_AGENT_SCHEMA_VERSION : 27;
        const stateWriter =
          writer === "versionless" ? null : writer === "current" ? VERSION : releasedWriter;
        const agentWriter =
          writer === "versionless"
            ? null
            : writer === "current" || writer === "current-agent"
              ? VERSION
              : releasedWriter;
        {
          using database = new DatabaseSync(agentPath);
          database.exec(getOpenClawAgentMigrationSchema(agentVersion));
          database.exec(`PRAGMA user_version = ${agentVersion}`);
          database
            .prepare(
              "INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, app_version, created_at, updated_at) VALUES ('primary', 'agent', ?, 'main', ?, 1, 1)",
            )
            .run(agentVersion, agentWriter);
          database
            .prepare(
              "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, ?)",
            )
            .run(target.sessionKey, session.sessionId, JSON.stringify(session), session.updatedAt);
        }
        {
          using database = new DatabaseSync(sharedPath);
          database.exec(
            stateVersion === 22
              ? stateV22Schema()
              : getOpenClawStatePredecessorSchema(stateVersion),
          );
          database.exec(`PRAGMA user_version = ${stateVersion}`);
          database
            .prepare(
              "INSERT INTO schema_meta (meta_key, role, schema_version, app_version, created_at, updated_at) VALUES ('primary', 'global', ?, ?, 1, 1)",
            )
            .run(stateVersion, stateWriter);
          database
            .prepare(
              "INSERT INTO agent_databases (agent_id, path, schema_version, last_seen_at, size_bytes) VALUES ('main', ?, ?, 1, 0)",
            )
            .run(agentPath, agentVersion);
          if (recordedRequester) {
            // The released user-profile feature was additive, outside the base v22 DDL.
            database.exec(`CREATE TABLE IF NOT EXISTS user_profiles (
              id TEXT NOT NULL PRIMARY KEY, display_name TEXT, primary_github_account_id INTEGER,
              avatar BLOB, avatar_mime TEXT, avatar_sha256 TEXT, merged_into TEXT, role TEXT,
              created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
            ) STRICT;
            CREATE TABLE IF NOT EXISTS user_profile_emails (
              email TEXT NOT NULL PRIMARY KEY, profile_id TEXT NOT NULL, binding_id TEXT,
              created_at INTEGER NOT NULL
            ) STRICT;
            CREATE INDEX IF NOT EXISTS idx_user_profile_emails_profile_id
              ON user_profile_emails(profile_id);`);
            database
              .prepare(
                "INSERT INTO user_profiles (id, display_name, role, created_at, updated_at) VALUES (?, 'Released requester', 'writer', 1, 1)",
              )
              .run(recordedRequester.snapshot.profileId);
          }
          for (const recordRunId of storedRunIds) {
            const history = recordRunId === historyRunId;
            const delivered =
              history || (cohort === "delivered-member" && recordRunId !== childRunId);
            const childSessionKey = history
              ? "agent:main:dashboard:stable-delivered-history"
              : recordRunId === childRunId
                ? "agent:main:dashboard:stable-child"
                : "agent:main:dashboard:stable-other-child";
            const record = {
              run_id: recordRunId,
              child_session_key: childSessionKey,
              requester_session_key: target.sessionKey,
              controller_session_key: null,
              requester_store_path: agentPath,
              controller_store_path: null,
              created_at: 105,
              payload_json: JSON.stringify({
                parentCompletion: {
                  runId: recordRunId,
                  childSessionKey,
                  childAgentId: "main",
                  childSessionIdentity: { sessionId: "stable-child" },
                  requesterSessionKey: target.sessionKey,
                  requesterAgentId: agentId,
                  requesterDisplayKey: "stable-root",
                  completionRequesterSessionId: session.sessionId,
                  completionRequesterLifecycleRevision: session.lifecycleRevision,
                  ...(requester === "required-no-source"
                    ? { completionAuthorityRequired: true }
                    : {}),
                  ...(recordedRequester
                    ? {
                        operatorRecoverySource:
                          recordRunId !== childRunId &&
                          (requester === "conflicting-cohort" || cohort === "invalid-member")
                            ? {
                                ...recordedRequester,
                                ...(cohort === "invalid-member"
                                  ? { version: 2 }
                                  : {
                                      snapshot: {
                                        ...recordedRequester.snapshot,
                                        profileId: "another",
                                      },
                                    }),
                              }
                            : recordedRequester,
                        completionAuthorityRequired: true,
                      }
                    : {}),
                  completionTarget: "parent",
                  collect: false,
                  task: "Preserve the synthetic stable task",
                  cleanup: "keep",
                  createdAt: 105,
                  expectsCompletionMessage: true,
                  execution:
                    waiting || delivered
                      ? { status: "terminal", startedAt: 105, endedAt: 115 }
                      : {
                          status: "interrupted",
                          startedAt: 105,
                          interruptedAt: 130,
                          interruptionReason: "gateway-restart",
                        },
                  pauseReason: waiting ? "sessions_yield" : undefined,
                  waitForMessage: waiting ? true : undefined,
                  completion: { required: true },
                  delivery: {
                    status: delivered ? "delivered" : "pending",
                  },
                  requesterSettleWake: history
                    ? undefined
                    : {
                        status: "pending",
                        attemptCount: 0,
                        batchRunIds,
                        requesterYieldBatch: true,
                        ...(waiting ? { afterRequesterYield: true } : {}),
                        yieldedFinalDeliverable: true,
                        rearmGeneration: 1,
                      },
                },
              }),
            };
            if (history) {
              historyPayload = record.payload_json;
            }
            database
              .prepare(
                "INSERT INTO subagent_runs (run_id, child_session_key, requester_session_key, controller_session_key, requester_store_path, controller_store_path, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
              )
              .run(
                record.run_id,
                record.child_session_key,
                record.requester_session_key,
                record.controller_session_key,
                record.requester_store_path,
                record.controller_store_path,
                record.created_at,
                record.payload_json,
              );
          }
        }
        if (journal) {
          createHotSqliteRollbackJournal({
            path: journal === "state" ? sharedPath : agentPath,
            mutationSql: "UPDATE schema_meta SET app_version = 'uncommitted'",
            env: state.env,
          });
        }
        if (entry === "doctor-version") {
          if (!unrelatedPath) {
            throw new Error("Doctor version-phase case requires the unreadable sibling");
          }
          const lock = await acquireGatewayLock({
            env: state.env,
            role: "sqlite-maintenance",
            allowInTests: true,
          });
          const runtime = createDoctorRuntime();
          try {
            await lock!.run(async () => {
              const prepared = await prepareDoctorDatabasePreflight({ cfg });
              expect(prepared.pendingMigrations).toEqual(
                expect.arrayContaining([
                  expect.objectContaining({ kind: "state", path: sharedPath, foundVersion: 22 }),
                  expect.objectContaining({ kind: "agent", path: agentPath, foundVersion: 27 }),
                ]),
              );
              expect([
                ...prepared.indeterminate.map(({ path: databasePath }) => databasePath),
                ...(prepared.agentRefusals ?? []).flatMap(({ paths }) => paths),
              ]).toContain(unrelatedPath);
              const migration = await prepareDoctorMigrationBackups({
                schemas: prepared,
                env: state.env,
                check: "quick",
                verifiedSnapshots: prepared.verifiedSnapshots ?? [],
                automaticRepair: false,
                runtime,
                measure: async (_phase, operation) => operation(),
              });
              // This boundary must retain the plan before version publication consumes the
              // released writer metadata. Full-image preparation can leave schema publication
              // to ordinary Doctor admission; the normal Doctor case proves later application.
              expect(migration?.pending, runtime.log.mock.calls.flat().join("\n")).toBe("work");
              expect(migration?.databasePaths).toEqual([sharedPath, agentPath]);
            });
            expect(fs.readFileSync(unrelatedPath, "utf8")).toBe(unrelatedBytes);
          } finally {
            await lock?.release();
          }
          return;
        }
        if (entry === "doctor") {
          doctorMocks.packageRoot.mockReturnValue(undefined);
          doctorMocks.runContributions.mockReset().mockResolvedValue(undefined);
          doctorMocks.emulateNativeInstall = false;
          const actual = await vi.importActual<typeof import("../commands/doctor-config-flow.js")>(
            "../commands/doctor-config-flow.js",
          );
          const loadConfig = vi
            .spyOn(doctorConfigFlow, "loadAndMaybeMigrateDoctorConfig")
            .mockImplementation((params) => {
              expect(getOpenClawDatabaseMaintenanceScope()).toBeDefined();
              return actual.loadAndMaybeMigrateDoctorConfig(params);
            });
          const runtime = createDoctorRuntime();
          try {
            await runDoctorHealthFlow(runtime, { repair: true, nonInteractive: true });
            expect(runtime.exit, runtime.error.mock.calls.flat().join("\n")).not.toHaveBeenCalled();
            expect(loadConfig).toHaveBeenCalledOnce();
          } finally {
            loadConfig.mockRestore();
            doctorMocks.emulateNativeInstall = true;
          }
        } else {
          const lock = await acquireGatewayLock({
            env: state.env,
            role: "sqlite-maintenance",
            allowInTests: true,
          });
          try {
            const result = await lock!.run(async () => {
              if (cohort === "same-source") {
                const inventory = await discoverDatabases(state.stateDir, cfg, state.env);
                using prepare = vi.spyOn(sqliteSource, "prepareSqliteReadOnlyLocation");
                expect(
                  (await planLegacyYieldRestartUpgrade({ cfg, env: state.env, inventory }))
                    ?.pending,
                ).toBe("work");
                expect(
                  prepare.mock.calls.filter(([pathname]) => pathname === agentPath),
                ).toHaveLength(1);
              }
              return upgradeStateDirectory({ env: state.env, log: { info() {}, warn() {} } });
            });
            expect(result.status, JSON.stringify(result)).not.toBe("refused");
          } finally {
            await lock?.release();
          }
        }
        clearSubagentRunsReadCacheForTest();
        const resume = vi.spyOn(sessionEvents, "enqueueSessionEventForHost").mockReturnValue({
          accepted: Promise.resolve({ ok: true }),
          id: "stable-root-resume",
          settled: Promise.resolve({
            status: "completed",
            executionStarted: true,
            delivered: false,
          }),
          cancel: () => false,
        });
        try {
          if (historyRunId) {
            using database = new DatabaseSync(sharedPath, { readOnly: true });
            expect(
              database
                .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
                .get(historyRunId)?.payload_json,
            ).toBe(historyPayload);
          }
          expect(await restoreSubagentRunsFromDisk({ runs: subagentRuns })).toBe(
            storedRunIds.length,
          );
          for (const recordRunId of childRunIds) {
            const wake = subagentRuns.get(recordRunId)?.requesterSettleWake;
            if (recovered || requester === "revoked") {
              expect(wake?.requesterRunId).toBe(runId);
            } else {
              expect(wake).not.toHaveProperty("requesterRunId");
            }
          }
          expect(subagentRuns.get(childRunId)?.requesterSettleWake?.batchRunIds).toEqual(
            batchRunIds,
          );
          const marker = (await readSessionEntryReadOnlyInWorker(target))?.resumeAfterRestart;
          if (recovered || requester === "revoked") {
            expect(marker).toMatchObject({ sourceRunId: runId });
            if (recordedRequester) {
              expect(marker?.operatorSource).toEqual({
                kind: "gateway",
                snapshot: recordedRequester.snapshot,
              });
            } else {
              expect(marker?.operatorSource).toBeNull();
            }
          } else {
            expect(marker).toBeUndefined();
          }
          if (requester === "revoked") {
            setUserProfileRole("released-requester", "reader");
          }
          for (let boot = 0; boot < 2; boot++) {
            await resumeMarkedSessions({
              context: createContext([], () => cfg),
              signal: new AbortController().signal,
              log: { warn() {} },
            });
          }
          expect(resume.mock.calls.map(([, options]) => options.sessionKey)).toEqual(
            recovered ? [target.sessionKey] : [],
          );
        } finally {
          resume.mockRestore();
          for (const child of storedRunIds) {
            subagentRuns.delete(child);
          }
          clearSubagentRunsReadCacheForTest();
        }
      },
    ),
);
