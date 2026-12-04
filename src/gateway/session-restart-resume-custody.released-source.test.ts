import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { createLifecycleControllerFixture } from "../agents/subagents/registry/subagent-registry-lifecycle-controller.test-support.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { restoreSubagentRunsFromDisk } from "../agents/subagents/registry/subagent-registry-persistence.js";
import { clearSubagentRunsReadCacheForTest } from "../agents/subagents/registry/subagent-registry-state.js";
import { settleRestartInterruptedSubagentRun } from "../agents/subagents/registry/subagent-registry-sweep-settle.js";
import { observeRootWork } from "../agents/subagents/registry/subagent-registry.browser-cleanup.test-support.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { getOpenClawAgentMigrationSchema } from "../state/openclaw-agent-schema-history.js";
import { stateV22Schema } from "../state/openclaw-historical-imports.test-support.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "../state/openclaw-schema-versions.js";
import { discoverDatabases } from "../state/state-upgrade-databases.js";
import * as releasedUpgrade from "../state/state-upgrade-restart-yields.js";
import { upgradeStateDirectory } from "../state/state-upgrade.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { captureGatewayAuthPolicy } from "./auth-policy.js";
import { normalizeGatewayOperatorRecoverySnapshot } from "./operator-run-recovery-source.codec.js";
import { restoreGatewayQueuedOperatorRecovery } from "./operator-run-recovery.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "./operator-scopes.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { prepareRestartCompletionCustody } from "./session-restart-resume-custody.js";
import { prepareRestartStores } from "./session-restart-resume-discovery.js";
import { prepareSessionSystemTurnAuthority } from "./session-sharing-authorization-async.js";

type ReleasedSource =
  | "person"
  | "required-unavailable"
  | "system"
  | "unapplied-person"
  | "unapplied-system";
const PROFILE_ID = "released-completion-owner";
const PROXY_IDENTITY = "released-completion@example.test";
const ROOT_KEY = "agent:main:dashboard:released-completion";
const ROOT_RUN_ID = "released-root-run";
const CHILD_RUN_ID = "released-child-run";

/** Literal v2026.11.1/11.2 output, before either current custody carrier existed. */
function writeReleasedCompletion(params: {
  agentPath: string;
  sharedPath: string;
  source: ReleasedSource;
  writer: "2026.11.1" | "2026.11.2";
  config: OpenClawConfig;
}) {
  const hasPersonSource = params.source === "person" || params.source === "unapplied-person";
  const snapshot = normalizeGatewayOperatorRecoverySnapshot({
    profileId: PROFILE_ID,
    scopes: [READ_SCOPE, WRITE_SCOPE],
    assignedRole: "profile-admin",
    githubLogin: null,
    grant: null,
    aliasBindingIds: [],
    controlUiAdmin: false,
    localOperator: false,
    sourceIngress: "internal",
    authPolicy: {
      ...captureGatewayAuthPolicy(params.config, {
        role: "operator",
        authMethod: "trusted-proxy",
        verifiedIdentity: PROXY_IDENTITY,
      }),
      // The released recovery writer deliberately discarded the transport fingerprint.
      generation: "",
    },
  });
  if (!snapshot) {
    throw new Error("Released completion fixture has no serializable Gateway source");
  }
  const recordedSource = {
    version: 1,
    agentId: "main",
    sessionKey: ROOT_KEY,
    sessionId: "released-root",
    lifecycleRevision: "released-revision",
    sourceRunId: ROOT_RUN_ID,
    snapshot,
  };
  const root = {
    sessionId: "released-root",
    lifecycleRevision: "released-revision",
    lifecycleRunId: ROOT_RUN_ID,
    activeWriterRunId: ROOT_RUN_ID,
    startedAt: 100,
    endedAt: 120,
    updatedAt: 120,
    abortedLastRun: false,
    // Even genuine System work can be retained in a human-owned conversation.
    createdActor: { type: "human", source: "profile", id: PROFILE_ID },
    ...(hasPersonSource ? { restartRecoveryOperatorSource: recordedSource } : {}),
  };
  fs.mkdirSync(path.dirname(params.agentPath), { recursive: true });
  fs.mkdirSync(path.dirname(params.sharedPath), { recursive: true });
  {
    using agent = new DatabaseSync(params.agentPath);
    agent.exec(getOpenClawAgentMigrationSchema(27));
    agent.exec("PRAGMA user_version = 27");
    agent
      .prepare(
        "INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, app_version, created_at, updated_at) VALUES ('primary', 'agent', 27, 'main', ?, 1, 1)",
      )
      .run(params.writer);
    agent
      .prepare(
        "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run(ROOT_KEY, root.sessionId, JSON.stringify(root), root.updatedAt);
  }
  const childSessionKey = "agent:main:subagent:released-child";
  const child = {
    runId: CHILD_RUN_ID,
    childSessionKey,
    childAgentId: "main",
    childSessionIdentity: { sessionId: "released-child" },
    requesterSessionKey: ROOT_KEY,
    requesterAgentId: "main",
    requesterDisplayKey: "released-root",
    completionRequesterSessionId: root.sessionId,
    completionRequesterLifecycleRevision: root.lifecycleRevision,
    ...(hasPersonSource ? { operatorRecoverySource: recordedSource } : {}),
    ...(hasPersonSource || params.source === "required-unavailable"
      ? { completionAuthorityRequired: true }
      : {}),
    // For a released non-collector, every live human custody set
    // completionAuthorityRequired, including sources that could not be serialized.
    collect: false,
    task: "Preserve the released child completion",
    cleanup: "keep",
    createdAt: 105,
    expectsCompletionMessage: true,
    execution: {
      status: "interrupted",
      startedAt: 105,
      interruptedAt: 130,
      interruptionReason: "gateway-restart",
    },
    completion: { required: true },
    delivery: { status: "pending" },
    requesterSettleWake: {
      status: "pending",
      attemptCount: 0,
      batchRunIds: [CHILD_RUN_ID],
      requesterYieldBatch: true,
      yieldedFinalDeliverable: true,
      rearmGeneration: 1,
    },
  };
  {
    using shared = new DatabaseSync(params.sharedPath);
    shared.exec(stateV22Schema());
    shared.exec("PRAGMA user_version = 22");
    shared
      .prepare(
        "INSERT INTO schema_meta (meta_key, role, schema_version, app_version, created_at, updated_at) VALUES ('primary', 'global', 22, ?, 1, 1)",
      )
      .run(params.writer);
    shared
      .prepare(
        "INSERT INTO agent_databases (agent_id, path, schema_version, last_seen_at, size_bytes) VALUES ('main', ?, 27, 1, 0)",
      )
      .run(params.agentPath);
    // The released profile feature used additive tables outside the base v22 DDL.
    shared.exec(`CREATE TABLE IF NOT EXISTS user_profiles (
      id TEXT NOT NULL PRIMARY KEY, display_name TEXT, primary_github_account_id INTEGER,
      avatar BLOB, avatar_mime TEXT, avatar_sha256 TEXT, merged_into TEXT, role TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS user_profile_emails (
      email TEXT NOT NULL PRIMARY KEY, profile_id TEXT NOT NULL, binding_id TEXT,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_user_profile_emails_profile_id ON user_profile_emails(profile_id);`);
    shared
      .prepare(
        "INSERT INTO user_profiles (id, display_name, role, created_at, updated_at) VALUES (?, 'Released completion owner', 'profile-admin', 1, 1)",
      )
      .run(PROFILE_ID);
    shared
      .prepare(
        "INSERT INTO subagent_runs (run_id, child_session_key, requester_session_key, controller_session_key, requester_store_path, controller_store_path, created_at, payload_json) VALUES (?, ?, ?, NULL, ?, NULL, ?, ?)",
      )
      .run(
        CHILD_RUN_ID,
        childSessionKey,
        ROOT_KEY,
        params.agentPath,
        child.createdAt,
        JSON.stringify(child),
      );
  }
  return { snapshot, recordedSource };
}

it.for([
  { source: "person" as const, writer: "2026.11.1" as const },
  ...(
    ["person", "required-unavailable", "system", "unapplied-person", "unapplied-system"] as const
  ).map((source) => ({ source, writer: "2026.11.2" as const })),
])(
  "keeps the released $writer $source requester's custody through a real upgrade and cold completion",
  ({ source, writer }) =>
    withOpenClawTestState(
      {
        scenario: "minimal",
        prepareProfileCatalog: false,
        env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" },
      },
      async (state) => {
        const cfg: OpenClawConfig = {
          gateway: {
            mode: "local",
            auth: {
              mode: "trusted-proxy",
              identityScopes: { [PROXY_IDENTITY]: [READ_SCOPE, WRITE_SCOPE] },
              trustedProxy: {
                userHeader: "x-released-test-user",
                allowUsers: [PROXY_IDENTITY],
              },
            },
            roles: {
              default: "profile-admin",
              definitions: {
                "profile-admin": {
                  scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
                  agents: "*",
                  sessions: { others: "write" },
                },
              },
            },
          },
          plugins: { enabled: false },
          agents: { entries: { main: {} } },
        };
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        const agentPath = path.join(state.agentDir(), "openclaw-agent.sqlite");
        const sharedPath = state.statePath("state", "openclaw.sqlite");
        const { snapshot, recordedSource } = writeReleasedCompletion({
          agentPath,
          sharedPath,
          source,
          writer,
          config: cfg,
        });
        const lock = await acquireGatewayLock({
          env: state.env,
          role: "sqlite-maintenance",
          allowInTests: true,
        });
        try {
          await lock!.run(async () => {
            if (source === "unapplied-person" || source === "unapplied-system") {
              const plan = releasedUpgrade.planLegacyYieldRestartUpgrade;
              const interrupt = vi.fn(async () => {
                throw new Error("test interrupted released requester conversion");
              });
              // mock-isolation: inject only the failure before the real compatibility
              // plan's first effect. Planning, backup, schema publication and rollback
              // remain the ordinary upgrade owners.
              const planner = vi
                .spyOn(releasedUpgrade, "planLegacyYieldRestartUpgrade")
                .mockImplementation(async (params) => {
                  const migration = await plan(params);
                  return migration ? { ...migration, apply: interrupt } : undefined;
                });
              const warnings: string[] = [];
              try {
                const result = await upgradeStateDirectory({
                  env: state.env,
                  log: { info() {}, warn: (warning) => warnings.push(warning) },
                });
                expect(result.status, JSON.stringify(result)).not.toBe("refused");
                expect(interrupt).toHaveBeenCalledOnce();
                expect(warnings.join("\n")).toContain(
                  "test interrupted released requester conversion",
                );
              } finally {
                planner.mockRestore();
              }
              // The supported upgrade reached the compatibility effect after committing
              // version migration. Do not synthesize those resulting current rows.
              {
                using agent = new DatabaseSync(agentPath, { readOnly: true });
                using shared = new DatabaseSync(sharedPath, { readOnly: true });
                for (const [database, version] of [
                  [agent, OPENCLAW_AGENT_SCHEMA_VERSION],
                  [shared, OPENCLAW_STATE_SCHEMA_VERSION],
                ] as const) {
                  expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(version);
                  expect(
                    database
                      .prepare("SELECT schema_version FROM schema_meta WHERE meta_key = 'primary'")
                      .get()?.schema_version,
                  ).toBe(version);
                }
                const raw = shared
                  .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
                  .get(CHILD_RUN_ID);
                const stored = safeParseJsonRecord(String(raw?.payload_json));
                const payload = isRecord(stored?.parentCompletion)
                  ? stored.parentCompletion
                  : stored;
                if (source === "unapplied-person") {
                  expect(payload?.operatorRecoverySource).toEqual(recordedSource);
                  expect(payload?.completionAuthorityRequired).toBe(true);
                } else {
                  expect(payload).not.toHaveProperty("operatorRecoverySource");
                  expect(payload).not.toHaveProperty("completionAuthorityRequired");
                }
                expect(payload).not.toHaveProperty("requesterOperatorSource");
              }
              // Writer metadata can retain its old app version until convergence succeeds.
              // The committed numeric schemas already consume direct-upgrade eligibility.
              expect(
                await plan({
                  cfg,
                  env: state.env,
                  inventory: await discoverDatabases(state.stateDir, cfg, state.env),
                }),
              ).toBeUndefined();
              return;
            }
            const result = await upgradeStateDirectory({
              env: state.env,
              log: { info() {}, warn() {} },
            });
            expect(result.status, JSON.stringify(result)).not.toBe("refused");
          });
        } finally {
          await lock?.release();
        }

        clearSubagentRunsReadCacheForTest();
        const context = createContext([], () => cfg);
        context.resolveGatewayContext = () => context;
        if (source === "person" || source === "unapplied-person") {
          // Establish that the authentic configured ingress can still be admitted;
          // a failure here is fixture setup, not evidence about completion custody.
          const admitted = await restoreGatewayQueuedOperatorRecovery({
            agentId: "main",
            source: { kind: "gateway", snapshot },
            context,
            assertCurrent: () => {},
          });
          try {
            expect(admitted.authority.profileId).toBe(PROFILE_ID);
            expect(admitted.authority.scopes).toContain(WRITE_SCOPE);
            expect(admitted.authority.scopes).not.toContain(ADMIN_SCOPE);
          } finally {
            admitted.release();
          }
        }
        const restart = { context, signal: new AbortController().signal, log: { warn: vi.fn() } };
        const observed: { profileId?: string; scopes?: readonly string[] }[] = [];
        try {
          expect(await restoreSubagentRunsFromDisk({ runs: subagentRuns })).toBe(1);
          const child = subagentRuns.get(CHILD_RUN_ID)!;
          expect(subagentRuns.isCompletionAuthorityRetired(child)).toBe(true);
          const controller = createLifecycleControllerFixture(
            {
              entry: child,
              runs: subagentRuns,
              realWorker: true,
              runSubagentAnnounceFlow: async () => {
                const client = getPluginRuntimeGatewayRequestScope()?.client;
                observed.push({
                  profileId: client?.internal?.operatorRunAuthority?.profileId,
                  scopes: client?.connect.scopes,
                });
                return "delivered";
              },
            },
            {
              callGateway: vi.fn(),
              cleanupBrowserSessionsForLifecycleEnd: vi.fn(async () => {}),
              ownersByEntry: new Map(),
            },
          );
          const settle = async () => {
            const drain = observeRootWork();
            try {
              return await settleRestartInterruptedSubagentRun({
                runId: CHILD_RUN_ID,
                entry: subagentRuns.get(CHILD_RUN_ID)!,
                complete: controller.completeSubagentRun,
              });
            } finally {
              await drain();
            }
          };
          expect(await settle()).toBe(false);
          const stores = await prepareRestartStores(restart, [
            { agentId: "main", physicalAgentId: "main", storePath: agentPath },
          ]);
          expect(stores?.[0]?.entries.map(({ sessionKey }) => sessionKey)).toContain(ROOT_KEY);
          await prepareRestartCompletionCustody(restart, stores![0]!);
          if (
            source === "required-unavailable" ||
            source === "unapplied-person" ||
            source === "unapplied-system"
          ) {
            if (source !== "unapplied-system") {
              expect(subagentRuns.get(CHILD_RUN_ID)?.requesterOperatorSource).toMatchObject({
                kind: "unavailable",
              });
            }
            expect(subagentRuns.isCompletionAuthorityRetired(subagentRuns.get(CHILD_RUN_ID)!)).toBe(
              true,
            );
            expect(await settle()).toBe(false);
            expect(observed).toEqual([]);
            return;
          }
          expect(subagentRuns.isCompletionAuthorityRetired(subagentRuns.get(CHILD_RUN_ID)!)).toBe(
            false,
          );
          expect(await settle()).toBe(true);
          expect(observed).toHaveLength(1);
          expect(observed[0]?.scopes).toContain(WRITE_SCOPE);
          expect(observed[0]?.scopes).not.toContain(ADMIN_SCOPE);
          expect(observed[0]?.profileId).toBe(source === "person" ? PROFILE_ID : undefined);
          if (source === "person") {
            expect(subagentRuns.get(CHILD_RUN_ID)?.requesterOperatorSource).toEqual({
              kind: "gateway",
              snapshot,
            });
          }
          expect(subagentRuns.get(CHILD_RUN_ID)?.delivery?.status).toBe("delivered");
          if (source === "system") {
            const marker = (
              await readSessionEntryReadOnlyInWorker({
                agentId: "main",
                sessionKey: ROOT_KEY,
                storePath: agentPath,
              })
            )?.resumeAfterRestart;
            const rootAuthority = await prepareSessionSystemTurnAuthority({
              context,
              agentId: "main",
              sessionKey: ROOT_KEY,
              storePath: agentPath,
              sessionId: "released-root",
              operatorSource: marker?.operatorSource,
              preserveRecordedSource: true,
              assertCurrent: () => {},
            });
            try {
              expect(rootAuthority).toBeUndefined();
              expect(marker?.operatorSource).toBeNull();
            } finally {
              rootAuthority?.release();
            }
          }
        } finally {
          const child = subagentRuns.get(CHILD_RUN_ID);
          if (child) {
            subagentRuns.retireCompletionAuthority(child);
          }
          subagentRuns.delete(CHILD_RUN_ID);
          clearSubagentRunsReadCacheForTest();
        }
      },
    ),
);
