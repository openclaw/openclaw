import { expect, it, onTestFinished } from "vitest";
import { mainSessionTarget } from "../../../test/helpers/main-session-target.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { attachSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareAgentRunTerminalReply } from "../agent-run-terminal-reply.js";
import { createCatalogCodeModeHarness, resetCodeModeTestState } from "../code-mode.test-support.js";
import { SessionManager } from "../sessions/session-manager.js";
import {
  createSubagentStoreRunFixture,
  persistRegistryFixture,
} from "../subagents/registry/subagent-registry-state.fixture.test-support.js";
import type { SubagentRunRecord } from "../subagents/registry/subagent-registry.types.js";
import { makeAgentAssistantMessage } from "../test-helpers/agent-message-fixtures.js";
import { createAgentsWaitTool } from "./agents-wait-tool.js";

it("collects every full answer beyond the transcript worker queue capacity through Code Mode", async () => {
  onTestFinished(resetCodeModeTestState);
  await withOpenClawTestState(
    { env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" } },
    async (state) => {
      const key = "agent:main:main";
      const storePath = state.statePath("agents", "main", "sessions", "sessions.json");
      const records = new Map<string, SubagentRunRecord>();
      const ids = Array.from({ length: 129 }, (_, index) => `result-${index}`);
      for (const [index, runId] of ids.entries()) {
        const target = mainSessionTarget(runId, `agent:main:subagent:${runId}`, storePath);
        const text = `${runId}:${"x".repeat(4_096)}!`;
        await upsertSessionEntryCore(target, { sessionId: runId, updatedAt: 100 });
        const manager = await SessionManager.openAsync(target, state.sessionsDir());
        await manager.appendMessageAsync(
          attachSessionTranscriptRunId(
            makeAgentAssistantMessage({ content: [{ type: "text", text }], stopReason: "stop" }),
            runId,
          ),
        );
        records.set(
          runId,
          createSubagentStoreRunFixture({
            runId,
            childSessionKey: target.sessionKey,
            childAgentId: "main",
            childSessionIdentity: { sessionId: runId },
            requesterSessionKey: key,
            requesterAgentId: "main",
            collect: true,
            swarmRequesterSessionKey: key,
            expectsCompletionMessage: false,
            execution: {
              status: "terminal",
              startedAt: 100,
              endedAt: 200,
              outcome: { status: "ok" },
              transcriptTarget: target,
            },
            completion: {
              required: false,
              terminalReply: prepareAgentRunTerminalReply({ rawText: text }).terminalReply,
              capturedAt: 200 + index,
            },
            collectorCompletion: { status: "done" },
            delivery: { status: "not_required" },
          }),
        );
      }
      persistRegistryFixture(records);
      const tool = createAgentsWaitTool({ agentSessionKey: key, agentId: "main" });
      const harness = createCatalogCodeModeHarness([tool]);
      const result = await harness.complete(`
        const ids = ${JSON.stringify(ids.toReversed())};
        const summarize = result => ({
          ids: result.completed.map(item => item.runId),
          exact: result.completed.filter(item => item.result === item.runId + ":" + "x".repeat(4096) + "!").length,
          truncated: result.completed.filter(item => item.resultTruncated).length,
          pending: result.pending
        });
        const single = summarize(await agents_wait({ids, timeoutSeconds: 0}));
        const overlapping = await Promise.all(
          [ids.slice(0, 70), ids.slice(-70)].map(async ids =>
            summarize(await agents_wait({ids, timeoutSeconds: 0}))
          )
        );
        return {single, overlapping};
      `);
      expect(result).toMatchObject({
        status: "completed",
        value: {
          single: { ids, exact: ids.length, truncated: 0, pending: [] },
          overlapping: [ids.slice(-70), ids.slice(0, 70)].map((batchIds) => ({
            ids: batchIds,
            exact: batchIds.length,
            truncated: 0,
            pending: [],
          })),
        },
      });
    },
  );
});
