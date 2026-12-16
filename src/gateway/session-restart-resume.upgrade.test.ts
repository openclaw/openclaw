import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { restoreSubagentRunsFromDisk } from "../agents/subagents/registry/subagent-registry-persistence.js";
import { clearSubagentRunsReadCacheForTest } from "../agents/subagents/registry/subagent-registry-state.js";
import { writeSubagentRunValuesInDatabase } from "../agents/subagents/registry/subagent-registry.store.kernel.js";
import { handleContinuationsCommand } from "../auto-reply/reply/commands-continuations.js";
import {
  baseCommandTestConfig,
  buildCommandTestParams,
} from "../auto-reply/reply/commands.test-harness.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { loadSessionTranscriptEvents } from "../config/sessions/session-transcript-events.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { resumeMarkedSessions } from "./session-restart-resume.js";

it.for(["message", "interrupted", "shared-message"] as const)(
  "refuses source-less v2026.11.2 yields while retaining saved results (%s)",
  (source) =>
    withOpenClawTestState(
      { scenario: "minimal", env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" } },
      async (state) => {
        const storePath =
          source === "shared-message" ? state.statePath("shared.sqlite") : undefined;
        const agentId = storePath ? "other" : "main";
        const waiting = source !== "interrupted";
        const cfg = {
          agents: { entries: { main: {}, ...(storePath ? { other: {} } : {}) } },
          ...(storePath ? { session: { store: storePath } } : {}),
        };
        setRuntimeConfigSnapshot(cfg);
        const database = openOpenClawAgentDatabase({ agentId: "main", path: storePath });
        const target = { agentId, sessionKey: `agent:${agentId}:dashboard:stable-root`, storePath };
        const runId = "stable-root-run";
        const childRunId = "stable-child-run";
        const completion = {
          required: true,
          resultText: "Saved result from the stable child",
          capturedAt: Date.now(),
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
        replaceSessionEntrySync(target, session);
        // Literal stable writer shapes, not current fixture factories or serialization.
        // v2026.11.2 (b556fdf457b0) has neither resumeAfterRestart nor requesterRunId.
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
                owner_lineage_id: null,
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
                    completion,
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
              },
            ],
            [],
          ),
        );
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
        const warn = vi.fn();
        try {
          expect(await restoreSubagentRunsFromDisk({ runs: subagentRuns })).toBe(1);
          expect(subagentRuns.get(childRunId)?.requesterSettleWake).not.toHaveProperty(
            "requesterRunId",
          );
          expect(
            (await readSessionEntryReadOnlyInWorker(target))?.resumeAfterRestart,
          ).toBeUndefined();
          for (let boot = 0; boot < 2; boot++) {
            await resumeMarkedSessions({
              context: createContext([], () => cfg),
              signal: new AbortController().signal,
              log: { warn },
            });
          }
          expect(resume).not.toHaveBeenCalled();
          const retained = subagentRuns.get(childRunId);
          expect(retained?.requesterOperatorSource).toBeUndefined();
          expect(retained?.completion).toEqual(completion);
          expect(retained?.delivery?.status, JSON.stringify(warn.mock.calls)).toBe("discarded");
          expect(retained?.suppressCompletionDelivery).toBe(true);
          expect(retained?.requesterSettleWake).toBeUndefined();
          const events = await loadSessionTranscriptEvents({
            ...target,
            sessionId: session.sessionId,
          });
          const notices = events.filter(
            (event) =>
              isRecord(event) &&
              event.type === "custom_message" &&
              event.customType === "openclaw.system-note" &&
              event.content ===
                "I did not deliver a background task's result. The original requester's sign-in was not saved, so its permissions cannot be checked. Send a new message to start the task with your current permissions.",
          );
          expect(notices).toHaveLength(0);
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining("original requester incarnation could not be proven"),
          );
          const cmdParams = buildCommandTestParams("/continuations", baseCommandTestConfig);
          cmdParams.sessionKey = target.sessionKey;
          cmdParams.agentId = agentId;
          cmdParams.command.senderIsOwner = true;
          const listing = (await handleContinuationsCommand(cmdParams, true))?.reply?.text ?? "";
          expect(listing).toContain(childRunId);
          expect(listing).toContain("held: completion refused");
          expect(listing).not.toContain(completion.resultText);
          expect(listing).not.toContain("Preserve the synthetic stable task");
        } finally {
          resume.mockRestore();
          subagentRuns.delete(childRunId);
          clearSubagentRunsReadCacheForTest();
        }
      },
    ),
);
