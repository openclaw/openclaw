import type { Model } from "openclaw/plugin-sdk/llm";
import { describe, expect, it } from "vitest";
import { makeTextToolResult } from "../../../test/helpers/text-tool-result.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { applyAgentCompactionSettingsFromConfig } from "../agent-settings.js";
import { buildRuntimeContextCustomMessage } from "../embedded-agent-runner/run/runtime-context-prompt.js";
import { agentSessionAutomaticCompaction } from "./agent-session-compaction.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "./agent-session-loop-correctness.test-support.js";
import { createResourceLoader } from "./agent-session-loop-resource-loader.test-support.js";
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
      session[agentSessionAutomaticCompaction](undefined, "unresolved", {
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
      session[agentSessionAutomaticCompaction](undefined, "unresolved", {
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
      const work = session[agentSessionAutomaticCompaction](undefined, undefined, {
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

    await session[agentSessionAutomaticCompaction](undefined, "unresolved", {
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

  it("fits the summary request to a recovery window smaller than the catalog window", async () => {
    const model = { ...testModel, contextWindow: 128_000, maxTokens: 1_024 };
    const servingWindow = 8_000;
    const settingsManager = smallSettings();
    const sessionManager = SessionManager.inMemory();
    for (let turn = 0; turn < 10; turn += 1) {
      sessionManager.appendMessage(
        makeUserMessage(`Request ${turn}. ${"detail ".repeat(1_000)}`, turn + 1),
      );
      sessionManager.appendMessage(createAssistant(model, `Answer ${turn}.`));
    }
    sessionManager.appendMessage(makeUserMessage("Latest request.", 11));
    const { session } = await createTestSession({ model, settingsManager, sessionManager });
    const requestChars: number[] = [];
    streamMocks.streamSimple.mockImplementation(
      (activeModel: Model, context: { messages: unknown[] }) => {
        requestChars.push(JSON.stringify(context.messages).length);
        return createAssistantResultStream(
          createAssistant(activeModel, [{ type: "text", text: checkpointText() }]),
        );
      },
    );

    await session[agentSessionAutomaticCompaction](undefined, "unresolved", {
      requestBudget: createCompactionRequestBudget({
        contextWindow: servingWindow,
        reserveTokens: 1_024,
        systemPrompt: session.agent.state.systemPrompt,
        tools: session.agent.state.tools,
      }),
    });

    expect(sessionManager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(
      1,
    );
    expect(requestChars.length).toBeGreaterThan(0);
    for (const chars of requestChars) {
      expect(chars / 4).toBeLessThan(servingWindow);
    }
  });

  it.each([
    { route: "same route", override: {}, scales: true },
    { route: "different provider", override: { provider: "previous-provider" }, scales: false },
    { route: "different model", override: { id: "previous-model" }, scales: false },
    { route: "different API", override: { api: "openai-completions" as const }, scales: false },
  ])(
    "uses cold checkpoint calibration only for the same route ($route)",
    async ({ override, scales }) => {
      const model = { ...testModel, contextWindow: 8_192, maxTokens: 1_024 };
      const sessionManager = SessionManager.inMemory();
      await sessionManager.appendMessageAsync(makeUserMessage("Earlier project requirements.", 1));
      await sessionManager.appendMessageAsync(
        createAssistant({ ...model, ...override }, "Earlier answer.", "stop", 7_000),
      );
      await sessionManager.appendMessageAsync(makeUserMessage("Latest request.", 3));
      const { session } = await createTestSession({
        model,
        sessionManager,
        settingsManager: smallSettings(),
      });
      streamMocks.streamSimple.mockImplementation((activeModel: Model) =>
        createAssistantResultStream(
          createAssistant(activeModel, [{ type: "text", text: checkpointText() }]),
        ),
      );

      const compact = session.compact();

      if (scales) {
        await expect(compact).rejects.toThrow("leave no room for history in the context window");
        expect(streamMocks.streamSimple).not.toHaveBeenCalled();
        return;
      }
      await compact;
      const request = streamMocks.streamSimple.mock.calls[0]?.[1];
      expect(JSON.stringify(request?.messages[0])).toContain("Earlier project requirements.");
    },
  );

  it("fits a manual checkpoint's quotes to the model window", async () => {
    const model = { ...testModel, contextWindow: 8_192, maxTokens: 1_024 };
    const sessionManager = SessionManager.inMemory();
    for (let turn = 0; turn < 20; turn += 1) {
      sessionManager.appendMessage(
        makeUserMessage(`Ask ${turn}. ${"requirement ".repeat(400)}`, turn + 1),
      );
      sessionManager.appendMessage(createAssistant(model, `Answer ${turn}.`));
    }
    sessionManager.appendMessage(makeUserMessage("Latest request.", 21));
    const { session } = await createTestSession({
      model,
      settingsManager: smallSettings(),
      sessionManager,
    });
    streamMocks.streamSimple.mockImplementation((activeModel: Model) =>
      createAssistantResultStream(
        createAssistant(activeModel, [{ type: "text", text: checkpointText() }]),
      ),
    );

    const result = await session.compact();

    expect(result.summary).toContain("Ask 19.");
    expect(result.summary.length / 4).toBeLessThan(model.contextWindow - 1_024);
  });

  it("commits a manual checkpoint after refitting a measured cold overflow", async () => {
    const model = { ...testModel, contextWindow: 8_192, maxTokens: 1_024 };
    const providerInputLimit = 6_000;
    const latest = "Keep the latest request in the checkpoint input.";
    const sessionManager = SessionManager.inMemory();
    for (let turn = 0; turn < 20; turn += 1) {
      await sessionManager.appendMessageAsync(
        makeUserMessage(`Ask ${turn}. ${"requirement ".repeat(400)}`, turn + 1),
      );
      await sessionManager.appendMessageAsync(createAssistant(model, `Answer ${turn}.`));
    }
    await sessionManager.appendMessageAsync(makeUserMessage(latest, 21));
    const { session } = await createTestSession({
      model,
      settingsManager: smallSettings(),
      sessionManager,
    });
    const requests: { inputTokens: number; payload: string }[] = [];
    streamMocks.streamSimple.mockImplementation(
      (activeModel: Model, context: { messages: unknown[] }) => {
        const payload = JSON.stringify(context);
        // The fixture charges two bytes per token independently of OpenClaw's history estimate.
        const inputTokens = Math.ceil(Buffer.byteLength(payload) / 2);
        requests.push({ inputTokens, payload });
        if (inputTokens > providerInputLimit) {
          return createAssistantResultStream({
            ...createAssistant(activeModel, [], "error"),
            errorMessage: `prompt is too long: ${inputTokens} tokens > ${providerInputLimit} maximum`,
          });
        }
        return createAssistantResultStream(
          createAssistant(activeModel, [{ type: "text", text: checkpointText() }]),
        );
      },
    );

    await session.compact();

    expect(requests).toHaveLength(2);
    expect(requests[0]?.inputTokens).toBeGreaterThan(providerInputLimit);
    expect(requests[1]?.inputTokens).toBeLessThanOrEqual(providerInputLimit - 1_024);
    expect(requests[1]?.payload).toContain(latest);
    expect(sessionManager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(
      1,
    );
  });
});
