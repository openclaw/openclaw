import { PersistentResponsesTurn } from "@openclaw/ai/internal/openai";
import { expect, it } from "vitest";
import type { Model } from "../../llm/types.js";
import { wrapStreamFnWithProviderPromptState } from "../embedded-agent-runner/provider-prompt-state.js";
import { createAttemptCompactionThinkingResolver } from "../embedded-agent-runner/run/attempt-compaction-thinking.js";
import { persistCompactedCurrentUserTurnReplay } from "../embedded-agent-runner/run/pre-persisted-user-turn.js";
import { textStream } from "./agent-session-boundary.test-support.js";
import { agentSessionAutomaticCompaction } from "./agent-session-compaction.js";
import {
  createAssistant,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "./agent-session-loop-correctness.test-support.js";
import type { AgentSessionEvent } from "./agent-session-types.js";
import { SessionManager } from "./session-manager.js";
import { SettingsManager } from "./settings-manager.js";

registerAgentSessionLoopTestLifecycle();

function resolver(thinkingLevel?: "low" | "inherit" | "adaptive" | "ultra") {
  const compaction = { thinkingLevel };
  const config = thinkingLevel ? { agents: { defaults: { compaction } } } : undefined;
  return createAttemptCompactionThinkingResolver({ config }, "main");
}

it.each([
  [undefined, undefined, "low", undefined],
  [undefined, undefined, "high", { thinkingLevels: ["high"] }],
  [undefined, "off", "off", undefined],
  ["low", "off", "low", undefined],
  ["inherit", undefined, "high", undefined],
  ["adaptive", undefined, "medium", undefined],
  ["ultra", undefined, "high", undefined],
] as const)(
  "applies compaction thinking %s with provider default %s as %s",
  async (configured, providerDefault, expected, compat) => {
    const model = {
      ...testModel,
      ...(compat
        ? { compat: { ...testModel.compat, thinkingLevels: [...compat.thinkingLevels] } }
        : {}),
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
    const persistentOptions: unknown[] = [];
    streamMocks.streamSimple.mockImplementation((activeModel, _context, options) => {
      reasoning.push(options?.reasoning);
      persistentOptions.push(
        (options as { persistentReasoning?: unknown } | undefined)?.persistentReasoning,
      );
      const first = reasoning.length === 1;
      return textStream(activeModel, first ? "reply" : "summary", "stop", first ? 3_900 : 30);
    });
    const { session } = await createTestSession({
      model,
      sessionManager,
      settingsManager: SettingsManager.inMemory({
        defaultThinkingLevel: "high",
        compaction: { enabled: true, reserveTokens: 1_024, keepRecentTokens: 1 },
        retry: { enabled: false },
      }),
      resolveCompactionThinkingLevel: resolver(configured),
    });
    const persistentReasoning = new PersistentResponsesTurn();
    const state = { persistentReasoning };
    session.agent.streamFn = wrapStreamFnWithProviderPromptState({
      streamFn: session.agent.streamFn,
      state,
      persistent: true,
      effectiveContextTokenBudget: model.contextWindow,
    });
    const ends: Array<Extract<AgentSessionEvent, { type: "compaction_end" }>> = [];
    session.subscribe((event) => {
      if (event.type === "compaction_end") {
        ends.push(event);
      }
    });

    await session.prompt("trigger threshold");

    expect(ends).toMatchObject([{ reason: "threshold", outcome: { status: "completed" } }]);
    expect(reasoning).toEqual(["high", expected, expected]);
    expect(persistentOptions).toEqual([persistentReasoning, undefined, undefined]);
    expect(state.persistentReasoning).toBe(persistentReasoning);
  },
);

it.each([
  { provider: "anthropic", id: "claude-sonnet-4-6" },
  {
    provider: "claude-gateway",
    id: "team-sonnet",
    params: { canonicalModelId: "claude-sonnet-4-6" },
  },
])("runs adaptive summaries at high effort for $provider/$id", (model) => {
  const candidate: Model = { ...testModel, ...model, api: "anthropic-messages", reasoning: true };
  expect(resolver("adaptive")(candidate, "low")).toBe("high");
});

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
      api: "google-interactions",
      provider: "google",
      content: [signed, { type: "thinking", thinking: "unsigned" }, ...answer.content],
      timestamp: 4,
    });
    streamMocks.streamSimple.mockImplementation((model) =>
      textStream(model, "Summary", "stop", 30),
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
      : [
          { type: "thinking", thinking: "" },
          { type: "thinking", thinking: "unsigned" },
          ...answer.content,
        ];
    expect(session.messages.at(-1)).toMatchObject({ role: "assistant", content: expected });
    const { session: restored } = await createTestSession({
      sessionManager,
      settingsManager,
      preserveSignedThinkingBeforeCompaction,
    });
    expect(restored.messages.at(-1)).toMatchObject({ role: "assistant", content: expected });
    await persistCompactedCurrentUserTurnReplay({
      activeSession: restored,
      sessionManager,
      currentUserTurnMessage: {
        role: "user",
        content: "Retry",
        timestamp: 5,
        idempotencyKey: "retry:user",
      },
    });
    expect(restored.messages.at(-1)).toMatchObject({ role: "user", content: "Retry" });
    expect(restored.messages.at(-2)).toMatchObject({ role: "assistant", content: expected });
  },
);
