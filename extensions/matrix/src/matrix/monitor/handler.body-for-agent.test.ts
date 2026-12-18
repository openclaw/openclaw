import { ConnectionError, HTTPError, MatrixError } from "matrix-js-sdk/lib/http-api/index.js";
import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-registration";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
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
    let replyOptions: GetReplyOptions | undefined;
    const harness = createHarness({
      getMemberDisplayName: async (_room, user) => names[user] ?? "sender",
      ...options,
      dispatchInboundMessage: async (params) => {
        replyOptions = params.replyOptions;
        return (
          options.dispatchInboundMessage?.(params) ?? {
            queuedFinal: false,
            counts: { final: 0, block: 0, tool: 0 },
          }
        );
      },
    });
    await harness.handler(roomId, event);
    return {
      readSupplementalContext: replyOptions?.readSupplementalContext,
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

  it("records formatted poll results for inbound poll response events", async () => {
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
      client: {
        getEvent: async () => pollStart("@bot:example.org"),
        getRelations: async () => ({ events: [vote], nextBatch: null, prevBatch: null }),
      } as unknown as Partial<MatrixClient>,
    });
    expect(ctx.RawBody).toContain("1. Pizza (1 vote)");
    expect(ctx.RawBody).toContain("Total voters: 1");
    expect(vi.mocked(record).mock.calls.at(-1)?.[0]).toMatchObject({
      sessionKey: "agent:ops:main",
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

  it.each([
    "root",
    "relations",
    "forbidden",
    "missing",
    "cancelled",
    "unknown",
    "relations-missing",
    "incomplete",
    "unreadable",
    "unauthorized",
  ] as const)("handles deferred root refresh failure (%s)", async (scenario) => {
    const original = root("@bob:example.org", "Prepared root topic");
    const getEvent = vi.fn<MatrixClient["getEvent"]>().mockResolvedValue(original);
    const getRelations = vi
      .fn<MatrixClient["getRelations"]>()
      .mockResolvedValue({ events: [], nextBatch: null });
    const { ctx, readSupplementalContext } = await receive(
      threadReply("$thread-root", "@alice:example.org"),
      { client: { getEvent, getRelations }, isDirectMessage: false, roomsConfig: { "*": {} } },
    );
    expect(ctx.ThreadStarterBody).toContain("Prepared root topic");
    if (!readSupplementalContext) {
      throw new Error("expected a deferred Matrix context reader");
    }
    getEvent.mockClear();
    getRelations.mockClear();
    const lifetime = new AbortController();
    const cancelled = new DOMException("Context cancelled", "AbortError");
    const failure =
      scenario === "unknown"
        ? new Error("PRIVATE_UNCLASSIFIED_READ")
        : scenario === "unauthorized"
          ? new MatrixError({ errcode: "M_UNKNOWN_TOKEN", error: "PRIVATE_AUTH_ERROR" }, 401)
          : scenario === "relations"
            ? new ConnectionError("PRIVATE_CONTEXT_CANARY")
            : new HTTPError(
                "PRIVATE_CONTEXT_CANARY",
                scenario === "forbidden"
                  ? 403
                  : scenario === "missing" || scenario === "relations-missing"
                    ? 404
                    : 503,
              );
    if (scenario === "incomplete") {
      getRelations.mockResolvedValue({ events: [], nextBatch: "same-page" });
    } else if (scenario === "unreadable") {
      getRelations.mockResolvedValue({
        events: [
          {
            ...original,
            event_id: "$unreadable",
            origin_server_ts: original.origin_server_ts + 1,
            type: "m.room.encrypted",
            content: { "m.relates_to": { rel_type: "m.replace", event_id: original.event_id } },
          },
        ],
        nextBatch: null,
      });
    } else if (scenario === "relations" || scenario === "relations-missing") {
      getRelations.mockRejectedValueOnce(failure);
    } else {
      getEvent.mockImplementationOnce(async () => {
        if (scenario === "cancelled") {
          lifetime.abort(cancelled);
        }
        throw failure;
      });
    }
    const reading = readSupplementalContext({
      config: {},
      assertCurrent: () => lifetime.signal.throwIfAborted(),
    });
    if (scenario === "cancelled" || scenario === "unauthorized") {
      await expect(reading).rejects.toBe(scenario === "cancelled" ? cancelled : failure);
    } else if (scenario === "forbidden" || scenario === "missing") {
      await expect(reading).resolves.toMatchObject({
        ThreadStarterBody: "Matrix thread root $thread-root",
      });
    } else {
      const cause =
        scenario === "incomplete"
          ? expect.objectContaining({
              message: "Matrix edit history could not be fully read; send a new message instead.",
            })
          : scenario === "unreadable"
            ? expect.objectContaining({
                message:
                  "Matrix edit history is not fully decrypted; restore encryption keys before editing.",
              })
            : failure;
      await expect(reading).rejects.toBeInstanceOf(AgentHarnessPreflightError);
      await expect(reading).rejects.toMatchObject({
        cause,
        userMessage:
          "Matrix couldn't refresh this thread's opening message. The reply could not be prepared.",
      });
    }
    expect(getEvent).toHaveBeenCalledTimes(1);
    expect(getRelations).toHaveBeenCalledTimes(
      scenario === "incomplete"
        ? 2
        : ["relations", "relations-missing", "unreadable"].includes(scenario)
          ? 1
          : 0,
    );
  });

  it("propagates supplemental-context cancellation after the root read", async () => {
    const original = root("@bob:example.org", "Root topic");
    const getEvent = vi.fn<MatrixClient["getEvent"]>().mockResolvedValue(original);
    const getRelations = vi
      .fn<MatrixClient["getRelations"]>()
      .mockResolvedValue({ events: [], nextBatch: null });
    const getMemberDisplayName = vi.fn(async (_room: string, user: string) => names[user] ?? user);
    const { readSupplementalContext } = await receive(
      threadReply("$thread-root", "@alice:example.org"),
      {
        client: { getEvent, getRelations },
        getMemberDisplayName,
        isDirectMessage: false,
        roomsConfig: { "*": {} },
      },
    );
    if (!readSupplementalContext) {
      throw new Error("expected a deferred Matrix context reader");
    }
    getEvent.mockClear();
    getRelations.mockClear();
    getMemberDisplayName.mockClear();
    const rootRead = Promise.withResolvers<void>();
    const finishRoot = Promise.withResolvers<MatrixRawEvent>();
    getEvent.mockImplementationOnce(async () => {
      rootRead.resolve();
      return await finishRoot.promise;
    });
    const lifetime = new AbortController();
    const cancelled = new DOMException("Matrix context cancelled", "AbortError");
    const reading = readSupplementalContext({
      config: {},
      assertCurrent: () => lifetime.signal.throwIfAborted(),
    });
    await rootRead.promise;
    lifetime.abort(cancelled);
    const rejected = expect(reading).rejects.toBe(cancelled);
    finishRoot.resolve(original);
    await rejected;
    expect(getEvent).toHaveBeenCalledTimes(1);
    expect(getRelations).not.toHaveBeenCalled();
    expect(getMemberDisplayName).not.toHaveBeenCalled();
  });

  it.each([
    { contextVisibility: "allowlist", replyEventId: "$thread-root" },
    { contextVisibility: "allowlist_quote", replyEventId: "$thread-root" },
    { contextVisibility: "allowlist_quote", replyEventId: "$other" },
  ] as const)(
    "filters disallowed thread context while applying $contextVisibility quote visibility ($replyEventId)",
    async ({ contextVisibility, replyEventId }) => {
      let rootText = "Malicious root topic";
      const getEvent = vi.fn<MatrixClient["getEvent"]>(async (_room, eventId) =>
        eventId === "$thread-root"
          ? root("@mallory:example.org", rootText)
          : textMessage({ eventId: "$other", sender: "@alice:example.org", body: "Other quote" }),
      );
      const getRelations = vi
        .fn<MatrixClient["getRelations"]>()
        .mockResolvedValue({ events: [], nextBatch: null });
      const { ctx, readSupplementalContext } = await receive(
        threadReply(replyEventId, "@alice:example.org"),
        {
          client: { getEvent, getRelations },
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
        },
      );
      const rootQuoteSelected =
        contextVisibility === "allowlist_quote" && replyEventId === "$thread-root";
      expect(ctx.ThreadStarterBody).toBeUndefined();
      expect(ctx.ReplyToBody).toBe(
        replyEventId === "$other"
          ? "Other quote"
          : rootQuoteSelected
            ? "Malicious root topic"
            : undefined,
      );
      expect(ctx.ReplyToSender).toBe(
        replyEventId === "$other" ? "Alice" : rootQuoteSelected ? "Mallory" : undefined,
      );
      getEvent.mockClear();
      getRelations.mockClear();
      const failure = new ConnectionError("PRIVATE_RELATION_FAILURE");
      if (!rootQuoteSelected) {
        getRelations.mockRejectedValue(failure);
      }
      rootText = "Corrected root topic";
      const admission = { config: {}, assertCurrent: () => {} };
      const refreshed = await readSupplementalContext?.(admission);
      expect(refreshed?.ThreadStarterBody).toBeUndefined();
      expect(refreshed?.ReplyToBody).toBe(rootQuoteSelected ? rootText : undefined);
      if (!rootQuoteSelected) {
        expect(readSupplementalContext).toBeUndefined();
        expect(getEvent).not.toHaveBeenCalled();
        expect(getRelations).not.toHaveBeenCalled();
        if (replyEventId === "$other") {
          expect(ctx.ReplyToBody).toBe("Other quote");
        }
      } else {
        if (!readSupplementalContext) {
          throw new Error("expected a deferred Matrix context reader");
        }
        expect(getEvent).toHaveBeenCalledTimes(1);
        expect(getRelations).toHaveBeenCalledTimes(1);
        getRelations.mockRejectedValueOnce(failure);
        const rejected = readSupplementalContext(admission);
        await expect(rejected).rejects.toBeInstanceOf(AgentHarnessPreflightError);
        await expect(rejected).rejects.toMatchObject({ cause: failure });
        expect(getRelations).toHaveBeenCalledTimes(2);
      }
    },
  );

  it("refreshes an initially unavailable generic thread root", async () => {
    let available = false;
    const getEvent = vi.fn<MatrixClient["getEvent"]>(async () => {
      if (!available) {
        throw new HTTPError("not yet available", 404);
      }
      return root("@alice:example.org", "Recovered root topic");
    });
    const getRelations = vi
      .fn<MatrixClient["getRelations"]>()
      .mockResolvedValue({ events: [], nextBatch: null });
    const { ctx, readSupplementalContext } = await receive(
      threadReply("$thread-root", "@alice:example.org"),
      { client: { getEvent, getRelations }, isDirectMessage: false, roomsConfig: { "*": {} } },
    );
    expect(ctx.ThreadStarterBody).toBe("Matrix thread root $thread-root");
    if (!readSupplementalContext) {
      throw new Error("expected a deferred Matrix context reader");
    }
    getEvent.mockClear();
    getRelations.mockClear();
    available = true;
    const refreshed = await readSupplementalContext({ config: {}, assertCurrent: () => {} });
    expect(refreshed?.ThreadStarterBody).toContain("Recovered root topic");
    expect(refreshed?.ReplyToBody).toBe("Recovered root topic");
    expect(getEvent).toHaveBeenCalledTimes(1);
    expect(getRelations).toHaveBeenCalledTimes(1);
  });
});
