import { assert, expect, it, vi } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { agentSessionAutomaticCompaction } from "./agent-session-compaction.js";
import {
  createAssistant,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "./agent-session-loop-correctness.test-support.js";
import { createResourceLoader } from "./agent-session-loop-resource-loader.test-support.js";
import { createCompactionRequestBudget } from "./compaction/request-budget.js";
import { SessionManager } from "./session-manager.js";
import { SettingsManager } from "./settings-manager.js";

registerAgentSessionLoopTestLifecycle();

function inputTokens(
  system: string | undefined,
  messages: Array<{ role: string; content?: unknown }>,
  tools: unknown = [],
) {
  return Math.ceil(
    JSON.stringify({
      system,
      tools: tools ?? [],
      messages: messages.map(({ role, content }) => ({ role, content })),
    }).length / 4,
  );
}

it.each([
  "unchanged",
  "growing",
  "discarded pending user",
  "processed pending user",
  "processed fixed overhead",
  "unchanged fixed overhead",
  "growing fixed overhead",
])("validates %s history against the foreground request", async (outcome) => {
  const processed = outcome.startsWith("processed");
  const fixedOnly = outcome.endsWith("fixed overhead");
  const model = { ...testModel, contextWindow: 4_096, maxTokens: 256 };
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true, reserveTokens: 1_024, keepRecentTokens: 1 },
    retry: { enabled: false },
  });
  const sessionManager = SessionManager.inMemory();
  const keptId = sessionManager.appendMessage(makeUserMessage("Continue the project.", 1));
  const originalSummary = "The project uses blue buttons. ".repeat(40);
  sessionManager.appendCompaction(originalSummary, keptId, 2_000);
  sessionManager.appendMessage(createAssistant(model, [{ type: "text", text: "Ready." }]));
  const pending = "Pending project material. ".repeat(550);
  const pendingKey = outcome.endsWith("pending user") ? "protected-pending" : undefined;
  let firstKeptEntryId = keptId;
  if (pendingKey) {
    const pendingUser: PersistedUserTurnMessage = {
      role: "user",
      content: pending,
      idempotencyKey: pendingKey,
      timestamp: 3,
    };
    sessionManager.appendMessage(pendingUser);
    const contextId = sessionManager.appendCustomMessageEntry(
      "runtime-context",
      "Retained context",
      false,
    );
    assert(contextId);
    firstKeptEntryId = contextId;
  }
  const hook = vi.fn(async () => ({
    compaction: {
      summary:
        pendingKey || processed
          ? "Earlier work completed."
          : outcome.startsWith("unchanged")
            ? originalSummary
            : originalSummary.repeat(2),
      firstKeptEntryId,
      tokensBefore: 2_000,
    },
  }));
  const { session } = await createTestSession({
    model,
    settingsManager,
    sessionManager,
    resourceLoader: await createResourceLoader((api) => {
      api.on("session_before_compact", hook);
    }),
    ...(fixedOnly ? { systemPrompt: "Required operating instructions. ".repeat(340) } : {}),
  });
  const before = structuredClone(sessionManager.getBranch());
  const budget = createCompactionRequestBudget({
    contextWindow: model.contextWindow,
    reserveTokens: 1_024,
    systemPrompt: session.systemPrompt,
    pendingPrompt: fixedOnly ? undefined : pending,
    pendingUserIdempotencyKey: pendingKey,
  });
  if (fixedOnly) {
    expect(budget.fixedTokens).toBeGreaterThan(model.contextWindow - budget.reserveTokens);
    expect(inputTokens(session.systemPrompt, session.messages) + model.maxTokens).toBeLessThan(
      model.contextWindow,
    );
  }
  const result = session[agentSessionAutomaticCompaction](undefined, undefined, {
    requestBudget: processed ? { ...budget, pendingTokens: 0 } : budget,
  });
  if (processed) {
    await result;
    expect(sessionManager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(
      2,
    );
    expect(
      session.messages.some(
        (message) =>
          message.role === "user" &&
          "idempotencyKey" in message &&
          message.idempotencyKey === pendingKey,
      ),
    ).toBe(false);
    expect(inputTokens(session.systemPrompt, session.messages) + model.maxTokens).toBeLessThan(
      model.contextWindow,
    );
  } else {
    await expect(result).rejects.toThrow(
      pendingKey ? "retain the unprocessed pending user request" : "foreground request budget",
    );
    expect(sessionManager.getBranch()).toEqual(before);
  }
  expect(hook).toHaveBeenCalledOnce();
  expect(streamMocks.streamSimple).not.toHaveBeenCalled();
});
