import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { restoreSubagentRunsFromDisk } from "../agents/subagents/registry/subagent-registry-persistence.js";
import { clearSubagentRunsReadCacheForTest } from "../agents/subagents/registry/subagent-registry-state.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import { getOpenClawAgentMigrationSchema } from "../state/openclaw-agent-schema-history.js";
import { stateV22Schema } from "../state/openclaw-historical-imports.test-support.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "../state/openclaw-schema-versions.js";
import { getOpenClawStatePredecessorSchema } from "../state/openclaw-state-schema-runtime.js";
import { upgradeStateDirectory } from "../state/state-upgrade.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { VERSION } from "../version.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { resumeMarkedSessions } from "./session-restart-resume.js";

it.for([
  { source: "message", writer: "released", recovered: true },
  { source: "interrupted", writer: "released", recovered: true },
  { source: "shared-message", writer: "released", recovered: true },
  { source: "message", writer: "current", recovered: false },
  { source: "message", writer: "versionless", recovered: false },
  { source: "message", writer: "current-agent", recovered: false },
] as const)(
  "preserves only qualified released requester yields: %j",
  ({ source, writer, recovered }) =>
    withOpenClawTestState(
      {
        scenario: "minimal",
        prepareProfileCatalog: false,
        env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" },
      },
      async (state) => {
        const storePath =
          source === "shared-message" ? state.statePath("shared.sqlite") : undefined;
        const agentId = storePath ? "other" : "main";
        const waiting = source !== "interrupted";
        const cfg = {
          gateway: { mode: "local" as const },
          plugins: { enabled: false },
          agents: { entries: { main: {}, ...(storePath ? { other: {} } : {}) } },
          ...(storePath ? { session: { store: storePath } } : {}),
        };
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        const agentPath = storePath ?? path.join(state.agentDir(), "openclaw-agent.sqlite");
        const sharedPath = state.statePath("state", "openclaw.sqlite");
        fs.mkdirSync(path.dirname(agentPath), { recursive: true });
        fs.mkdirSync(path.dirname(sharedPath), { recursive: true });
        const target = { agentId, sessionKey: `agent:${agentId}:dashboard:stable-root`, storePath };
        const runId = "stable-root-run";
        const childRunId = "stable-child-run";
        const session = {
          sessionId: "stable-root",
          lifecycleRevision: "stable-revision",
          lifecycleRunId: runId,
          activeWriterRunId: runId,
          startedAt: 100,
          endedAt: 120,
          updatedAt: 120,
          abortedLastRun: false,
        };
        // Literal stable writer shapes, not current fixture factories or serialization.
        // v2026.11.2 (b556fdf457b0) has neither resumeAfterRestart nor requesterRunId.
        const stateVersion = writer === "current" ? OPENCLAW_STATE_SCHEMA_VERSION : 22;
        const agentVersion =
          writer === "current" || writer === "current-agent" ? OPENCLAW_AGENT_SCHEMA_VERSION : 27;
        const stateWriter =
          writer === "versionless" ? null : writer === "current" ? VERSION : "2026.11.2";
        const agentWriter =
          writer === "versionless"
            ? null
            : writer === "current" || writer === "current-agent"
              ? VERSION
              : "2026.11.2";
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
          const record = {
            run_id: childRunId,
            child_session_key: "agent:main:dashboard:stable-child",
            requester_session_key: target.sessionKey,
            controller_session_key: null,
            requester_store_path: storePath ?? null,
            controller_store_path: null,
            created_at: 105,
            payload_json: JSON.stringify({
              parentCompletion: {
                runId: childRunId,
                childSessionKey: "agent:main:dashboard:stable-child",
                childAgentId: "main",
                childSessionIdentity: { sessionId: "stable-child" },
                requesterSessionKey: target.sessionKey,
                requesterAgentId: agentId,
                requesterDisplayKey: "stable-root",
                completionRequesterSessionId: session.sessionId,
                completionRequesterLifecycleRevision: session.lifecycleRevision,
                completionTarget: "parent",
                task: "Preserve the synthetic stable task",
                cleanup: "keep",
                createdAt: 105,
                expectsCompletionMessage: true,
                execution: waiting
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
                  status: "pending",
                },
                requesterSettleWake: {
                  status: "pending",
                  attemptCount: 0,
                  batchRunIds: [childRunId],
                  requesterYieldBatch: true,
                  ...(waiting ? { afterRequesterYield: true } : {}),
                  yieldedFinalDeliverable: true,
                  rearmGeneration: 1,
                },
              },
            }),
          };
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
        const lock = await acquireGatewayLock({
          env: state.env,
          role: "sqlite-maintenance",
          allowInTests: true,
        });
        try {
          const result = await lock!.run(() =>
            upgradeStateDirectory({ env: state.env, log: { info() {}, warn() {} } }),
          );
          expect(result.status, JSON.stringify(result)).not.toBe("refused");
        } finally {
          await lock?.release();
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
          expect(await restoreSubagentRunsFromDisk({ runs: subagentRuns })).toBe(1);
          expect(subagentRuns.get(childRunId)?.requesterSettleWake).not.toHaveProperty(
            "requesterRunId",
          );
          const marker = (await readSessionEntryReadOnlyInWorker(target))?.resumeAfterRestart;
          if (recovered) {
            expect(marker).toMatchObject({ sourceRunId: runId });
            expect(marker).not.toHaveProperty("operatorSource");
          } else {
            expect(marker).toBeUndefined();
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
          subagentRuns.delete(childRunId);
          clearSubagentRunsReadCacheForTest();
        }
      },
    ),
);
