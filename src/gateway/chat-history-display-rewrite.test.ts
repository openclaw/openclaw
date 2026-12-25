import { expect, it, vi } from "vitest";
import { captureRuntimeConfigAsyncReader } from "../config/io.runtime.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { appendTranscriptMessageSync } from "../config/sessions/session-accessor.sqlite-transcript-write.kernel.js";
import { SYNC_REBUILD_MAX_BYTES } from "../config/sessions/session-transcript-index.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { chatHistoryHandlers } from "./server-methods/chat-history-handler.js";
import { createHistoryReadContext } from "./server-methods/chat-history.test-helpers.js";
import { enrichAssistantTranscriptMediaForRun } from "./server-methods/chat-transcript-persistence.js";
import { identifiedClient } from "./server-methods/sessions-read-cache.test-support.js";
import type { RespondFn } from "./server-methods/types.js";

it("keeps chat.history ready after a large transcript display rewrite", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    await captureRuntimeConfigAsyncReader()();
    const { db, path } = openOpenClawAgentDatabase({ agentId: "main" });
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:picture",
      sessionId: "picture",
      storePath: path,
    };
    await replaceSessionEntry(scope, {
      sessionId: scope.sessionId,
      updatedAt: 1,
      visibility: "shared",
    });
    expect(
      appendTranscriptMessageSync(scope, {
        eventId: "prompt",
        message: {
          role: "user",
          content: "draw",
          padding: "x".repeat(SYNC_REBUILD_MAX_BYTES),
        },
      }),
    ).toMatchObject({ ok: true });
    expect(
      appendTranscriptMessageSync(scope, {
        eventId: "answer",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "original" }],
          stopReason: "stop",
          __openclaw: { runId: "draw" },
        },
      }),
    ).toMatchObject({ ok: true });
    const dirty = () =>
      db
        .prepare("SELECT needs_rebuild FROM session_transcript_index_state WHERE session_id = ?")
        .get(scope.sessionId)?.needs_rebuild;
    const context = await createHistoryReadContext();
    const history = async () => {
      const respond = vi.fn<RespondFn>();
      await chatHistoryHandlers["chat.history"]!({
        params: { sessionKey: scope.sessionKey, limit: 1 },
        context,
        client: identifiedClient("reader"),
        req: { type: "req", id: "display", method: "chat.history" },
        isWebchatConnect: () => false,
        respond,
      });
      return respond.mock.calls[0];
    };
    const before = await history();
    expect(before?.[0], before?.[2]?.message).toBe(true);
    expect(JSON.stringify(before?.[1])).toContain("original");
    expect(dirty()).toBe(0);
    await expect(
      enrichAssistantTranscriptMediaForRun({
        scope,
        runId: "draw",
        expectedLifecycleRevision: null,
        content: [{ type: "text", text: "updated caption" }],
        mediaUrls: [],
      }),
    ).resolves.toMatchObject({ messageId: "answer" });
    expect.soft(dirty()).toBe(0);
    const response = await history();
    expect(response?.[0], response?.[2]?.message).toBe(true);
    expect(JSON.stringify(response?.[1])).toContain("updated caption");
  });
});
