import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { buildInboundUserContext } from "../../auto-reply/reply/inbound-meta.js";
import type { FinalizedMsgContext } from "../../auto-reply/templating.js";
import {
  persistSessionTranscriptTurn as persistTurn,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { readRecentUserAssistantTextForSession as readText } from "../../config/sessions/transcript.js";
import { persistUserTurnTranscript } from "../../sessions/user-turn-transcript.persistence.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { mergeSessionTranscriptContext } from "./session-transcript-context.runtime.js";

const dirs = useSessionStoreTempDirs(afterAll, "reaction-pending-context-");

async function createSession(sessionId: string) {
  const scope = {
    agentId: "main",
    sessionId,
    sessionKey: "agent:main:main",
    storePath: path.join(dirs.make(), "sessions.json"),
  };
  const sessionEntry = { sessionId, chatType: "group" as const, updatedAt: 1 };
  await replaceSessionEntry(scope, sessionEntry);
  return { scope, sessionEntry };
}

const deliveredReaction = {
  role: "toolResult",
  toolName: "message",
  toolCallId: "reaction",
  timestamp: 3000,
  content: [{ type: "text", text: '{"ok":true}' }],
  details: {
    messageDelivery: {
      status: "settled",
      partialDelivery: false,
      createdThreadIds: [],
      sourceReplyDelivered: true,
    },
  },
};

it("matches a delivered reaction to its run across an intervening request", async () => {
  const { scope } = await createSession("interleaved");
  const history = [
    { messageId: "original", sender: "User", body: "React to my message." },
    { messageId: "steer", sender: "User", body: "Use a thumbs up." },
    { messageId: "other", sender: "User", body: "What time is it?" },
  ];
  await persistTurn(scope, {
    updateMode: "none",
    messages: history.map(({ messageId, body }) => ({
      message: {
        role: "user",
        content: body,
        __openclaw: {
          transport: { messageId },
          runId: `run-${messageId}`,
          ...(messageId === "steer" ? { steerTargetRunId: "run-original" } : {}),
        },
      },
    })),
  });
  await persistTurn(scope, {
    updateMode: "none",
    runId: "run-original",
    messages: [{ message: deliveredReaction }],
  });
  for (const historyKind of ["pending", "recent"] as const) {
    const ctx: FinalizedMsgContext = {
      Body: "Next request",
      SessionKey: scope.sessionKey,
      CommandAuthorized: false,
      SessionTranscriptContext: { historyLimit: 3, historyKind },
      InboundHistory: history.slice(),
    };
    await mergeSessionTranscriptContext({ ...scope, ctx });
    const prompt = buildInboundUserContext(ctx).text;
    expect(prompt).toContain("What time is it?");
    expect(prompt).not.toContain("React to my message.");
    expect(prompt).not.toContain("Use a thumbs up.");
  }
});

it("does not attribute a reaction across a user outside the timestamp window", async () => {
  const { scope } = await createSession("clock-skew");
  await persistTurn(scope, {
    updateMode: "none",
    messages: [
      {
        role: "user",
        content: "Still pending.",
        timestamp: 1000,
        __openclaw: { transport: { messageId: "pending" } },
      },
      { role: "user", content: "React to this.", timestamp: 4100 },
      deliveredReaction,
    ].map((message) => ({ message })),
  });
  const ctx: FinalizedMsgContext = {
    Body: "Next request",
    SessionKey: "agent:main:running",
    CommandAuthorized: false,
    SessionTranscriptContext: { historyLimit: 1, beforeTimestampMs: 4000 },
  };
  await mergeSessionTranscriptContext({ ...scope, ctx });
  expect(ctx.InboundHistory?.map((entry) => entry.body)).toEqual(["Still pending."]);
});

it.each(["empty", "image", "image-page"])(
  "restores the visible-text window across sessions with %s user turns",
  async (kind) => {
    const { scope } = await createSession(`cross-session-${kind}`);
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
        ...Array.from({ length: kind === "image-page" ? 250 : 1 }, () => ({
          role: "user",
          content: kind === "empty" ? "" : [{ type: "image", data: "AA==", mimeType: "image/png" }],
          timestamp: 2000,
        })),
        { role: "assistant", content: "Image received.", stopReason: "stop", timestamp: 3000 },
      ].map((message) => ({ message })),
    });
    const ctx: FinalizedMsgContext = {
      Body: "Next request",
      SessionKey: "agent:main:running",
      CommandAuthorized: false,
      SessionTranscriptContext: { historyLimit: 2 },
    };
    await mergeSessionTranscriptContext({ ...scope, ctx });
    expect(ctx.InboundHistory?.map((entry) => entry.body)).toEqual([
      "An unresolved text request.",
      "Image received.",
    ]);
    const prompt = buildInboundUserContext(ctx).text;
    expect(prompt).toContain("An unresolved text request.");
    expect(prompt).toContain("Image received.");
    expect(prompt).not.toContain("Outside the visible window.");
  },
);

it.each([
  ["confirmed", "settled", true, false, false],
  ["media-only-followup", "settled", true, false, false],
  ["media-edited", "settled", true, false, true],
  ["recent-window", "settled", true, false, false],
  ["off-source", "settled", false, false, true],
  ["partial", "settled", true, true, true],
  ["failed", "failed", true, false, true],
  ["presentation-error", "settled", true, false, false],
  ["non-messaging", "settled", true, false, true],
] as const)(
  "retains only pending requests after a %s reaction",
  async (label, status, sourceReplyDelivered, partialDelivery, pending) => {
    const { scope, sessionEntry } = await createSession(label);
    const user = (text: string, messageId: string, timestamp: number) =>
      persistUserTurnTranscript({
        ...scope,
        sessionEntry,
        input: { text, timestamp, transport: { channel: "whatsapp", messageId } },
      });
    await user("An earlier unresolved request.", "unresolved", 500);
    await user("Please react to this message.", "old-request", 1000);
    await persistTurn(scope, {
      updateMode: "none",
      messages: [
        {
          message: {
            role: "assistant",
            stopReason: "toolUse",
            timestamp: 2000,
            content: [
              {
                type: "toolCall",
                id: "reaction",
                name: "message",
                arguments: { action: "react", emoji: "👍", final: true, messageId: "old-request" },
              },
            ],
          },
        },
        {
          message: {
            ...deliveredReaction,
            toolName: label === "non-messaging" ? "exec" : "message",
            isError: label === "presentation-error",
            content:
              label === "presentation-error"
                ? [{ type: "text", text: "Presentation failed after delivery" }]
                : deliveredReaction.content,
            details: {
              messageDelivery: {
                status,
                partialDelivery,
                createdThreadIds: [],
                sourceReplyDelivered,
              },
            },
          },
        },
      ],
    });
    await user("An unanswered follow-up.", "followup", 3500);
    if (label === "media-only-followup") {
      await persistTurn(scope, {
        updateMode: "none",
        messages: [
          {
            message: {
              role: "user",
              timestamp: 3600,
              content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
              __openclaw: { transport: { channel: "whatsapp", messageId: "image" } },
            },
          },
          {
            message: {
              role: "assistant",
              timestamp: 3700,
              content: "Image received.",
              stopReason: "stop",
            },
          },
        ],
      });
    }
    const ctx: FinalizedMsgContext = {
      Body: "Thanks",
      RawBody: "Thanks",
      CommandBody: "Thanks",
      AgentId: scope.agentId,
      SessionKey: scope.sessionKey,
      Provider: "whatsapp",
      ChatType: "group",
      Timestamp: 4000,
      CommandAuthorized: false,
      SessionTranscriptContext: {
        historyLimit: 20,
        ...(label === "recent-window" ? { historyKind: "recent" as const } : {}),
      },
      InboundHistory: [
        {
          sender: "User",
          body: "An earlier unresolved request.",
          messageId: "unresolved",
          timestamp: 500,
        },
        {
          sender: "User",
          body: "An unanswered follow-up.",
          messageId: "followup",
          timestamp: 3500,
        },
        {
          sender: "User",
          body: "Please react to this message.",
          messageId: "old-request",
          timestamp: 1000,
          ...(label === "media-edited"
            ? { media: [{ url: "media://changed.png", contentType: "image/png" }] }
            : {}),
        },
      ],
    };
    await mergeSessionTranscriptContext({ ...scope, ctx });
    const prompt = buildInboundUserContext(ctx).text;
    expect(prompt.includes("Please react to this message.")).toBe(pending);
    expect(prompt).toContain("An earlier unresolved request.");
    expect(prompt).toContain("An unanswered follow-up.");
    const visible = await readText({ ...scope, includeMessageToolSourceReplies: true });
    expect(visible).toHaveLength(label === "media-only-followup" ? 4 : 3);
    expect(visible.every((entry) => entry.text.length > 0)).toBe(true);
    expect(visible.some((entry) => "isCompletedAnswer" in entry)).toBe(false);
  },
);
