import path from "node:path";
import { afterAll, expect, it } from "vitest";
import type { HistoryEntry } from "../../auto-reply/reply/history.types.js";
import { buildInboundUserContext } from "../../auto-reply/reply/inbound-meta.js";
import type { FinalizedMsgContext } from "../../auto-reply/templating.js";
import {
  persistSessionTranscriptTurn as persistTurn,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import {
  appendAssistantMessageToSessionTranscript,
  readRecentUserAssistantTextForSession as readText,
} from "../../config/sessions/transcript.js";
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

const deliveredMessage = {
  role: "toolResult",
  toolName: "message",
  toolCallId: "acknowledge",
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

const original = { messageId: "original", sender: "User", body: "Acknowledge my message." };
const steer = { messageId: "steer", sender: "User", body: "Use a thumbs up." };
const other = { messageId: "other", sender: "User", body: "What time is it?" };

it.each([
  { identity: "source", mirror: false },
  { identity: "run", mirror: false },
  { identity: "both", mirror: true },
  { identity: "mirror", mirror: true },
  { identity: "unknown", mirror: false },
])(
  "attributes a delivered reply to its admitted input ($identity)",
  async ({ identity, mirror }) => {
    const { scope } = await createSession("interleaved");
    const history = [original, steer, other];
    const hasSource = identity === "source" || identity === "both";
    const hasRun = identity === "run" || identity === "both";
    await persistTurn(scope, {
      updateMode: "none",
      messages: history.map(({ messageId, body }) => ({
        message: {
          role: "user",
          content: body,
          idempotencyKey: `${messageId}-turn`,
          __openclaw: {
            transport: { messageId },
            runId: messageId === "original" ? "admission" : undefined,
            steerTargetRunId: messageId === "steer" ? "admission" : undefined,
          },
        },
      })),
    });
    if (mirror) {
      const result = await appendAssistantMessageToSessionTranscript({
        ...scope,
        text: "Confirmed.",
        deliveryMirror: {
          kind: "message-tool-source-reply",
          final: true,
          sourceTurnId: "original-turn",
          toolCallId: deliveredMessage.toolCallId,
        },
      });
      expect(result.ok).toBe(true);
    }
    if (identity !== "mirror") {
      const messageDelivery = {
        ...deliveredMessage.details.messageDelivery,
        ...(hasSource ? { sourceTurnId: "original-turn" } : {}),
      };
      await persistTurn(scope, {
        updateMode: "none",
        runId: hasRun ? "admission" : "execution",
        messages: [{ message: { ...deliveredMessage, details: { messageDelivery } } }],
      });
    }
    const unanswered = identity === "unknown" ? history : hasRun ? [other] : [steer, other];
    for (const historyKind of ["pending", "recent"] as const) {
      const ctx: FinalizedMsgContext = {
        Body: "Next request",
        SessionKey: scope.sessionKey,
        CommandAuthorized: false,
        SessionTranscriptContext: { historyLimit: 3, historyKind },
        InboundHistory: history.slice(),
      };
      await mergeSessionTranscriptContext({ ...scope, ctx });
      expect(ctx.InboundHistory).toEqual(unanswered);
      const prompt = buildInboundUserContext(ctx).text;
      for (const request of history) {
        expect(prompt.includes(request.body)).toBe(unanswered.includes(request));
      }
    }
  },
);

it.each([
  ["confirmed", "settled", true, false, false],
  ["unidentified", "settled", true, false, true],
  ["media-edited", "settled", true, false, true],
  ["off-source", "settled", false, false, true],
  ["partial", "settled", true, true, true],
  ["failed", "failed", true, false, true],
  ["presentation-error", "settled", true, false, false],
  ["non-messaging", "settled", true, false, true],
] as const)(
  "retains only pending requests after a %s reaction",
  async (label, status, sourceReplyDelivered, partialDelivery, pending) => {
    const { scope, sessionEntry } = await createSession(label);
    const history = [
      {
        sender: "User",
        messageId: "prior",
        body: "An earlier unresolved request.",
        timestamp: 500,
      },
      {
        sender: "User",
        messageId: "request",
        body: "Please react to this message.",
        timestamp: 1000,
        media:
          label === "media-edited"
            ? [{ url: "media://changed.png", contentType: "image/png" }]
            : undefined,
      },
      { sender: "User", messageId: "later", body: "An unanswered follow-up.", timestamp: 3500 },
    ] satisfies [HistoryEntry, HistoryEntry, HistoryEntry];
    const user = ({ body, timestamp, messageId }: (typeof history)[number]) =>
      persistUserTurnTranscript({
        ...scope,
        sessionEntry,
        input: {
          text: body,
          timestamp,
          idempotencyKey: `${messageId}-turn`,
          transport: { channel: "discord", messageId },
        },
      });
    await user(history[0]);
    await user(history[1]);
    const messageDelivery = {
      ...deliveredMessage.details.messageDelivery,
      status,
      partialDelivery,
      sourceReplyDelivered,
      sourceTurnId: label === "unidentified" ? undefined : "request-turn",
    };
    await persistTurn(scope, {
      updateMode: "none",
      runId: "reaction-run",
      messages: [
        {
          message: {
            role: "assistant",
            stopReason: "toolUse",
            timestamp: 2000,
            content: [
              {
                type: "toolCall",
                id: deliveredMessage.toolCallId,
                name: "message",
                arguments: { action: "react", emoji: "👍", final: true, messageId: "request" },
              },
            ],
          },
        },
        {
          message: {
            ...deliveredMessage,
            toolName: label === "non-messaging" ? "exec" : "message",
            isError: label === "presentation-error",
            details: { messageDelivery },
          },
        },
      ],
    });
    await user(history[2]);
    const ctx: FinalizedMsgContext = {
      Body: "Thanks",
      SessionKey: scope.sessionKey,
      Provider: "discord",
      CommandAuthorized: false,
      SessionTranscriptContext: { historyLimit: 3 },
      InboundHistory: [...history],
    };
    await mergeSessionTranscriptContext({ ...scope, ctx });
    const prompt = buildInboundUserContext(ctx).text;
    expect(prompt.includes("Please react to this message.")).toBe(pending);
    expect(prompt).toContain("An earlier unresolved request.");
    expect(prompt).toContain("An unanswered follow-up.");
    const visible = await readText({ ...scope, includeMessageToolSourceReplies: true });
    expect(visible).toHaveLength(3);
    expect(visible.some((entry) => "isAnswered" in entry)).toBe(false);
  },
);
