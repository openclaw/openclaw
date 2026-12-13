import { PersistentResponsesTurn } from "@openclaw/ai/internal/openai";
import { expect, it } from "vitest";
import {
  type ProviderPromptState,
  wrapStreamFnWithProviderPromptState,
} from "../embedded-agent-runner/provider-prompt-state.js";
import { createAttemptCompactionThinkingResolver } from "../embedded-agent-runner/run/attempt-compaction-thinking.js";
import { textStream } from "./agent-session-boundary.test-support.js";
import { agentSessionAutomaticCompaction } from "./agent-session-compaction.js";
import {
  createAssistant,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "./agent-session-loop-correctness.test-support.js";
import { checkpointText } from "./compaction/checkpoint.test-support.js";
import { SessionManager } from "./session-manager.js";
import { SettingsManager } from "./settings-manager.js";

registerAgentSessionLoopTestLifecycle();

it.each([
  [undefined, "low", undefined],
  ["off", "off", new PersistentResponsesTurn()],
] as const)(
  "uses fixed compaction effort %s as %s without starting or borrowing a Persistent task",
  async (providerDefault, expected, activeTurn) => {
    const model = {
      ...testModel,
      reasoning: true,
      contextWindow: 4_096,
      maxTokens: 512,
      ...(providerDefault ? { compactionThinkingDefault: providerDefault } : {}),
    };
    const sessionManager = SessionManager.inMemory();
    for (const [index, turn] of ["old", "latest"].entries()) {
      const timestamp = index * 2 + 1;
      await sessionManager.appendMessageAsync({
        role: "user",
        content: `${turn} prompt`,
        timestamp,
      });
      await sessionManager.appendMessageAsync({
        ...createAssistant(model, `${turn} answer`),
        timestamp: timestamp + 1,
      });
    }
    const reasoning: Array<string | undefined> = [];
    streamMocks.streamSimple.mockImplementation((activeModel, _context, options) => {
      reasoning.push(options?.reasoning);
      return textStream(activeModel, checkpointText(), "stop", 30);
    });
    const { session } = await createTestSession({
      model,
      sessionManager,
      settingsManager: SettingsManager.inMemory({
        defaultThinkingLevel: "high",
        compaction: { enabled: true, reserveTokens: 1_024, keepRecentTokens: 1 },
        retry: { enabled: false },
      }),
      resolveCompactionThinkingLevel: createAttemptCompactionThinkingResolver({}, "main"),
    });

    const state: ProviderPromptState = { persistentReasoning: activeTurn };
    session.agent.streamFn = wrapStreamFnWithProviderPromptState({
      streamFn: session.agent.streamFn,
      state,
      persistent: true,
      effectiveContextTokenBudget: model.contextWindow,
    });
    const outcome = await session[agentSessionAutomaticCompaction]();

    expect(outcome.status).toBe("completed");
    expect(reasoning).toEqual([expected]);
    expect(streamMocks.streamSimple.mock.calls[0]?.[2]).not.toHaveProperty("persistentReasoning");
    expect(state.persistentReasoning).toBe(activeTurn);

    await session.prompt("Continue the task.");
    expect(state.persistentReasoning).toBeInstanceOf(PersistentResponsesTurn);
    expect(streamMocks.streamSimple.mock.calls[1]?.[2]).toHaveProperty(
      "persistentReasoning",
      state.persistentReasoning,
    );
  },
);

it.each([true, false, undefined])(
  "applies signed thinking retention %s on session restore and compaction",
  async (preserveSignedThinkingBeforeCompaction) => {
    const sessionManager = SessionManager.inMemory();
    await sessionManager.appendMessageAsync({
      role: "user",
      content: "Summarize this.",
      timestamp: 1,
    });
    await sessionManager.appendMessageAsync({
      ...createAssistant(testModel, "Old answer"),
      timestamp: 2,
    });
    const retained = await sessionManager.appendMessageAsync({
      role: "user",
      content: "Keep this turn.",
      timestamp: 3,
    });
    if (!retained) {
      throw new Error("Expected retained turn");
    }
    const answer = createAssistant(testModel, "Retained answer");
    const signed = { type: "thinking", thinking: "", thinkingSignature: "AQ+/Ag==" } as const;
    await sessionManager.appendMessageAsync({
      ...answer,
      content: [signed, { type: "thinking", thinking: "unsigned" }, ...answer.content],
      timestamp: 4,
    });
    streamMocks.streamSimple.mockImplementation((model) =>
      textStream(model, checkpointText(), "stop", 30),
    );
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: true, reserveTokens: 1_024, keepRecentTokens: 1 },
      retry: { enabled: false },
    });
    const { session } = await createTestSession({
      sessionManager,
      settingsManager,
      preserveSignedThinkingBeforeCompaction,
    });
    const outcome = await session[agentSessionAutomaticCompaction]();
    expect(outcome.status).toBe("completed");
    const expected = preserveSignedThinkingBeforeCompaction
      ? [signed, ...answer.content]
      : answer.content;
    expect(session.messages.at(-1)).toMatchObject({ role: "assistant", content: expected });
    const { session: restored } = await createTestSession({
      sessionManager,
      settingsManager,
      preserveSignedThinkingBeforeCompaction,
    });
    expect(restored.messages.at(-1)).toMatchObject({ role: "assistant", content: expected });
  },
);
