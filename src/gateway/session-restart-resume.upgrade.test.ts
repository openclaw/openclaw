import { expect, it, vi } from "vitest";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import {
  mutateSubagentRuns,
  restoreSubagentRunsFromDisk,
} from "../agents/subagents/registry/subagent-registry-persistence.js";
import { markSubagentRunPausedAfterYield } from "../agents/subagents/registry/subagent-registry-run-pause.js";
import { loadSubagentRegistryFromSqlite } from "../agents/subagents/registry/subagent-registry-state.fixture.test-support.js";
import { clearSubagentRunsReadCacheForTest } from "../agents/subagents/registry/subagent-registry-state.js";
import { claimSubagentYield } from "../agents/subagents/registry/subagent-registry.js";
import { writeSubagentRunValuesInDatabase } from "../agents/subagents/registry/subagent-registry.store.kernel.js";
import { deliverSubagentPauseNotice } from "../agents/subagents/result.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { hasSessionEventOriginatingCaller } from "../auto-reply/reply/session-event-target.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { listSessionPendingInputs } from "../config/sessions/session-pending-input-history.js";
import { resolveSessionStorePathForScope } from "../config/sessions/session-store-path.js";
import { getActiveGatewayRootWorkCount } from "../process/gateway-work-admission.js";
import * as owedStore from "../sessions/owed.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { resumeMarkedSessions } from "./session-restart-resume.js";

it.for([
  "message",
  "interrupted",
  "shared-message",
  "v2026.12.24 guest",
  "v2026.12.24 paused",
  "paused before this restart",
] as const)(
  "delivers a saved result without a source once and without operator rights (%s)",
  (source) =>
    withOpenClawTestState(
      { scenario: "minimal", env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" } },
      async (state) => {
        const storePath =
          source === "shared-message" ? state.statePath("shared.sqlite") : undefined;
        const agentId = storePath ? "other" : "main";
        const guest = source === "v2026.12.24 guest";
        const pausedHere = source === "paused before this restart";
        const paused = pausedHere || source === "v2026.12.24 paused";
        const waiting = paused || source === "message" || source === "shared-message";
        const cfg = {
          agents: { entries: { main: {}, ...(storePath ? { other: {} } : {}) } },
          ...(storePath ? { session: { store: storePath } } : {}),
        };
        setRuntimeConfigSnapshot(cfg);
        const database = openOpenClawAgentDatabase({ agentId: "main", path: storePath });
        const target = { agentId, sessionKey: `agent:${agentId}:dashboard:stable-root`, storePath };
        const runId = "stable-root-run";
        const childRunId = "stable-child-run";
        const question = "Which region should I use?";
        const completion = {
          required: true,
          resultText: "Saved result from the stable child",
          capturedAt: 115,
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
        };
        const saved = {
          runId: childRunId,
          childSessionKey: "agent:main:dashboard:stable-child",
          childAgentId: "main",
          childSessionIdentity: { sessionId: "stable-child" },
          requesterSessionKey: target.sessionKey,
          requesterAgentId: agentId,
          requesterDisplayKey: "stable-root",
          completionRequesterSessionId: session.sessionId,
          completionRequesterLifecycleRevision: session.lifecycleRevision,
          task: "Preserve the synthetic stable task",
          cleanup: "keep",
          createdAt: 105,
          expectsCompletionMessage: true,
          completion,
          delivery: { status: "pending" },
          ...(guest
            ? {
                requesterTurnRunId: runId,
                requesterOrigin: { channel: "telegram", to: "telegram:42", accountId: "default" },
                execution: {
                  status: "terminal",
                  startedAt: 105,
                  endedAt: 115,
                  outcome: { status: "ok" },
                },
                endedReason: "subagent-complete",
              }
            : {
                completionTarget: "parent",
                execution: pausedHere
                  ? { status: "running", startedAt: 105 }
                  : waiting
                    ? { status: "terminal", startedAt: 105, endedAt: 115 }
                    : {
                        status: "interrupted",
                        startedAt: 105,
                        interruptedAt: 130,
                        interruptionReason: "gateway-restart",
                      },
                ...(waiting && !pausedHere ? { pauseReason: "sessions_yield" } : {}),
                ...(paused && !pausedHere ? { waitForMessage: true } : {}),
                requesterSettleWake: {
                  status: "pending",
                  attemptCount: 0,
                  batchRunIds: [childRunId],
                  requesterYieldBatch: true,
                  ...(waiting
                    ? {
                        afterRequesterYield: true,
                        pauseNotice: { acknowledgment: question },
                      }
                    : {}),
                  yieldedFinalDeliverable: true,
                  rearmGeneration: 1,
                },
              }),
        };
        replaceSessionEntrySync(target, session);
        database.db
          .prepare("UPDATE session_nodes SET entry_json = ? WHERE session_key = ?")
          .run(JSON.stringify(session), target.sessionKey);
        runOpenClawStateWriteTransaction((stateDatabase) =>
          writeSubagentRunValuesInDatabase(
            stateDatabase,
            [
              {
                run_id: childRunId,
                child_session_key: "agent:main:dashboard:stable-child",
                requester_session_key: target.sessionKey,
                controller_session_key: null,
                requester_store_path: storePath ?? null,
                controller_store_path: null,
                created_at: 105,
                payload_json: JSON.stringify(guest ? saved : { parentCompletion: saved }),
              },
            ],
            [],
          ),
        );
        clearSubagentRunsReadCacheForTest();
        const chat = {
          ...target,
          sessionId: session.sessionId,
          storePath: storePath ?? resolveSessionStorePathForScope(target, cfg),
        };
        const turns: { text: string; hasRights: boolean }[] = [];
        const resume = vi
          .spyOn(sessionEvents, "enqueueSessionEventForHost")
          .mockImplementation((text, options) => {
            const read = async () => {
              const recorder = createUserTurnTranscriptRecorder({
                input: {
                  text,
                  idempotencyKey: options.contextKey,
                  provenance: { kind: "internal_system", sourceTool: "exec" },
                },
                inputAlreadyAccepted: true,
                trackInputCompletion: true,
                target: { ...chat, sessionEntry: undefined, config: cfg },
              });
              await recorder.stageApproved?.({ runId: "result-turn", assertCurrent: () => {} });
              await recorder.persistApproved();
              const origin = options.expectedTarget;
              turns.push({ text, hasRights: !origin || hasSessionEventOriginatingCaller(origin) });
              return { status: "completed" as const, executionStarted: true, delivered: false };
            };
            return {
              id: "result-turn",
              accepted: Promise.resolve({ ok: true }),
              settled: read(),
              cancel: () => false,
            };
          });
        const warn = vi.fn();
        const context = createContext([], () => cfg);
        context.resolveGatewayContext = () => context;
        try {
          if (pausedHere) {
            const running = loadSubagentRegistryFromSqlite().get(childRunId)!;
            subagentRuns.set(childRunId, running);
            await claimSubagentYield({
              runId: childRunId,
              sessionKey: running.childSessionKey,
              agentId: "main",
              waitForMessage: true,
              acknowledgment: question,
              hasPendingWork: () => false,
            });
            await mutateSubagentRuns(
              [childRunId],
              (rows) => {
                const pausing = { ...rows.get(childRunId)! };
                markSubagentRunPausedAfterYield({
                  entry: pausing,
                  heldReply: completion.resultText,
                  endedAt: 115,
                });
                return { value: undefined, postimages: new Map([[childRunId, pausing]]) };
              },
              { runs: subagentRuns },
            );
            using full = vi.spyOn(owedStore, "owe").mockRejectedValue(new Error("disk full"));
            await expect(deliverSubagentPauseNotice(subagentRuns.get(childRunId)!)).rejects.toThrow(
              "disk full",
            );
            expect(full).toHaveBeenCalledOnce();
            subagentRuns.delete(childRunId);
            clearSubagentRunsReadCacheForTest();
          }
          expect(await restoreSubagentRunsFromDisk({ runs: subagentRuns })).toBe(1);
          expect(subagentRuns.get(childRunId)).not.toHaveProperty("requesterSettleWake");
          expect(subagentRuns.get(childRunId)?.requesterTurnRunId).toBe(guest ? runId : undefined);
          expect(
            (await readSessionEntryReadOnlyInWorker(target))?.resumeAfterRestart,
          ).toBeUndefined();
          for (let boot = 0; boot < 2; boot++) {
            if (boot > 0) {
              subagentRuns.delete(childRunId);
              clearSubagentRunsReadCacheForTest();
              await restoreSubagentRunsFromDisk({ runs: subagentRuns });
            }
            await resumeMarkedSessions({
              context,
              signal: new AbortController().signal,
              log: { warn },
            });
            await vi.waitFor(
              async () => {
                expect(turns, JSON.stringify(warn.mock.calls)).toHaveLength(1);
                expect((await listSessionPendingInputs(chat)).items).toEqual([]);
                expect(subagentRuns.get(childRunId)?.delivery?.status === "pending").toBe(paused);
              },
              { timeout: 10_000 },
            );
            await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
          }
          expect(turns).toEqual([
            {
              text: expect.stringContaining(paused ? question : completion.resultText),
              hasRights: false,
            },
          ]);
          const retained = subagentRuns.get(childRunId);
          expect(retained?.requesterOperatorSource).toBeUndefined();
          const stored = loadSubagentRegistryFromSqlite().get(childRunId);
          expect(stored?.completion).toMatchObject({
            ...completion,
            resultText:
              waiting && !paused
                ? `${completion.resultText}\n\n${question}`
                : completion.resultText,
          });
          expect(retained?.requesterTurnYielded).toBeUndefined();
        } finally {
          resume.mockRestore();
          subagentRuns.delete(childRunId);
          clearSubagentRunsReadCacheForTest();
        }
      },
    ),
);
