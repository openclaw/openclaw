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

const delivery = {
  role: "toolResult",
  toolName: "message",
  toolCallId: "reply",
  content: [{ type: "text", text: "ok" }],
  details: {
    messageDelivery: { status: "settled", partialDelivery: false, sourceReplyDelivered: true },
  },
};

function request(messageId: string, runId?: string) {
  return { role: "user", content: messageId, __openclaw: { transport: { messageId }, runId } };
}

async function appendReplyMirror(scope: Awaited<ReturnType<typeof createSession>>) {
  const mirror = await appendAssistantMessageToSessionTranscript({
    ...scope,
    text: "Answer to original",
    deliveryMirror: {
      kind: "message-tool-source-reply",
      final: true,
      sourceTurnId: "original-turn",
      toolCallId: delivery.toolCallId,
    },
  });
  expect(mirror.ok).toBe(true);
}

it.each([
  { mirrored: false, beforeCall: false },
  { mirrored: true, beforeCall: false },
  { mirrored: true, beforeCall: true },
])(
  "keeps an intervening request pending without a result run ID (mirrored=$mirrored, beforeCall=$beforeCall)",
  async ({ mirrored, beforeCall }) => {
    const scope = await createSession("reaction");
    const original = {
      ...request("React here", "original"),
      idempotencyKey: beforeCall ? "original-turn" : undefined,
    };
    const pending = request("Still pending", "other");
    const call = {
      role: "assistant",
      stopReason: "toolUse",
      content: [
        {
          type: "toolCall",
          name: "message",
          id: delivery.toolCallId,
          arguments: mirrored
            ? { action: "send", message: "Answer to original", final: true }
            : { action: "react", messageId: "React here", emoji: "👍", final: true },
        },
      ],
    };
    const messages = beforeCall ? [original, pending, call] : [original, call, pending];
    await persistTurn(scope, {
      updateMode: "none",
      messages: messages.map((message) => ({ message })),
    });
    if (mirrored) {
      await appendReplyMirror(scope);
    }
    await persistTurn(scope, { updateMode: "none", messages: [{ message: delivery }] });
    const ctx: FinalizedMsgContext = {
      Body: "Next request",
      CommandAuthorized: false,
      SessionKey: scope.sessionKey,
      SessionTranscriptContext: { historyLimit: 2 },
      InboundHistory: ["React here", "Still pending"].map((body) => ({
        body,
        sender: "User",
        messageId: body,
      })),
    };
    await mergeSessionTranscriptContext({ ...scope, ctx });
    expect(ctx.InboundHistory?.map((entry) => entry.body)).toEqual(["Still pending"]);
  },
);

it("keeps the newest unanswered request when the reply owner falls outside the visible window", async () => {
  const scope = await createSession("owner");
  await persistTurn(scope, {
    updateMode: "none",
    messages: [
      { ...request("Original", "original"), timestamp: 1000 },
      { ...request("Older", "other"), timestamp: 2000 },
      { ...request("Newest"), timestamp: 3000 },
    ].map((message) => ({ message })),
  });
  await appendReplyMirror(scope);
  await persistTurn(scope, {
    updateMode: "none",
    runId: "original",
    messages: [{ message: delivery }],
  });
  for (const [historyLimit, minTimestampMs] of [
    [2, 0],
    [3, 0],
    [3, 1500],
  ] as const) {
    const ctx: FinalizedMsgContext = {
      Body: "Next request",
      CommandAuthorized: false,
      SessionKey: "agent:main:other",
      SessionTranscriptContext: { historyLimit, minTimestampMs },
    };
    await mergeSessionTranscriptContext({ ...scope, ctx });
    expect(ctx.InboundHistory?.map((entry) => entry.body)).toEqual(
      ["Older", "Newest", "Answer to original"].slice(-historyLimit),
    );
  }
});
