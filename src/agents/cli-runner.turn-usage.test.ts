/** Tests that a CLI turn's whole-turn usage reaches the persisted assistant transcript. */
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { upsertSessionEntry } from "../plugin-sdk/session-store-runtime.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { runPreparedCliAgent } from "./cli-runner.js";
import { buildPreparedCliRunContext, requireRecord } from "./cli-runner.test-helpers.js";
import { buildCliTranscriptCounters } from "./cli-transcript-usage.js";

const { executePreparedCliRunMock } = vi.hoisted(() => ({
  executePreparedCliRunMock: vi.fn(),
}));

// mock-isolation: The test supplies parsed CLI output; no backend process may be spawned.
vi.mock("./cli-runner/execute.runtime.js", () => ({
  executePreparedCliRun: executePreparedCliRunMock,
}));

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-cli-turn-usage-");

it("prices additional requests at their own model and tier without changing the latest parent context", async () => {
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
  const childModel = "tiered-usage-fixture";
  const latestParent = { input: 2, output: 1, cacheRead: 27_376 };
  executePreparedCliRunMock.mockResolvedValue({
    text: "done",
    rawText: "done",
    sessionId: "native-session",
    usage: latestParent,
    diagnosticUsage: { input: 6, output: 77, cacheRead: 54_631 },
    additionalModelUsage: [
      {
        model: childModel,
        usage: { input: 60, output: 3, cacheRead: 10, cacheWrite: 20, cacheWrite1h: 10 },
      },
      {
        model: childModel,
        usage: { input: 50, output: 5, cacheRead: 30, cacheWrite: 30, cacheWrite1h: 20 },
      },
    ],
  });
  const low = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 };
  const context = buildPreparedCliRunContext({
    sessionTarget,
    workspaceDir: root,
    runId: "run-claude-turn-usage",
    config: {
      models: {
        providers: {
          "claude-cli": {
            baseUrl: "https://usage.invalid",
            models: [
              {
                id: childModel,
                name: childModel,
                input: ["text"],
                reasoning: false,
                maxTokens: 128,
                cost: {
                  ...low,
                  tieredPricing: [
                    { ...low, range: [0, 100] },
                    { input: 4, output: 8, cacheRead: 0.4, cacheWrite: 5, range: [100, 1_000] },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  });
  Object.assign(context.params, {
    storePath: sessionTarget.storePath,
    persistAssistantTranscript: true,
  });

  const result = await runPreparedCliAgent(context);

  // Live context metadata stays on the latest model call.
  expect(result.meta.agentMeta?.usage).toEqual(latestParent);
  expect(result.meta.agentMeta?.lastCallUsage).toEqual(latestParent);
  const messages = (await loadTranscriptEvents(sessionTarget)).flatMap((event) =>
    typeof event === "object" && event !== null && "message" in event ? [event.message] : [],
  );
  expect(messages).toHaveLength(1);
  // Transcript counters account for the whole turn; the context marker keeps the last call.
  const persisted = requireRecord(messages[0], "assistant message").usage;
  expect(persisted).toEqual({
    costStatus: "complete",
    modelUsage: [
      expect.objectContaining({
        model: context.modelId,
        count: 1,
        totalTokens: 54_714,
        cost: expect.objectContaining({ total: expect.closeTo(0.0062451, 12) }),
      }),
      expect.objectContaining({
        model: childModel,
        count: 2,
        totalTokens: 208,
        cost: {
          input: expect.closeTo(0.00026, 12),
          output: expect.closeTo(0.000046, 12),
          cacheRead: expect.closeTo(0.000013, 12),
          cacheWrite: expect.closeTo(0.0002425, 12),
          total: expect.closeTo(0.0005615, 12),
        },
      }),
    ],
    input: 116,
    output: 85,
    cacheRead: 54_671,
    cacheWrite: 50,
    cacheWrite1h: 30,
    totalTokens: 54_922,
    // Parent: 6,245.1 microdollars via priceAs; 90- and 110-token child prompts: 99.5 and 462.
    cost: {
      input: expect.closeTo(0.000272, 12),
      output: expect.closeTo(0.000816, 12),
      cacheRead: expect.closeTo(0.0054761, 12),
      cacheWrite: expect.closeTo(0.0002425, 12),
      total: expect.closeTo(0.0068066, 12),
    },
    contextUsage: { state: "available", promptTokens: 27_378, totalTokens: 27_379 },
  });
  const diagnostic = result.meta.agentMeta?.diagnosticUsage;
  expect(buildCliTranscriptCounters(diagnostic, diagnostic?.cost)).toEqual(persisted);
  expect(result.meta.agentMeta?.costUsd).toBeCloseTo(0.0068066, 12);
  expect(result.meta.agentMeta?.diagnosticUsage).toMatchObject({
    total: 54_922,
    costStatus: "complete",
    cost: { total: result.meta.agentMeta?.costUsd },
  });
});
