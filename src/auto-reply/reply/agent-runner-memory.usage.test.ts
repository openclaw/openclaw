import { expect, it } from "vitest";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { useTranscriptFixture } from "../../gateway/session-transcript-fixtures.test-support.js";
import { estimateContextTokensFromSessionTranscript } from "./agent-runner-memory-transcript-context.js";
import { resolveProjectedPromptTokens } from "./memory-flush.js";

const fixture = useTranscriptFixture("multi-call-context-usage-");

it("sizes preflight from the context marker when CLI counters cover the whole turn", async () => {
  const target = fixture.scopeFor("session");
  await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 10 });
  await fixture.writeTranscript(target.sessionId, [
    {
      type: "message",
      id: "assistant-turn",
      parentId: null,
      message: {
        role: "assistant",
        api: "cli",
        content: "multi-call turn",
        usage: {
          input: 135_864,
          output: 30_000,
          cacheRead: 37_888,
          totalTokens: 203_752,
          contextUsage: {
            state: "available",
            promptTokens: 86_876,
            totalTokens: 88_876,
          },
        },
      },
    },
  ]);

  const transcriptEstimate = await estimateContextTokensFromSessionTranscript({
    ...target,
    contextWindowTokens: 100_000,
  });

  expect(transcriptEstimate?.contextTokens).toBe(88_876);
  expect(resolveProjectedPromptTokens(undefined, undefined, transcriptEstimate)).toBe(88_876);
});
