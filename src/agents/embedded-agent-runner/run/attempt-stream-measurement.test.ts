import { realpathSync } from "node:fs";
import { createAssistantMessageEventStream } from "openclaw/plugin-sdk/llm";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../../state/openclaw-agent-db.js";
import {
  createAssistant,
  registerAgentSessionLoopTestLifecycle,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import {
  clearPromptCacheObservations,
  declarePromptHistoryRewrite,
} from "../prompt-cache-observability.js";
import { createStreamCustodyFixture } from "./attempt-stream-custody.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
registerAgentSessionLoopTestLifecycle();
afterEach(async () => {
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
});
it("reuses the fresh post-compaction measurement without forgetting missing cache telemetry", async () => {
  const model = { ...testModel, api: "openai-completions" as const };
  const fixture = await createStreamCustodyFixture(
    () => realpathSync(tempDirs.make("openclaw-measurement-")),
    () => {
      const stream = createAssistantMessageEventStream();
      stream.end(createAssistant(model, "ok"));
      return stream;
    },
  );
  const guards = fixture.streamGuards;
  const { agent } = fixture.input.prepared.sessionRuntime.agentSession.activeSession;
  const request = async (content: string, promptTokens: number) => {
    const context = { messages: [{ role: "user" as const, content, timestamp: 1 }] };
    const previousRequest = await guards.onModelRequest(model, context);
    const stream = await agent.streamFn(model, context, { signal: fixture.controller.signal });
    await stream.result();
    guards.onModelUsage({
      input: promptTokens,
      output: 5,
      cacheTelemetry: { state: "unavailable" },
      contextUsage: { state: "available", promptTokens, totalTokens: promptTokens + 5 },
    });
    return previousRequest?.contextTokens;
  };
  const { sessionId, sessionKey } = fixture.attempt;
  clearPromptCacheObservations(sessionId);
  try {
    await request("original", 8000);
    declarePromptHistoryRewrite({ sessionId, sessionKey, reason: "compaction" });
    expect(await request("summary", 1000)).toBeUndefined();
    expect(await request("summary", 1200)).toBe(1005);
    expect(guards.getPromptCacheObservation()).toMatchObject({
      cacheRead: undefined,
      changes: [{ code: "compaction" }],
    });
    declarePromptHistoryRewrite({ sessionId, sessionKey, reason: "compaction" });
    expect(await request("summary", 900)).toBeUndefined();
  } finally {
    clearPromptCacheObservations(sessionId);
  }
});
