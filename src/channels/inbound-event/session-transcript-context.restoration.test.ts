import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { buildInboundUserContext } from "../../auto-reply/reply/inbound-meta.js";
import type { FinalizedMsgContext } from "../../auto-reply/templating.js";
import {
  persistSessionTranscriptTurn as persistTurn,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { appendAssistantMessageToSessionTranscript } from "../../config/sessions/transcript.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { mergeSessionTranscriptContext } from "./session-transcript-context.runtime.js";

const dirs = useSessionStoreTempDirs(afterAll, "restored-context-");

async function createSession(sessionId: string) {
  const scope = {
    agentId: "main",
    sessionId,
    sessionKey: "agent:main:main",
    storePath: path.join(dirs.make(), "sessions.json"),
  };
  await replaceSessionEntry(scope, { sessionId, updatedAt: 1 });
  return scope;
}

it("keeps requests pending until the assistant gives a visible final answer", async () => {
  const scope = await createSession("pending");
  const history = [];
  for (const [messageId, body, content, endTurn] of [
    ["silent", "Check my calendar.", "NO_REPLY", true],
    ["interim", "Check my mail.", "Checking.", false],
    ["answered", "Check the weather.", "Sunny.", true],
  ] as const) {
    history.push({ sender: "User", messageId, body });
    await persistTurn(scope, {
      updateMode: "none",
      runId: messageId,
      messages: [
        { role: "user", content: body, __openclaw: { transport: { messageId } } },
        { role: "assistant", stopReason: "stop", content, endTurn },
      ].map((message) => ({ message })),
    });
  }
  const ctx: FinalizedMsgContext = {
    Body: "Next request",
    SessionKey: scope.sessionKey,
    CommandAuthorized: false,
    SessionTranscriptContext: { historyLimit: 3, historyKind: "pending" },
    InboundHistory: history,
  };
  await mergeSessionTranscriptContext({ ...scope, ctx });
  const prompt = buildInboundUserContext(ctx).text;
  expect.soft(prompt).toContain("Check my calendar.");
  expect.soft(prompt).toContain("Check my mail.");
  expect(prompt).not.toContain("Check the weather.");
});

it.each(["empty", "image", "image-page", "answered"])(
  "restores the visible-text window across sessions with %s user turns",
  async (kind) => {
    const scope = await createSession(`cross-session-${kind}`);
    await persistTurn(scope, {
      updateMode: "none",
      messages: [
        { role: "user", content: "Outside the visible window.", timestamp: 500 },
        {
          role: "user",
          content: "An unresolved text request.",
          timestamp: 1000,
          __openclaw: { transport: { messageId: "unresolved" } },
        },
        ...(kind === "answered"
          ? [
              {
                role: "user",
                content: "Please confirm.",
                timestamp: 2000,
                __openclaw: { transport: { messageId: "confirmed" } },
              },
            ]
          : Array.from({ length: kind === "image-page" ? 250 : 1 }, () => ({
              role: "user",
              content:
                kind === "empty" ? "" : [{ type: "image", data: "AA==", mimeType: "image/png" }],
              timestamp: 2000,
            }))),
      ].map((message) => ({ message })),
    });
    const reply = kind === "answered" ? "Confirmed." : "Image received.";
    if (kind === "answered") {
      const result = await appendAssistantMessageToSessionTranscript({
        ...scope,
        text: reply,
        deliveryMirror: {
          kind: "message-tool-source-reply",
          final: true,
          sourceTurnId: "confirmation",
        },
      });
      expect(result.ok).toBe(true);
    } else {
      await persistTurn(scope, {
        updateMode: "none",
        messages: [
          { message: { role: "assistant", content: reply, stopReason: "stop", timestamp: 3000 } },
        ],
      });
    }
    const ctx: FinalizedMsgContext = {
      Body: "Next request",
      SessionKey: "agent:main:running",
      CommandAuthorized: false,
      SessionTranscriptContext: { historyLimit: 2 },
    };
    await mergeSessionTranscriptContext({ ...scope, ctx });
    expect(ctx.InboundHistory?.map((entry) => entry.body)).toEqual([
      "An unresolved text request.",
      reply,
    ]);
    const prompt = buildInboundUserContext(ctx).text;
    expect(prompt).toContain("An unresolved text request.");
    expect(prompt).toContain(reply);
    expect(prompt).not.toContain("Outside the visible window.");
  },
);
