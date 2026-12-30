import { afterEach, expect, it } from "vitest";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { buildCompactionFailureResult } from "../embedded-agent-runner/compact-reasons.js";
import { compactWithSafetyTimeout } from "../embedded-agent-runner/compaction-safety-timeout.js";
import { _resetGuardState, createRequestCompactionTool } from "./request-compaction-tool.js";

const sessionKey = "agent:main:closed-scope-compaction";

afterEach(() => _resetGuardState(sessionKey));

it("compacts after the requesting turn's work scope closes", async () => {
  const laneReleased = createDeferredCore();
  const compactionSettled = createDeferredCore<{
    ok: boolean;
    compacted: boolean;
    reason?: string;
  }>();
  const failureEvents: string[] = [];
  const turnScope = new AsyncWorkScope();
  const tool = createRequestCompactionTool({
    agentSessionKey: sessionKey,
    sessionId: "closed-scope-session",
    getContextUsage: () => 0.77,
    enqueueSystemEvent: (text) => {
      failureEvents.push(text);
      return true;
    },
    triggerCompaction: async () => {
      await laneReleased.promise;
      let result;
      try {
        result = await compactWithSafetyTimeout(async () => ({ ok: true, compacted: true }));
      } catch (error) {
        result = buildCompactionFailureResult(
          error instanceof Error ? error.message : String(error),
        );
      }
      compactionSettled.resolve(result);
      return result;
    },
  });

  const acknowledgment = await turnScope.run(() =>
    tool.execute("closed-scope-call", { reason: "compact after this turn" }),
  );
  expect(acknowledgment.details).toMatchObject({ status: "compaction_requested" });
  await turnScope.drain();
  laneReleased.resolve();

  expect(await compactionSettled.promise).toEqual({ ok: true, compacted: true });
  expect(failureEvents).toEqual([]);
});
