import { beforeEach, describe, expect, it, vi } from "vitest";
import { installMatrixMonitorTestRuntime } from "../../test-runtime.js";
import type { MatrixClient } from "../sdk.js";
import {
  createMatrixHandlerTestHarness as createHarness,
  createMatrixTextMessageEvent as textMessage,
} from "./handler.test-helpers.js";
import type { MatrixRawEvent } from "./types.js";

describe("createMatrixRoomMessageHandler inbound body formatting", () => {
  const roomId = "!room:example.org";
  const names: Record<string, string> = {
    "@bot:example.org": "Bot",
    "@alice:example.org": "Alice",
    "@bob:example.org": "Bob",
    "@mallory:example.org": "Mallory",
  };
  async function receive(event: MatrixRawEvent, options: Parameters<typeof createHarness>[0] = {}) {
    const harness = createHarness({
      getMemberDisplayName: async (_room, user) => names[user] ?? "sender",
      ...options,
    });
    await harness.handler(roomId, event);
    return {
      ctx: harness.runPrepared.mock.calls.at(-1)![0].ctxPayload,
      record: harness.recordInboundSession,
    };
  }
  const root = (sender: string, body: string) =>
    textMessage({ eventId: "$thread-root", sender, body });
  const threadReply = (quote: string, sender = "@user:example.org") =>
    textMessage({
      eventId: "$reply1",
      sender,
      body: "@room follow up",
      relatesTo: {
        rel_type: "m.thread",
        event_id: "$thread-root",
        "m.in_reply_to": { event_id: quote },
      },
      mentions: { room: true },
    });

  const pollStart = (sender: string): MatrixRawEvent => ({
    event_id: "$poll",
    sender,
    type: "m.poll.start",
    origin_server_ts: 1,
    content: {
      "m.poll.start": {
        question: { "m.text": "Lunch?" },
        kind: "m.poll.disclosed",
        max_selections: 1,
        answers: [
          { id: "a1", "m.text": "Pizza" },
          { id: "a2", "m.text": "Sushi" },
        ],
      },
    },
  });

  beforeEach(() => {
    installMatrixMonitorTestRuntime({
      matchesMentionPatterns: () => false,
      saveMediaBuffer: vi.fn(),
    });
  });

  const fallback = "> <@alice:example.org> Bot help?\n\n";
  const htmlFallback = `<mx-reply><blockquote><a href="https://matrix.to/#/@bot:example.org">Bot</a> help?</blockquote></mx-reply>`;
  const botLink = '<a href="https://matrix.to/#/@bot:example.org">Bot</a>';
  it.each([
    { body: `${fallback}Solved.`, html: `${htmlFallback}Solved.`, turns: [] },
    {
      body: `${fallback}Bot, solved.`,
      html: `${htmlFallback}${botLink}, solved.`,
      turns: ["Bot, solved."],
    },
    {
      body: "> Alice asked\n\nBot, agreed.",
      html: `<blockquote>Alice asked</blockquote>${botLink}, agreed.`,
      turns: ["> Alice asked\n\nBot, agreed."],
    },
  ])("uses only the current text of a rich reply %#", async ({ body, html, turns }) => {
    const harness = createHarness({
      isDirectMessage: false,
      roomsConfig: { "*": { requireMention: true } },
      getMemberDisplayName: async (_room, user) => names[user] ?? user,
      client: {
        getEvent: async () =>
          textMessage({ eventId: "$alice", sender: "@alice:example.org", body: "Bot help?" }),
      },
    });
    const event = textMessage({
      eventId: "$bob",
      sender: "@bob:example.org",
      body,
      relatesTo: { "m.in_reply_to": { event_id: "$alice" } },
      mentions: { user_ids: [] },
    });
    Object.assign(event.content, { format: "org.matrix.custom.html", formatted_body: html });
    await harness.handler(roomId, event);
    expect(harness.runPrepared.mock.calls.map(([turn]) => turn.ctxPayload.BodyForAgent)).toEqual(
      turns,
    );
  });

  it("keeps inbound content in the agent context, not verbose diagnostics", async () => {
    const diagnostics: string[] = [];
    const body = "private-matrix-message-contents";
    const { ctx } = await receive(textMessage({ eventId: "$private", body }), {
      logVerboseMessage: (line) => diagnostics.push(line),
    });
    expect(ctx.BodyForAgent).toBe(body);
    expect(diagnostics.join("\n")).toContain(`matrix inbound: room=${roomId}`);
    expect(diagnostics.join("\n")).not.toContain(body);
  });

  it.each([
    { pollThread: "$thread-root", expectedThread: "$thread-root" },
    { pollThread: undefined, expectedThread: "$poll" },
  ])("routes votes to $expectedThread under always", async ({ pollThread, expectedThread }) => {
    const poll = pollStart("@bot:example.org");
    if (pollThread) {
      poll.content["m.relates_to"] = { rel_type: "m.thread", event_id: pollThread };
    }
    const vote = {
      type: "m.poll.response",
      sender: "@user:example.org",
      event_id: "$vote1",
      origin_server_ts: 2,
      content: {
        "m.poll.response": { answers: ["a1"] },
        "m.relates_to": { rel_type: "m.reference", event_id: "$poll" },
      },
    } satisfies MatrixRawEvent;
    const { ctx, record } = await receive(vote, {
      isDirectMessage: false,
      roomsConfig: { "*": { requireMention: false } },
      threadReplies: "always",
      client: {
        getEvent: async (_room, id) =>
          id === "$poll" ? poll : root("@bob:example.org", "Root topic"),
        getRelations: async () => ({ events: [vote], nextBatch: null, prevBatch: null }),
      },
    });
    expect(ctx.RawBody).toContain("1. Pizza (1 vote)");
    expect(ctx.RawBody).toContain("Total voters: 1");
    expect(ctx).toMatchObject({ MessageSid: "$vote1", MessageThreadId: expectedThread });
    expect(vi.mocked(record).mock.calls.at(-1)?.[0]).toMatchObject({
      sessionKey: `agent:ops:main:thread:${expectedThread}`,
    });
  });

  it("records reply context for quoted poll start events inside always-threaded replies", async () => {
    const { ctx } = await receive(threadReply("$poll"), {
      client: {
        getEvent: async (_roomId: string, eventId: string) =>
          eventId === "$thread-root"
            ? root("@bob:example.org", "Root topic")
            : pollStart("@alice:example.org"),
      } as unknown as Partial<MatrixClient>,
      isDirectMessage: false,
      threadReplies: "always",
    });
    expect(ctx).toMatchObject({
      MessageThreadId: "$thread-root",
      ReplyToSender: "Alice",
      ReplyToBody: "[Poll]\nLunch?\n\n1. Pizza\n2. Sushi",
      ThreadStarterBody: "Matrix thread root $thread-root from Bob:\nRoot topic",
    });
    expect(ctx.ReplyToId).toBeUndefined();
  });

  it.each(["allowlist", "allowlist_quote"] as const)(
    "filters disallowed thread context while applying %s quote visibility",
    async (contextVisibility) => {
      const { ctx } = await receive(threadReply("$thread-root", "@alice:example.org"), {
        client: {
          getEvent: async () => root("@mallory:example.org", "Malicious root topic"),
        },
        isDirectMessage: false,
        cfg: {
          channels: {
            matrix: {
              contextVisibility,
              groupAllowFrom: ["@alice:example.org"],
            },
          },
        },
        groupPolicy: "allowlist",
        groupAllowFrom: ["@alice:example.org"],
        roomsConfig: { "*": {} },
      });
      expect(ctx.ThreadStarterBody).toBeUndefined();
      expect(ctx.ReplyToBody).toBe(
        contextVisibility === "allowlist_quote" ? "Malicious root topic" : undefined,
      );
      expect(ctx.ReplyToSender).toBe(
        contextVisibility === "allowlist_quote" ? "Mallory" : undefined,
      );
    },
  );

  it("keeps thread context from an access-group member under allowlist visibility", async () => {
    // Wrapper syntax proves ingress and context matching share Matrix normalization.
    const members = ["MATRIX:@alice:example.org"];
    const { ctx } = await receive(threadReply("$thread-root", "@alice:example.org"), {
      client: {
        getEvent: async () => root("@alice:example.org", "Member root topic"),
      },
      isDirectMessage: false,
      cfg: {
        accessGroups: {
          admins: { type: "message.senders", members: { matrix: members } },
        },
        channels: {
          matrix: {
            contextVisibility: "allowlist",
            groupAllowFrom: ["accessGroup:admins"],
          },
        },
      },
      groupPolicy: "allowlist",
      groupAllowFrom: ["accessGroup:admins"],
      roomsConfig: { "*": {} },
    });

    expect(ctx.ThreadStarterBody).toContain("Member root topic");
    expect(ctx.MessageThreadId).toBe("$thread-root");
  });
});
