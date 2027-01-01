import { PersistentResponsesTurn } from "@openclaw/ai/internal/openai";
import { expect, it } from "vitest";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { normalizeResolvedModel } from "../embedded-agent-runner/model.provider-hooks.js";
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
  ["normal", undefined, "low", undefined],
  ["disabled", "off", "off", new PersistentResponsesTurn()],
  ["high-only", undefined, "high", undefined],
  ["required", undefined, "low", undefined],
  ["optional", undefined, undefined, undefined],
] as const)(
  "keeps %s compaction independent of Persistent and honors the final model",
  async (profile, providerDefault, expected, activeTurn) => {
    const contextWindow = 4_096;
    const candidate: ProviderRuntimeModel = {
      ...testModel,
      reasoning: profile !== "required" && profile !== "optional",
      compat: {
        ...(profile === "high-only" ? { thinkingLevels: ["high"] } : {}),
        ...(profile === "required" || profile === "optional"
          ? { thinkingRequired: profile === "required" }
          : {}),
      },
      contextWindow,
      maxTokens: 512,
      ...(providerDefault ? { compactionThinkingDefault: providerDefault } : {}),
    };
    const model = normalizeResolvedModel({ provider: candidate.provider, model: candidate });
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
      effectiveContextTokenBudget: contextWindow,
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

it.each([
  { reasoning: true, contextWindow: 199_999, expected: 16_000 },
  { reasoning: true, contextWindow: 200_000, expected: 24_000 },
  { reasoning: false, contextWindow: 200_000, expected: 16_000 },
  { reasoning: true, contextWindow: 200_000, historyTokens: 146_700, expected: 16_000 },
])(
  "allows $expected summary tokens (thinking: $reasoning, window: $contextWindow, history: $historyTokens)",
  async ({ reasoning, contextWindow, historyTokens = 0, expected }) => {
    const model = { ...testModel, reasoning, contextWindow, maxTokens: 64_000 };
    const sessionManager = SessionManager.inMemory();
    const oldPrompt = `old prompt ${"x".repeat(historyTokens * 4)}`;
    for (const [index, prompt] of [oldPrompt, "latest prompt"].entries()) {
      await sessionManager.appendMessageAsync({
        role: "user",
        content: prompt,
        timestamp: index * 2 + 1,
      });
      await sessionManager.appendMessageAsync(createAssistant(model, "answer"));
    }
    streamMocks.streamSimple.mockImplementation((activeModel) =>
      textStream(activeModel, checkpointText(), "stop", 30),
    );
    const { session } = await createTestSession({
      model,
      sessionManager,
      settingsManager: SettingsManager.inMemory({
        compaction: { enabled: true, reserveTokens: 20_000, keepRecentTokens: 1 },
        retry: { enabled: false },
      }),
    });

    expect((await session[agentSessionAutomaticCompaction]()).status).toBe("completed");
    const [, context, options] = streamMocks.streamSimple.mock.calls[0]!;
    expect(options?.maxTokens).toBe(expected);
    expect(JSON.stringify(context.messages[0])).toContain(oldPrompt);
  },
);
