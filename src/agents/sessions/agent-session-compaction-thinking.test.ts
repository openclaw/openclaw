import { expect, it } from "vitest";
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
  [undefined, "low"],
  ["off", "off"],
] as const)(
  "applies the provider compaction thinking default %s as %s",
  async (providerDefault, expected) => {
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
      sessionManager.appendMessage({ role: "user", content: `${turn} prompt`, timestamp });
      sessionManager.appendMessage({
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

    const outcome = await session[agentSessionAutomaticCompaction]();

    expect(outcome.status).toBe("completed");
    expect(reasoning).toEqual([expected]);
  },
);
