/** Tests that a CLI turn's whole-turn usage reaches the persisted assistant transcript. */
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { upsertSessionEntry } from "../plugin-sdk/session-store-runtime.js";
import { withEnvAsync } from "../test-utils/env.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { parseCliOutput } from "./cli-output.js";
import { createClaudeBackend, joinJsonlFrames } from "./cli-output.test-helpers.js";
import { runPreparedCliAgent } from "./cli-runner.js";
import { buildPreparedCliRunContext, requireRecord } from "./cli-runner.test-helpers.js";
import { resolveClaudeCliProjectDirForWorkspace } from "./command/claude-cli-project-dir.js";

const { executePreparedCliRunMock } = vi.hoisted(() => ({
  executePreparedCliRunMock: vi.fn(),
}));

// mock-isolation: The test supplies parsed CLI output; no backend process may be spawned.
vi.mock("./cli-runner/execute.runtime.js", () => ({
  executePreparedCliRun: executePreparedCliRunMock,
}));

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-cli-turn-usage-");

async function prepareUsageRun() {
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

  return { context, root, sessionTarget };
}

it("persists the terminal Claude turn usage for a multi-call turn", async () => {
  const { context, sessionTarget } = await prepareUsageRun();
  // The Claude stream parser keeps the latest model call apart from the terminal turn total.
  executePreparedCliRunMock.mockResolvedValue({
    text: "done",
    rawText: "done",
    sessionId: "native-session",
    usage: { input: 2, output: 1, cacheRead: 27_376 },
    diagnosticUsage: { input: 6, output: 77, cacheRead: 54_631 },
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

it.each([
  { childModel: "sonnet", childCost: 0.001, foreground: true },
  { childModel: "claude-haiku-5-5", childCost: 0.00005, foreground: false },
])(
  "prices finalized $childModel calls once on the originating Claude turn",
  async ({ childModel, childCost, foreground }) => {
    const { context, root, sessionTarget } = await prepareUsageRun();
    const nativeSessionId = "7c50dc45-421b-475b-a38a-1924ce63f548";
    const session = { session_id: nativeSessionId };
    const parent = { input_tokens: 50, output_tokens: 25 };
    const taskStart = {
      type: "user",
      uuid: "child-input",
      ...session,
      parent_tool_use_id: "toolu_child",
      agent_id: "abc123",
      message: { role: "user", content: [{ type: "text", text: "Count items." }] },
    };
    const endTime = Date.parse("2026-11-01T00:00:01Z");
    const child = {
      type: "assistant",
      ...session,
      parent_tool_use_id: "toolu_child",
      message: {
        id: "msg_child",
        model: childModel,
        content: [{ type: "text", text: "Child done." }],
        usage: { input_tokens: 50, output_tokens: 1 },
      },
    };
    executePreparedCliRunMock.mockImplementationOnce(async () =>
      parseCliOutput({
        raw: joinJsonlFrames(
          { type: "system", subtype: "init", ...session },
          {
            type: "system",
            subtype: "task_started",
            task_type: "local_agent",
            task_id: "abc123",
            tool_use_id: "toolu_child",
            ...session,
          },
          ...(foreground ? [taskStart] : [child, child]),
          { ...child, isReplay: true, message: { ...child.message, id: "msg_previous_turn" } },
          {
            type: "system",
            subtype: "task_updated",
            task_id: "abc123",
            patch: { end_time: endTime },
            ...session,
          },
          {
            type: "assistant",
            ...session,
            message: {
              id: "msg_parent",
              model: "sonnet",
              content: [{ type: "text", text: "Done." }],
              usage: parent,
            },
          },
          {
            type: "result",
            subtype: "success",
            result: "Done.",
            ...session,
            usage: { input_tokens: 100, output_tokens: 50 },
            // A resumed Claude session can include historical costs in these fields.
            total_cost_usd: 4,
            modelUsage: { [childModel]: { inputTokens: 100_000, outputTokens: 50_000 } },
          },
        ),
        backend: createClaudeBackend("claude"),
        providerId: "claude-cli",
        outputMode: "jsonl",
      }),
    );
    const result = await withEnvAsync({ CLAUDE_CONFIG_DIR: root }, async () => {
      const project = resolveClaudeCliProjectDirForWorkspace({ workspaceDir: root });
      const dir = path.join(project, nativeSessionId, "subagents");
      await fs.mkdir(dir, { recursive: true });
      const nativeChild = {
        type: "assistant",
        sessionId: nativeSessionId,
        agentId: "abc123",
        isSidechain: true,
        timestamp: "2026-11-01T00:00:00Z",
        message: {
          ...child.message,
          stop_reason: "end_turn",
          usage: { input_tokens: 50, output_tokens: 90 },
        },
      };
      await fs.writeFile(
        path.join(dir, "agent-abc123.jsonl"),
        joinJsonlFrames(
          { ...nativeChild, message: { ...nativeChild.message, id: "msg_previous_turn" } },
          {
            type: "user",
            uuid: taskStart.uuid,
            sessionId: nativeSessionId,
            agentId: "abc123",
            isSidechain: true,
          },
          nativeChild,
          nativeChild,
          {
            ...nativeChild,
            timestamp: "2026-11-01T00:00:02Z",
            message: { ...nativeChild.message, id: "msg_later_turn" },
          },
        ),
      );
      return runPreparedCliAgent(context);
    });

    expect(result.meta.agentMeta?.lastCallUsage).toMatchObject({ input: 50, output: 25 });
    const expectedCost = 0.0007 + childCost;
    expect(result.meta.agentMeta?.costUsd).toBeCloseTo(expectedCost, 12);
    const messages = (await loadTranscriptEvents(sessionTarget)).flatMap((event) =>
      typeof event === "object" && event !== null && "message" in event ? [event.message] : [],
    );
    expect(requireRecord(messages.at(-1), "assistant message").usage).toMatchObject({
      input: 150,
      output: 140,
      cost: { total: expect.closeTo(expectedCost, 12) },
      contextUsage: { state: "available", promptTokens: 50, totalTokens: 75 },
    });
  },
);
