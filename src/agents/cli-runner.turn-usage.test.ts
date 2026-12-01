/** Tests that a CLI turn's whole-turn usage reaches the persisted assistant transcript. */
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { upsertSessionEntry } from "../plugin-sdk/session-store-runtime.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { runPreparedCliAgent } from "./cli-runner.js";
import { buildPreparedCliRunContext, requireRecord } from "./cli-runner.test-helpers.js";

const { executePreparedCliRunMock } = vi.hoisted(() => ({
  executePreparedCliRunMock: vi.fn(),
}));

// mock-isolation: The test supplies parsed CLI output; no backend process may be spawned.
vi.mock("./cli-runner/execute.runtime.js", () => ({
  executePreparedCliRun: executePreparedCliRunMock,
}));

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-cli-turn-usage-");

it("persists the terminal Claude turn usage for a multi-call turn", async () => {
  const root = sessionDirs.make();
  const sessionTarget = {
    agentId: "main",
    sessionId: "cli-turn-usage-session",
    sessionKey: "agent:main:cli-turn-usage",
    storePath: path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite"),
  };
  await upsertSessionEntry({
    ...sessionTarget,
    entry: { sessionId: sessionTarget.sessionId, updatedAt: Date.now() },
  });
  // The Claude stream parser keeps the latest model call apart from the terminal turn total.
  executePreparedCliRunMock.mockResolvedValue({
    text: "done",
    rawText: "done",
    sessionId: "native-session",
    usage: { input: 2, output: 1, cacheRead: 27_376 },
    diagnosticUsage: { input: 6, output: 77, cacheRead: 54_631 },
  });
  const context = buildPreparedCliRunContext({
    sessionTarget,
    workspaceDir: root,
    runId: "run-claude-turn-usage",
  });
  Object.assign(context.params, {
    config: {},
    storePath: sessionTarget.storePath,
    persistAssistantTranscript: true,
  });

  const result = await runPreparedCliAgent(context);

  // Live context metadata stays on the latest model call.
  expect(result.meta.agentMeta?.lastCallUsage).toMatchObject({ output: 1, cacheRead: 27_376 });
  const messages = (await loadTranscriptEvents(sessionTarget)).flatMap((event) =>
    typeof event === "object" && event !== null && "message" in event ? [event.message] : [],
  );
  expect(messages).toHaveLength(1);
  // Transcript counters account for the whole turn; the context marker keeps the last call.
  expect(requireRecord(messages[0], "assistant message").usage).toEqual({
    input: 6,
    output: 77,
    cacheRead: 54_631,
    cacheWrite: 0,
    totalTokens: 54_714,
    // The whole turn is priced once at the Sonnet API rate ($2/$10/$0.10 per M), via priceAs.
    cost: {
      input: 0.000012,
      output: 0.00077,
      cacheRead: 0.0054631,
      cacheWrite: 0,
      total: expect.closeTo(0.0062451, 12),
    },
    contextUsage: { state: "available", promptTokens: 27_378, totalTokens: 27_379 },
  });
  expect(result.meta.agentMeta?.costUsd).toBeCloseTo(0.0062451, 12);
});

it("keeps the turn usage when a message-tool send delivered the reply", async () => {
  const root = sessionDirs.make();
  const sessionTarget = {
    agentId: "main",
    sessionId: "cli-delivered-usage-session",
    sessionKey: "agent:main:cli-delivered-usage",
    storePath: path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite"),
  };
  await upsertSessionEntry({
    ...sessionTarget,
    entry: { sessionId: sessionTarget.sessionId, updatedAt: Date.now() },
  });
  // The reply went out through the message tool, so the run itself has no answer text.
  executePreparedCliRunMock.mockResolvedValue({
    text: "",
    rawText: "",
    sessionId: "native-session",
    didSendViaMessagingTool: true,
    didDeliverSourceReplyViaMessageTool: true,
    messagingToolSourceReplyPayloads: [
      { text: "Sent with the message tool", sourceReplyFinal: true },
    ],
    usage: { input: 2, output: 1, cacheRead: 27_376 },
    diagnosticUsage: { input: 6, output: 77, cacheRead: 54_631 },
  });
  const context = buildPreparedCliRunContext({
    sessionTarget,
    workspaceDir: root,
    runId: "run-claude-delivered-usage",
  });
  Object.assign(context.params, {
    config: {},
    storePath: sessionTarget.storePath,
    persistAssistantTranscript: true,
  });

  const result = await runPreparedCliAgent(context);

  expect(result.meta.error).toBeUndefined();
  const messages = (await loadTranscriptEvents(sessionTarget)).flatMap((event) =>
    typeof event === "object" && event !== null && "message" in event ? [event.message] : [],
  );
  // One hidden, contentless row carries the whole turn; the delivered send stays the answer.
  expect(messages).toMatchObject([{ role: "assistant", content: [], display: false }]);
  // The command transcript fallback reads this receipt and skips its own usage row.
  expect(result.meta.agentMeta?.turnUsagePersisted).toBe(true);
  expect(requireRecord(messages[0], "usage row").usage).toMatchObject({
    input: 6,
    output: 77,
    cacheRead: 54_631,
    totalTokens: 54_714,
  });
  expect(result.meta.agentMeta?.costUsd).toBeCloseTo(0.0062451, 12);
});
