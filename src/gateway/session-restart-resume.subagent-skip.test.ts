import { expect, it, vi } from "vitest";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { loadExactSessionEntry } from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import * as restartFailure from "./session-restart-resume-failure.js";
import { resumeMarkedSessions } from "./session-restart-resume.js";

it.for(["ended", "yielded"] as const)(
  "skips a subagent's restart resume only when its latest run really ended (%s)",
  (latest) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const parentTarget = {
        agentId: "main",
        sessionKey: "agent:main:dashboard:restart-skip-parent",
        sessionId: "restart-skip-parent",
      };
      const childTarget = {
        agentId: "main",
        sessionKey: "agent:main:subagent:restart-skip-child",
        sessionId: "restart-skip-child",
      };
      const childRunId = "restart-skip-child-run";
      replaceSessionEntrySync(parentTarget, {
        sessionId: parentTarget.sessionId,
        lifecycleRevision: "parent-rev",
        updatedAt: 100,
      });
      replaceSessionEntrySync(childTarget, {
        sessionId: childTarget.sessionId,
        lifecycleRevision: "child-rev",
        activeWriterRunId: childRunId,
        spawnedBy: parentTarget.sessionKey,
        updatedAt: 100,
      });
      for (const event of [
        { ts: 100, data: { phase: "start", startedAt: 100 } },
        {
          ts: 120,
          data:
            latest === "yielded"
              ? { phase: "end", yielded: true, livenessState: "paused", stopReason: "end_turn" }
              : { phase: "end", stopReason: "end_turn" },
        },
      ]) {
        await persistGatewaySessionLifecycleEvent({
          sessionKey: childTarget.sessionKey,
          event: { ...event, runId: childRunId, sessionId: childTarget.sessionId },
        });
      }
      if (latest === "ended") {
        // Shutdown marked the child while it ran; it settled before the Gateway stopped.
        replaceSessionEntrySync(childTarget, {
          ...loadExactSessionEntry(childTarget)!.entry,
          resumeAfterRestart: { sourceRunId: childRunId },
        });
      }
      subagentRuns.set(
        childRunId,
        createSubagentRunRecord({
          runId: childRunId,
          childSessionKey: childTarget.sessionKey,
          childAgentId: childTarget.agentId,
          childSessionIdentity: {
            sessionId: childTarget.sessionId,
            lifecycleRevision: "child-rev",
          },
          requesterSessionKey: parentTarget.sessionKey,
          requesterAgentId: parentTarget.agentId,
          expectsCompletionMessage: true,
          startedAt: 100,
          endedAt: 120,
          outcome: { status: "ok" },
          ...(latest === "yielded" ? { pauseReason: "sessions_yield" as const } : {}),
        }),
      );
      const resume = vi.spyOn(sessionEvents, "enqueueSessionEventForHost");
      // The failure's agent-database writes need the main-thread host broker; the
      // requester-wake e2e proves that effect. This pins the restart decision.
      const failYield = vi
        .spyOn(restartFailure, "recordUnreachableYieldFailure")
        .mockResolvedValue(undefined);
      try {
        const warn = vi.fn();
        const context = createContext([], () => cfg);
        context.resolveGatewayContext = () => context;
        await resumeMarkedSessions({
          context,
          signal: new AbortController().signal,
          log: { warn },
        });

        const childEntry = loadExactSessionEntry(childTarget)?.entry;
        expect(resume).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
        expect(subagentRuns.get(childRunId)?.execution.outcome).toEqual({ status: "ok" });
        if (latest === "ended") {
          expect(failYield).not.toHaveBeenCalled();
          expect(childEntry?.resumeAfterRestart).toBeUndefined();
          expect(childEntry?.status).toBe("done");
        } else {
          expect(failYield).toHaveBeenCalledOnce();
          expect(failYield.mock.calls[0]?.[0]).toMatchObject({
            sessionKey: childTarget.sessionKey,
            agentId: childTarget.agentId,
            entry: { sessionId: childTarget.sessionId, lifecycleRunId: childRunId },
          });
        }
      } finally {
        failYield.mockRestore();
        resume.mockRestore();
        subagentRuns.delete(childRunId);
      }
    }),
);
