import type { Context, Model, SimpleStreamOptions } from "openclaw/plugin-sdk/llm";
import { describe, expect, it } from "vitest";
import { makeTextToolResult } from "../../../test/helpers/text-tool-result.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { applyAgentCompactionSettingsFromConfig } from "../agent-settings.js";
import { buildRuntimeContextCustomMessage } from "../embedded-agent-runner/run/runtime-context-prompt.js";
import { textStream } from "./agent-session-boundary.test-support.js";
import { agentSessionAutomaticCompaction } from "./agent-session-compaction.js";
import {
  createAssistant,
  createAssistantResultStream,
  collectCompactionEnds,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "./agent-session-loop-correctness.test-support.js";
import { createResourceLoader } from "./agent-session-loop-resource-loader.test-support.js";
import { extractTextContent } from "./agent-session-utils.js";
import { checkpointText } from "./compaction/checkpoint.test-support.js";
import { createCompactionRequestBudget } from "./compaction/request-budget.js";
import { SessionManager } from "./session-manager.js";
import { SettingsManager } from "./settings-manager.js";

registerAgentSessionLoopTestLifecycle();

function smallSettings() {
  return SettingsManager.inMemory({
    compaction: { reserveTokens: 1_024, keepRecentTokens: 1 },
    retry: { enabled: false },
  });
}

function configuredSettings(model: Model) {
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
  applyAgentCompactionSettingsFromConfig({
    settingsManager,
    contextTokenBudget: model.contextWindow,
  });
  return settingsManager;
}

describe("AgentSession small-context compaction", () => {
  it.each([
    { name: "a larger canonical user", rows: 600, extra: undefined },
    {
      name: "new additive context beside a reused user",
      rows: 280,
      extra: "New prompt context. ".repeat(220),
    },
  ])("does not undercount $name with a keyed carrier", async ({ rows, extra }) => {
    const model = { ...testModel, contextWindow: 4_096, maxTokens: 1_024 };
    const settingsManager = smallSettings();
    const sessionManager = SessionManager.inMemory();
    sessionManager.appendMessage({ role: "user", content: "Earlier request", timestamp: 1 });
    sessionManager.appendMessage(createAssistant(model, "Earlier answer"));
    const canonicalUser = {
      role: "user" as const,
      content: "Protected recorded request. ".repeat(rows),
      timestamp: 3,
      idempotencyKey: "retained-canonical-user",
    };
    const userId = sessionManager.appendMessage(canonicalUser);
    const carrier = buildRuntimeContextCustomMessage("Retained runtime context");
    if (!carrier) {
      throw new Error("Expected a runtime context carrier");
    }
    sessionManager.appendCustomMessageEntry(
      carrier.customType,
      carrier.content,
      carrier.display,
      carrier.details,
    );
    const { session } = await createTestSession({
      model,
      settingsManager,
      sessionManager,
      resourceLoader: await createResourceLoader((api) => {
        api.on("session_before_compact", async () => ({
          compaction: {
            summary: "Earlier work completed.",
            firstKeptEntryId: userId,
            tokensBefore: 0,
          },
        }));
      }),
      systemPrompt: "Preserve project requirements.",
    });
    const before = structuredClone(sessionManager.getBranch());
    const budget = createCompactionRequestBudget({
      contextWindow: model.contextWindow,
      reserveTokens: 1_024,
      systemPrompt: session.systemPrompt,
      pendingPrompt: extra ? `${extra}\n\nRebuilt prompt` : "Rebuilt prompt",
      pendingAdditivePrompt: extra,
      pendingUserIdempotencyKey: canonicalUser.idempotencyKey,
    });

    await expect(
      session[agentSessionAutomaticCompaction](undefined, "unresolved", undefined, {
        requestBudget: budget,
      }),
    ).rejects.toThrow("No complete recent message fits");

    expect(sessionManager.getBranch()).toEqual(before);
    expect(streamMocks.streamSimple).not.toHaveBeenCalled();
  });

  it("leaves history intact when a complete tool-call/result tail cannot fit", async () => {
    const model = { ...testModel, contextWindow: 4_096, maxTokens: 1_024 };
    const settingsManager = smallSettings();
    const sessionManager = SessionManager.inMemory();
    sessionManager.appendMessage(makeUserMessage("Read the large archive.", 1));
    sessionManager.appendMessage(
      createAssistant(
        model,
        [
          {
            type: "toolCall",
            id: "large-read",
            name: "read",
            arguments: { path: "/workspace/large.txt" },
          },
        ],
        "toolUse",
      ),
    );
    sessionManager.appendMessage(
      makeTextToolResult("large-read", "read", "Large archive output. ".repeat(1_000), false, 3),
    );
    const { session } = await createTestSession({ model, settingsManager, sessionManager });
    const before = structuredClone(sessionManager.getBranch());
    const budget = createCompactionRequestBudget({
      contextWindow: model.contextWindow,
      reserveTokens: 1_024,
      systemPrompt: session.systemPrompt,
      tools: session.state.tools,
    });

    await expect(
      session[agentSessionAutomaticCompaction](undefined, "unresolved", undefined, {
        requestBudget: budget,
      }),
    ).rejects.toThrow("No complete recent message fits");

    expect(sessionManager.getBranch()).toEqual(before);
    expect(streamMocks.streamSimple).not.toHaveBeenCalled();
  });

  it.each(["retain", "drop", "missing"] as const)(
    "enforces admitted input preservation without a prepared budget (%s)",
    async (mode) => {
      const sessionManager = SessionManager.inMemory();
      sessionManager.appendMessage({ role: "user", content: "Earlier request", timestamp: 1 });
      sessionManager.appendMessage(createAssistant(testModel, "Earlier answer", "stop"));
      const pending = { role: "user" as const, content: "Approved current input", timestamp: 3 };
      const pendingId = sessionManager.appendMessage(pending);
      const carrierId = sessionManager.appendCustomMessageEntry(
        "runtime-context",
        "Current runtime context",
        false,
      );
      const { session } = await createTestSession({
        sessionManager,
        settingsManager: SettingsManager.inMemory({
          compaction: { keepRecentTokens: 1, reserveTokens: 1_024 },
        }),
        resourceLoader: await createResourceLoader((api) => {
          api.on("session_before_compact", async () => ({
            compaction: {
              summary: "Earlier request answered.",
              firstKeptEntryId: mode === "drop" ? carrierId : pendingId,
              tokensBefore: 100,
            },
          }));
        }),
      });
      const before = structuredClone(sessionManager.getBranch());
      const work = session[agentSessionAutomaticCompaction](undefined, undefined, undefined, {
        pendingUserEntryId: mode === "missing" ? "unrelated-admission" : pendingId,
      });
      if (mode === "retain") {
        await work;
        expect(session.messages).toContainEqual(pending);
      } else {
        await expect(work).rejects.toThrow(
          mode === "drop"
            ? "retain the unprocessed pending user"
            : "find the admitted pending user",
        );
        expect(sessionManager.getBranch()).toEqual(before);
      }
      expect(streamMocks.streamSimple).not.toHaveBeenCalled();
    },
  );

  it("reserves a recorder-persisted pending user once when retaining its exact row", async () => {
    const model = { ...testModel, contextWindow: 4_096, maxTokens: 1_024 };
    const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
    applyAgentCompactionSettingsFromConfig({
      settingsManager,
      contextTokenBudget: model.contextWindow,
    });
    const sessionManager = SessionManager.inMemory();
    sessionManager.appendMessage({
      role: "user",
      content: "Earlier project context. ".repeat(60),
      timestamp: 1,
    });
    sessionManager.appendMessage(
      createAssistant(model, [{ type: "text", text: "Earlier answer. ".repeat(80) }]),
    );
    const pending = "Process this pending project material. ".repeat(150);
    const pendingKey = "pending-budget-user";
    const pendingUser = {
      role: "user" as const,
      content: pending,
      idempotencyKey: pendingKey,
      timestamp: 3,
    };
    sessionManager.appendMessage(pendingUser);
    const { session } = await createTestSession({
      model,
      settingsManager,
      sessionManager,
      systemPrompt: "Preserve project requirements.",
    });
    streamMocks.streamSimple.mockImplementation((activeModel: Model) =>
      createAssistantResultStream(
        createAssistant(activeModel, [
          {
            type: "text",
            text: checkpointText({
              Done: "Earlier project context was processed.",
              "Pending asks": "The latest user request still needs an answer.",
            }),
          },
        ]),
      ),
    );
    const budget = createCompactionRequestBudget({
      contextWindow: model.contextWindow,
      reserveTokens: settingsManager.getCompactionReserveTokens(),
      systemPrompt: session.agent.state.systemPrompt,
      tools: session.agent.state.tools,
      pendingPrompt: pending,
      pendingUserIdempotencyKey: pendingKey,
    });

    await session[agentSessionAutomaticCompaction](undefined, "unresolved", undefined, {
      requestBudget: budget,
    });

    const pendingUsers = session.messages.filter(
      (message) =>
        message.role === "user" &&
        "idempotencyKey" in message &&
        message.idempotencyKey === pendingKey,
    );
    expect(pendingUsers).toHaveLength(1);
    expect(pendingUsers[0]).toMatchObject({ content: pending });
    expect(sessionManager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(
      1,
    );
  });
  it("keeps a fresh 32K conversation intact and compacts growing history within summary headroom", async () => {
    const model = { ...testModel, contextWindow: 32_768, maxTokens: 8_192 };
    const settingsManager = configuredSettings(model);
    const sessionManager = SessionManager.inMemory();
    const { session } = await createTestSession({ model, settingsManager, sessionManager });
    const summaryBudgets: number[] = [];
    const firstPrompt = "Remember that the project uses blue buttons.";
    const secondPrompt = `Review the module results and preserve button contrast.\n${"The module output needs a careful accessibility review.\n".repeat(1_400)}`;
    const firstAnswer = `Blue buttons are the project decision.\n${"Validated widget: blue buttons remain accessible.\n".repeat(600)}`;
    let userTurns = 0;
    streamMocks.streamSimple.mockImplementation(
      (activeModel: Model, context: Context, options?: SimpleStreamOptions) => {
        const userMessage = context.messages.findLast((message) => message.role === "user");
        const userText = userMessage && extractTextContent(userMessage.content);
        if (userText !== firstPrompt && userText !== secondPrompt) {
          expect(options?.maxTokens).toBeTypeOf("number");
          summaryBudgets.push(options!.maxTokens!);
          return textStream(
            activeModel,
            checkpointText({ Decisions: "The project uses blue buttons." }),
            "stop",
            100,
          );
        }
        userTurns += 1;
        return textStream(
          activeModel,
          userTurns === 1 ? firstAnswer : "Completed the accessibility review.",
          "stop",
          userTurns === 1 ? 12_824 : 24_577,
        );
      },
    );
    const compactionEvents = collectCompactionEnds(session);

    await session.prompt(firstPrompt);
    expect(compactionEvents).toHaveLength(0);
    expect(sessionManager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);

    await session.prompt(secondPrompt);
    expect(compactionEvents, JSON.stringify(compactionEvents)).toMatchObject([
      { outcome: { status: "completed" } },
    ]);
    expect(
      sessionManager.getEntries().filter((entry) => entry.type === "compaction"),
    ).toMatchObject([{ summary: expect.stringContaining("blue buttons") }]);
    expect(summaryBudgets.length).toBeGreaterThan(0);
    expect(summaryBudgets.every((budget) => budget > 0)).toBe(true);
    expect(
      session.messages.some((message) => JSON.stringify(message).includes("blue buttons")),
    ).toBe(true);
  });
});
