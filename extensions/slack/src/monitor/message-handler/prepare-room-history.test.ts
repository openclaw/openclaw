import fs from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { text as readRequestBody } from "node:stream/consumers";
import { setImmediate as nextTurn } from "node:timers/promises";
import { App } from "@slack/bolt";
import { WebClient } from "@slack/web-api";
import type { ContextVisibilityMode, OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { captureRuntimeConfigAsyncReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { enqueueRoutedSystemEvent } from "openclaw/plugin-sdk/system-event-runtime";
import type * as SystemEventRuntime from "openclaw/plugin-sdk/system-event-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SlackMessageEvent } from "../../types.js";
import { registerSlackMessageEvents } from "../events/messages.js";
import type * as SlackMediaRuntime from "../media.runtime.js";
import { createSlackMessageHandler } from "../message-handler.js";
import { resolveSlackRoomHistory } from "./prepare-room-history.js";
import { prepareSlackMessage } from "./prepare.js";
import {
  createInboundSlackTestContext,
  createSlackSessionStoreFixture,
  createSlackTestAccount,
} from "./prepare.test-helpers.js";

vi.mock("openclaw/plugin-sdk/system-event-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof SystemEventRuntime>()),
  enqueueRoutedSystemEvent: vi.fn(),
}));

const mediaFetchMock = vi.hoisted(() =>
  vi.fn<typeof SlackMediaRuntime.fetchWithRuntimeDispatcher>(),
);
vi.mock("../media.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof SlackMediaRuntime>()),
  fetchWithRuntimeDispatcher: mediaFetchMock,
}));

const imageFile = (id: string) => ({
  id,
  name: `${id}.png`,
  mimetype: "image/png",
  url_private: `https://files.slack.com/${id}.png`,
});
const imageResponse = (status = 200) =>
  new Response(Buffer.from("image data"), { status, headers: { "content-type": "image/png" } });

describe("Slack platform-authoritative automatic room history", () => {
  const storeFixture = createSlackSessionStoreFixture("openclaw-slack-room-history-");
  const mediaPaths = new Set<string>();
  beforeEach(() => mediaFetchMock.mockReset());
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all([...mediaPaths].map((path) => fs.rm(path, { force: true })));
    mediaPaths.clear();
  });

  const channelEvents = (app: App) => (event: Record<string, unknown>) =>
    app.processEvent({
      body: {
        type: "event_callback",
        team_id: "T1",
        api_app_id: "A1",
        event: { channel: "C1", channel_type: "channel", ...event },
      },
      ack: async () => {},
    });

  function fixture(limit = 3, contextVisibility: ContextVisibilityMode = "allowlist") {
    const { storePath } = storeFixture.makeTmpStorePath();
    const history = vi.fn().mockResolvedValue({ messages: [] });
    const replies = vi.fn().mockResolvedValue({ messages: [] });
    const cfg: OpenClawConfig = {
      session: { store: storePath },
      channels: { slack: { enabled: true, groupPolicy: "open", contextVisibility } },
    };
    const createContext = (app?: App) => {
      const ctx = createInboundSlackTestContext({
        cfg,
        app,
        appClient: { conversations: { history, replies } } as unknown as App["client"],
        defaultRequireMention: true,
        channelsConfig: { C1: { requireMention: true, users: ["U1"] } },
      });
      ctx.historyLimit = limit;
      ctx.resolveUserName = async (id) => ({ name: id });
      ctx.resolveChannelName = async () => ({ name: "room", type: "channel" });
      return ctx;
    };
    const message: SlackMessageEvent = {
      type: "message",
      channel: "C1",
      channel_type: "channel",
      user: "U1",
      text: "<@B1> current request",
      ts: "20.000",
    };
    const ctx = createContext();
    const account = createSlackTestAccount();
    type Input = Parameters<typeof prepareSlackMessage>[0];
    const prepare = async (
      messageOverrides: Partial<SlackMessageEvent> = {},
      opts: Partial<Input["opts"]> = {},
      context = ctx,
    ) => {
      const prepared = await prepareSlackMessage({
        ctx: context,
        account,
        message: { ...message, ...messageOverrides },
        opts: { source: "app_mention", ...opts },
      });
      const payload = prepared?.ctxPayload;
      for (const media of [
        ...(payload?.media ?? []),
        ...(payload?.InboundHistory?.flatMap((entry) => entry.media ?? []) ?? []),
      ]) {
        if (media.path) {
          mediaPaths.add(media.path);
        }
      }
      return prepared?.ctxPayload ?? null;
    };
    const setHistory = (messages: unknown[]) => history.mockResolvedValue({ messages });
    const seed = (
      entry: Parameters<typeof upsertSessionEntry>[0]["entry"],
      sessionKey = "agent:main:slack:channel:c1",
    ) => upsertSessionEntry({ storePath, sessionKey, entry });
    const setThread = (root: unknown, messages: unknown[]) =>
      replies.mockImplementation(async ({ limit: pageLimit }: { limit: number }) => ({
        messages: pageLimit === 1 ? [root] : messages,
      }));
    return {
      history,
      replies,
      createContext,
      ctx,
      account,
      message,
      prepare,
      setHistory,
      setThread,
      seed,
    };
  }

  it("drains bounded sender lookups when room history authority is revoked", async () => {
    const f = fixture(6, "all");
    f.setHistory(
      Array.from({ length: 6 }, (_, index) => ({
        ts: `${19 - index}.000`,
        user: `H${index}`,
        text: `history ${index}`,
      })),
    );
    const gates = Array.from({ length: 6 }, () => Promise.withResolvers<{ name: string }>());
    const started: string[] = [];
    f.ctx.resolveUserName = vi.fn((id) => {
      started.push(id);
      return gates[Number(id.slice(1))]!.promise;
    });
    let current = true;
    let settled = false;
    const reading = resolveSlackRoomHistory({
      ctx: f.ctx,
      message: { type: "message", channel: "C1", ts: "20.000", user: "U1", text: "current" },
      excludedMessageIds: new Set(),
      allowFromLower: [],
      contextVisibilityMode: "all",
      assertCurrent: () => {
        if (!current) {
          throw new Error("retired history");
        }
      },
    }).then((result) => {
      settled = true;
      return result;
    });
    try {
      await vi.waitFor(() => expect(started).toHaveLength(4));
      current = false;
      gates[Number(started[0]!.slice(1))]!.resolve({ name: "retired" });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(settled).toBe(false);
      expect(started).toHaveLength(4);
      gates.forEach((gate) => gate.resolve({ name: "retired" }));
      await expect(reading).resolves.toEqual([]);
      expect(started).toHaveLength(4);
    } finally {
      gates.forEach((gate) => gate.resolve({ name: "retired" }));
      await reading;
    }
  });

  it("recovers a capped, authorized snapshot across monitor replacement and edits", async () => {
    const f = fixture(2);
    f.setHistory([
      { ts: "21.000", user: "U1", text: "future" },
      { ts: "20.000", user: "U1", text: "current request" },
      { ts: "19.000", user: "U1", text: "first source in batch" },
      { ts: "18.000", user: "U_DENIED", text: "denied history" },
      { ts: "17.000", user: "B1", bot_id: "B1", text: "assistant output" },
      { ts: "16.000", user: "U1", text: "edited platform value" },
      { ts: "15.000", user: "U1", text: "offline discussion" },
      { ts: "14.000", user: "U1", text: "outside cap" },
    ]);
    for (const ctx of [f.ctx, f.createContext()]) {
      const prepared = await f.prepare({}, { sourceMessageIds: ["19.000", "20.000"] }, ctx);
      expect(prepared?.InboundHistory?.map((entry) => entry.body)).toEqual([
        "offline discussion",
        "edited platform value",
      ]);
      expect(prepared?.Body).toContain("offline discussion");
      expect(prepared?.Body).toContain("edited platform value");
      expect(prepared?.Body).not.toContain("outside cap");
      expect(prepared?.Body).not.toMatch(/future|first source|denied history|assistant output/);
      expect(prepared?.RawBody).toContain("current request");
    }
    f.setHistory([{ ts: "19.000", user: "U1", text: "latest platform edit" }]);
    const refreshed = await f.prepare();
    expect(refreshed?.InboundHistory?.map((entry) => entry.body)).toEqual(["latest platform edit"]);
    expect(refreshed?.Body).not.toContain("offline discussion");
  });

  it.each(["table image", "failed downloads"] as const)(
    "hydrates the native snapshot within its I/O budget: %s",
    async (kind) => {
      const table = kind === "table image";
      const f = fixture(table ? 5 : 4);
      mediaFetchMock.mockImplementation(async () => imageResponse(table ? 200 : 500));
      const attachmentCounts = table ? [1] : [4, 4, 4, 4];
      f.setHistory(
        attachmentCounts.map((count, index) => ({
          ts: `${table ? 500 : 18 - index}.000`,
          user: "U1",
          text: table ? "Updated diagram" : `history image ${index}`,
          blocks: table
            ? [
                {
                  type: "table",
                  rows: ["Status", "ready"].map((text) => [{ type: "raw_text", text }]),
                },
              ]
            : undefined,
          files: Array.from({ length: count }, (_, image) => imageFile(`F${index}-${image}`)),
        })),
      );
      const prepared = await f.prepare(
        table ? { text: "<@B1> inspect the recent diagram", ts: "501.000" } : {},
      );
      const media = prepared?.InboundHistory?.flatMap((entry) => entry.media ?? []) ?? [];
      expect(mediaFetchMock).toHaveBeenCalledTimes(table ? 1 : 4);
      expect(media).toHaveLength(table ? 1 : 0);
      if (table) {
        expect(prepared?.Body).toContain("Updated diagram");
        expect(prepared?.Body).toContain("ready");
        expect(prepared?.InboundHistory?.[0]?.body).toContain("ready");
        expect(media[0]).toMatchObject({
          kind: "image",
          contentType: "image/png",
          messageId: "500.000",
          path: expect.any(String),
        });
      } else {
        expect(prepared?.RawBody).toContain("current request");
      }
    },
  );

  it("keeps only the visible author's edits during download and while queued without notifying", async () => {
    const f = fixture(3, "all");
    const original = {
      ts: "19.000",
      user: "U2",
      text: "Thursday",
      blocks: [
        {
          type: "table",
          rows: [[{ type: "raw_text", text: "Retained schedule" }]],
        },
      ],
      files: [imageFile("F1")],
    };
    await withServer(
      (_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, messages: [original] }));
      },
      async (url) => {
        const app = new App({
          token: "synthetic-token",
          signingSecret: "synthetic-secret",
          botId: "B1",
          botUserId: "B1",
          tokenVerificationEnabled: false,
          clientOptions: { slackApiUrl: `${url}/api/`, retryConfig: { retries: 0 } },
        });
        const ctx = f.createContext(app);
        ctx.cfg.messages = { ackReactionScope: "off", inbound: { debounceMs: 0 } };
        ctx.cfg.channels!.slack!.channels = { C1: { users: ["U1"], requireMention: true } };
        const handleSlackMessage = vi.fn(createSlackMessageHandler({ ctx }));
        registerSlackMessageEvents({ ctx, handleSlackMessage });
        const edit = (time: number, changes: Partial<typeof original>) =>
          channelEvents(app)({
            type: "message",
            subtype: "message_changed",
            message: { ...original, ...changes },
            event_ts: String(time),
          });
        mediaFetchMock.mockImplementation(async () => {
          vi.mocked(enqueueRoutedSystemEvent).mockClear();
          await edit(21, { text: "Friday" });
          return imageResponse();
        });
        const queued = new AbortController();
        let readBody: () => string | undefined = () => undefined;
        let initial: { caption?: string; image?: string } | undefined;
        ctx.dispatchReplyFromConfig = async ({ ctx: payload, replyOptions, dispatcher }) => {
          const entry = payload.InboundHistory?.[0];
          const path = entry?.media?.[0]?.path;
          if (path) {
            mediaPaths.add(path);
          }
          initial = { caption: entry?.body, image: entry?.media?.[0]?.messageId };
          const pending = replyOptions?.pendingGroupHistory;
          if (
            entry &&
            pending?.rowCount === payload.InboundHistory?.length &&
            pending?.senders.has(entry)
          ) {
            const read = pending.retainQueuedRows?.(() => [entry], queued.signal);
            readBody = () => read?.(entry);
          }
          return {
            queuedFinal: false,
            counts: dispatcher.getQueuedCounts(),
            deferredToActiveRun: "followup",
          };
        };
        await handleSlackMessage(f.message, {
          source: "app_mention",
          wasMentioned: true,
          awaitDispatch: true,
        });
        expect(initial?.caption?.split("\n")[0]).toBe("Friday");
        expect(initial?.caption).toContain("Retained schedule");
        expect(initial?.image).toBe(original.ts);
        await edit(23, { text: "Saturday <@U1>" });
        await edit(24, { text: "Sunday", user: "U3" });
        await edit(22, { text: "Thursday" });
        const corrected = readBody();
        expect(corrected?.split("\n")[0]).toBe("Saturday <@U1> (U1)");
        expect(corrected).toContain("Retained schedule");
        await edit(25, {
          text: undefined,
          blocks: [],
          files: [{ ...imageFile("F2"), name: "schedule.pdf", mimetype: "application/pdf" }],
        });
        const fileOnly = readBody();
        expect(fileOnly).toContain("[attached: schedule.pdf (application/pdf");
        queued.abort();
        await edit(26, { text: "Monday" });
        expect(readBody()).toBe(fileOnly);
        expect(handleSlackMessage).toHaveBeenCalledOnce();
        expect(enqueueRoutedSystemEvent).not.toHaveBeenCalled();
      },
    );
  });

  it("keeps edits between thread history pages", async () => {
    const f = fixture(3, "all");
    f.ctx.cfg.messages = { ackReactionScope: "off", inbound: { debounceMs: 0 } };
    f.ctx.cfg.channels!.slack!.channels = { C1: { users: ["U1"], requireMention: true } };
    await captureRuntimeConfigAsyncReader()();
    const root = { ts: "30.000", user: "U1", text: "thread root" };
    const original = { ts: "38.000", user: "U2", text: "Thursday", thread_ts: root.ts };
    const later = { ts: "39.000", user: "U1", text: "other note" };
    const now = Date.now();
    await f.seed(
      {
        sessionId: "warm-thread",
        updatedAt: now,
        lastInteractionAt: now,
        sessionStartedAt: 30_000,
      },
      `agent:main:slack:channel:c1:thread:${root.ts}`,
    );
    const heldPage = Promise.withResolvers<ServerResponse>();
    await withServer(
      (request, response) => {
        void readRequestBody(request).then((body) => {
          const query = new URLSearchParams(body);
          response.writeHead(200, { "content-type": "application/json" });
          if (request.url === "/api/conversations.replies" && query.get("cursor") === "page-two") {
            heldPage.resolve(response);
            return;
          }
          const page =
            query.get("limit") === "1"
              ? { messages: [root] }
              : { messages: [original], response_metadata: { next_cursor: "page-two" } };
          response.end(JSON.stringify({ ok: true, ...page }));
        }, heldPage.reject);
      },
      async (url) => {
        const app = new App({
          token: "synthetic-token",
          signingSecret: "synthetic-secret",
          botId: "B1",
          botUserId: "B1",
          tokenVerificationEnabled: false,
          clientOptions: { slackApiUrl: `${url}/api/`, retryConfig: { retries: 0 } },
        });
        const ctx = f.createContext(app);
        const handleSlackMessage = vi.fn(createSlackMessageHandler({ ctx }));
        registerSlackMessageEvents({ ctx, handleSlackMessage });
        const submitted = vi.fn<NonNullable<typeof ctx.dispatchReplyFromConfig>>();
        ctx.dispatchReplyFromConfig = submitted.mockImplementation(async ({ dispatcher }) => ({
          queuedFinal: false,
          counts: dispatcher.getQueuedCounts(),
          deferredToActiveRun: "followup",
        }));
        const handling = handleSlackMessage(
          { ...f.message, ts: "40.000", thread_ts: root.ts },
          { source: "app_mention", wasMentioned: true, awaitDispatch: true },
        );
        let pageTwo: ServerResponse | undefined;
        try {
          pageTwo = await Promise.race([
            heldPage.promise,
            handling.then(() => {
              throw new Error("Slack turn completed before requesting page two");
            }),
          ]);
          vi.mocked(enqueueRoutedSystemEvent).mockClear();
          await channelEvents(app)({
            type: "message",
            subtype: "message_changed",
            message: { ...original, text: "Friday" },
            event_ts: "41.000",
          });
        } finally {
          pageTwo?.end(JSON.stringify({ ok: true, messages: [later] }));
          await handling;
        }
        expect(submitted).toHaveBeenCalledOnce();
        const payload = submitted.mock.calls[0]?.[0].ctx;
        const edited = payload?.InboundHistory?.find((entry) => entry.messageId === original.ts);
        expect(edited?.body).toBe("Friday");
        expect(payload?.RawBody).toContain("current request");
        expect(payload?.Body).not.toContain("Thursday");
        expect(handleSlackMessage).toHaveBeenCalledOnce();
        expect(enqueueRoutedSystemEvent).not.toHaveBeenCalled();
      },
    );
  });

  it("shares the history media budget across direct files, forwarded images and later messages", async () => {
    const f = fixture();
    mediaFetchMock.mockImplementation(async () => imageResponse());
    f.setHistory([
      { ts: "19.000", user: "U1", text: "later image", files: [imageFile("LATER")] },
      {
        ts: "18.000",
        user: "U1",
        text: "mixed images",
        files: [imageFile("DIRECT")],
        attachments: [
          { is_share: false, image_url: "https://files.slack.com/ignored.png" },
          {
            is_share: true,
            image_url: "https://files.slack.com/forwarded.png",
            files: [imageFile("FORWARDED1"), imageFile("FORWARDED2"), imageFile("EXCESS")],
          },
        ],
      },
    ]);

    const prepared = await f.prepare();
    expect(mediaFetchMock).toHaveBeenCalledTimes(4);
    expect(prepared?.InboundHistory?.map((entry) => entry.media?.length ?? 0)).toEqual([4, 0]);
    expect(prepared?.RawBody).toContain("current request");
  });

  it.each([
    { mode: "allowlist", allowed: false },
    { mode: "allowlist", allowed: true },
    { mode: "all", allowed: false },
  ] as const)(
    "keeps bot thread context independent of allowBots false ($mode, allowed: $allowed)",
    async ({ mode, allowed }) => {
      const f = fixture(5, mode);
      f.account.config.allowBots = false;
      const root = {
        ts: "10.000",
        user: allowed ? "U1" : "UDENIED",
        bot_id: "BOTHER",
        text: "bot root decision",
        files: [imageFile("FROOT")],
      };
      f.setThread(root, [
        root,
        { ts: "11.000", user: "UDENIED", bot_id: "BOTHER", text: "denied bot follow-up" },
        { ts: "12.000", user: "U1", bot_id: "BOTHER", text: "allowed bot follow-up" },
      ]);
      mediaFetchMock.mockImplementation(async () => imageResponse());
      const prepared = await f.prepare({ thread_ts: "10.000" });
      const includeRoot = allowed || mode === "all";
      expect(prepared?.RawBody).toContain("current request");
      expect(prepared?.ThreadHistoryBody).toContain("allowed bot follow-up");
      expect(prepared?.ThreadStarterBody).toBe(includeRoot ? root.text : undefined);
      expect(prepared?.ThreadHistoryBody?.includes(root.text)).toBe(includeRoot);
      expect(prepared?.ThreadHistoryBody?.includes("denied bot follow-up")).toBe(mode === "all");
      expect(mediaFetchMock).toHaveBeenCalledTimes(includeRoot ? 1 : 0);
      expect(prepared?.media ?? []).toHaveLength(includeRoot ? 1 : 0);
    },
  );

  it("uses only the event workspace client for a recovered channel window", async () => {
    const f = fixture();
    const scopedHistory = vi
      .fn()
      .mockResolvedValue({ messages: [{ ts: "19.000", user: "U1", text: "workspace two only" }] });
    f.setHistory([{ ts: "19.000", user: "U1", text: "workspace one secret" }]);
    const prepared = await f.prepare(
      {},
      {
        eventScope: {
          teamId: "T2",
          client: { conversations: { history: scopedHistory } } as unknown as App["client"],
        },
      },
    );
    expect(prepared?.Body).toContain("workspace two only");
    expect(prepared?.Body).not.toContain("workspace one secret");
    expect(f.history).not.toHaveBeenCalled();
    expect(scopedHistory).toHaveBeenCalledWith(expect.objectContaining({ channel: "C1" }));
  });

  it.each([
    [0, 5],
    [5, 0],
  ])(
    "keeps the bot's opener with room limit %i and initial thread limit %i",
    async (roomLimit, initialHistoryLimit) => {
      const f = fixture(roomLimit);
      f.account.config.thread = { initialHistoryLimit };
      const root = {
        ts: "15.002",
        user: "B1",
        text: `${"Opening message ".repeat(8)}handover at noon`,
      };
      f.setThread(root, []);
      const prepared = await f.prepare({ thread_ts: root.ts, parent_user_id: root.user });

      expect(prepared?.ThreadHistoryBody ?? "").toContain(root.text);
      expect(prepared?.ThreadHistoryBody).toContain("Bot (this assistant) (assistant)");
      expect(prepared?.ThreadStarterBody).toBeUndefined();
      expect(f.replies.mock.calls).toEqual([[expect.objectContaining({ limit: 1 })]]);
    },
  );

  it("prepares a retried mention while its canceled thread root response is still open", async () => {
    const f = fixture(0);
    f.ctx.cfg.messages = { ackReactionScope: "off" };
    const thread = { thread_ts: "15.003" };
    const held = Promise.withResolvers<ServerResponse>();
    const requests: string[] = [];
    await withServer(
      (request, response) => {
        requests.push(request.url ?? "");
        response.writeHead(200, { "content-type": "application/json" });
        if (requests.length === 1) {
          response.flushHeaders();
          held.resolve(response);
          return;
        }
        const root = { ts: thread.thread_ts, user: "U1", text: "fresh" };
        response.end(JSON.stringify({ ok: true, messages: [root] }));
      },
      async (url) => {
        const eventScope = {
          teamId: "T1",
          client: new WebClient("fixture", { slackApiUrl: `${url}/api/` }),
        };
        const controller = new AbortController();
        const original = f
          .prepare(thread, { eventScope, abortSignal: controller.signal })
          .catch((error: unknown) => error);
        const firstResponse = await held.promise;
        try {
          controller.abort(new Error("adoption timed out"));
          expect(await Promise.race([original, nextTurn("still waiting for Slack")])).toBe(
            controller.signal.reason,
          );
          expect((await f.prepare(thread, { eventScope }))?.ThreadStarterBody).toBe("fresh");
          expect(requests).toEqual(["/api/conversations.replies", "/api/conversations.replies"]);
        } finally {
          firstResponse.end(JSON.stringify({ ok: true, messages: [] }));
          await original;
        }
      },
    );
  });

  it("uses the edited thread root on the next mention with room history disabled", async () => {
    const f = fixture(0);
    f.ctx.cfg.messages = { ackReactionScope: "off" };
    const root = { ts: "15.001", text: "original root", user: "U1" };
    const requests: string[] = [];
    await withServer(
      (request, response) => {
        requests.push(request.url ?? "");
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, messages: [root] }));
      },
      async (url) => {
        const app = new App({
          token: "synthetic-token",
          signingSecret: "synthetic-secret",
          botId: "B1",
          botUserId: "B1",
          tokenVerificationEnabled: false,
          clientOptions: { slackApiUrl: `${url}/api/`, retryConfig: { retries: 0 } },
        });
        const ctx = f.createContext(app);
        const starters: Array<string | undefined> = [];
        registerSlackMessageEvents({
          ctx,
          handleSlackMessage: async (message, opts) => {
            starters.push((await f.prepare(message, opts, ctx))?.ThreadStarterBody);
            return false;
          },
        });
        const deliver = channelEvents(app);
        const mention = (ts: string) =>
          deliver({ type: "app_mention", user: "U1", text: "<@B1> check", thread_ts: root.ts, ts });
        await mention("20.001");
        expect(starters).toEqual(["original root"]);
        root.text = "edited root";
        await deliver({
          type: "message",
          subtype: "message_changed",
          message: { ...root },
          event_ts: "21.001",
        });
        await mention("22.001");
        await mention("23.001");
        expect(starters).toEqual(["original root", "edited root", "edited root"]);
        expect(requests).toEqual(["/api/conversations.replies", "/api/conversations.replies"]);
      },
    );
  });

  it("does no automatic room history transport for quiet ingress or historyLimit zero", async () => {
    const f = fixture();
    const quiet = await f.prepare({ text: "quiet discussion" }, { source: "message" });
    expect(quiet).toBeNull();
    f.ctx.historyLimit = 0;
    const active = await f.prepare();
    expect(active?.RawBody).toContain("current request");
    expect(active).toMatchObject({
      MessageThreadId: undefined,
      ReplyToId: undefined,
      ThreadStarterBody: undefined,
    });
    expect(active?.ThreadLabel).toBeUndefined();
    expect(active?.InboundHistory).toBeUndefined();
    expect(f.history).not.toHaveBeenCalled();
    expect(f.replies).not.toHaveBeenCalled();
  });

  it("respects the canonical session start and reset tombstone without inspecting command text", async () => {
    const f = fixture();
    await f.seed({ sessionId: "new-generation", updatedAt: 15_000, sessionStartedAt: 15_000 });
    f.setHistory([
      { ts: "19.000", user: "U1", text: "after reset" },
      { ts: "14.000", user: "U1", text: "discarded generation" },
    ]);
    const first = await f.prepare();
    expect(first?.InboundHistory?.map((entry) => entry.body)).toEqual(["after reset"]);
    expect(first?.Body).not.toContain("discarded generation");
    await f.seed({ sessionId: "reset-tombstone", updatedAt: 0 });
    f.history.mockClear();
    const reset = await f.prepare();
    expect(reset?.InboundHistory).toEqual([]);
    expect(reset?.RawBody).toContain("current request");
    expect(f.history).not.toHaveBeenCalled();
  });

  it("honors cancellation and live policy revocation while awaiting native history", async () => {
    const f = fixture();
    const controller = new AbortController();
    f.history.mockImplementation(async () => {
      controller.abort();
      return { messages: [{ ts: "19.000", user: "U1", text: "late context" }] };
    });
    await expect(f.prepare({}, { abortSignal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    let policyCurrent = true;
    f.history.mockImplementation(async () => {
      policyCurrent = false;
      return { messages: [{ ts: "19.000", user: "U1", text: "revoked context" }] };
    });
    const revoked = await f.prepare({}, { isRuntimePolicyCurrent: () => policyCurrent });
    expect(revoked).toBeNull();
  });

  it("recovers only the exact warm thread and does not add a second initial window", async () => {
    const f = fixture(2);
    const now = Date.now();
    await f.seed(
      {
        sessionId: "warm-thread",
        updatedAt: now,
        lastInteractionAt: now,
        sessionStartedAt: 10_000,
      },
      "agent:main:slack:channel:c1:thread:10.000",
    );
    f.ctx.resolveUserName = async (id) => ({ name: id === "U2" ? "Alice" : id });
    f.setHistory([{ ts: "19.000", user: "U1", text: "other channel discussion" }]);
    f.setThread({ ts: "10.000", user: "U1", text: "thread root" }, [
      { ts: "11.000", user: "U1", text: "outside thread cap" },
      { ts: "18.000", user: "U1", text: "ask <@U2> about Friday" },
      { ts: "19.000", user: "U1", text: "thread history two" },
      { ts: "20.000", user: "U1", text: "current request" },
      { ts: "21.000", user: "U1", text: "future thread message" },
    ]);
    const prepared = await f.prepare({ thread_ts: "10.000" });
    expect(prepared?.InboundHistory?.map((entry) => entry.body)).toEqual([
      "ask <@U2> (Alice) about Friday",
      "thread history two",
    ]);
    expect(prepared?.Body).toContain("thread history two");
    expect(prepared?.Body).not.toMatch(/outside thread cap|other channel discussion|future thread/);
    expect(prepared?.ThreadHistoryBody).toBeUndefined();
    expect(prepared).toMatchObject({
      MessageThreadId: "10.000",
      ReplyToId: "10.000",
      ThreadStarterBody: "thread root",
    });
    expect(prepared?.ThreadLabel).toContain("thread root");
    expect(f.history).not.toHaveBeenCalled();
    expect(f.replies).toHaveBeenLastCalledWith(
      expect.objectContaining({ channel: "C1", ts: "10.000", latest: "20.000" }),
    );
  });

  it("keeps initial thread context single while honoring channel history scope", async () => {
    const f = fixture(2);
    f.ctx.threadHistoryScope = "channel";
    f.setHistory([{ ts: "19.000", user: "U1", text: "channel-wide decision" }]);
    const root = { ts: "10.000", user: "U1", text: "opening post ".repeat(8) + "decision" };
    f.setThread(root, [
      root,
      { ts: "11.000", user: "U1", text: "initial thread note one" },
      { ts: "12.000", user: "U1", text: "initial thread note two" },
    ]);
    const prepared = await f.prepare({ thread_ts: root.ts });
    expect(prepared?.ThreadHistoryBody).toContain(root.text);
    expect(prepared?.ThreadHistoryBody).toContain("initial thread note one");
    expect(prepared?.ThreadHistoryBody).toContain("initial thread note two");
    expect(prepared?.InboundHistory?.map((entry) => entry.body)).toEqual(["channel-wide decision"]);
  });

  it.each(["U1", "B1"])(
    "omits an incomplete thread prefix but keeps the addressed turn and root from %s",
    async (rootUser) => {
      const f = fixture(5);
      const root = "explicit thread opener ".repeat(6).trim();
      f.replies.mockImplementation(async ({ ts, limit }: { ts: string; limit: number }) => ({
        messages: [
          limit === 1
            ? { ts, user: rootUser, text: root }
            : { ts: "11.000", user: "U1", text: "incomplete old prefix" },
        ],
        response_metadata: { next_cursor: limit === 1 ? "" : "another-page" },
      }));
      const warn = vi.spyOn(f.ctx.logger, "warn").mockImplementation(() => undefined);
      const prepared = await f.prepare({ thread_ts: "10.000" });
      expect(prepared?.InboundHistory).toEqual([]);
      if (rootUser === "B1") {
        expect(prepared?.ThreadHistoryBody ?? "").toContain(root);
        expect(prepared?.ThreadHistoryBody).not.toContain("incomplete old prefix");
      } else {
        expect(prepared?.ThreadHistoryBody).toBeUndefined();
      }
      expect(prepared?.Body).not.toContain("incomplete old prefix");
      expect(prepared?.RawBody).toContain("current request");
      expect(f.replies).toHaveBeenCalledTimes(4);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ reason: expect.stringContaining("three-page") }),
        "Slack automatic thread history omitted",
      );
    },
  );

  it("stops initial thread pagination when policy is revoked during a page read", async () => {
    const f = fixture(4);
    let policyCurrent = true;
    f.replies.mockImplementation(async ({ limit }: { limit: number }) => {
      if (limit === 1) {
        return { messages: [{ ts: "10.000", user: "U1", text: "thread root" }] };
      }
      policyCurrent = false;
      return {
        messages: [{ ts: "11.000", user: "U1", text: "revoked thread history" }],
        response_metadata: { next_cursor: "another-page" },
      };
    });
    const result = await f
      .prepare({ thread_ts: "10.000" }, { isRuntimePolicyCurrent: () => policyCurrent })
      .catch((error: unknown) => {
        expect(error).toBeInstanceOf(Error);
        return null;
      });
    expect(result).toBeNull();
    expect(f.replies).toHaveBeenNthCalledWith(2, expect.objectContaining({ limit: 200 }));
    expect(f.replies).toHaveBeenCalledTimes(2);
  });

  it("honors channel history overrides larger than the chronological thread scan budget", async () => {
    const f = fixture(601);
    f.history.mockImplementation(async ({ cursor, limit }: { cursor?: string; limit: number }) => {
      const offset = Number(cursor ?? 0);
      const count = Math.min(limit, 601 - offset);
      return {
        messages: Array.from({ length: count }, (_, index) => ({
          ts: `${999 - offset - index}.000`,
          user: "U1",
          text: `prior discussion ${999 - offset - index}`,
        })),
        response_metadata: { next_cursor: offset + count < 601 ? String(offset + count) : "" },
      };
    });
    const prepared = await f.prepare({ ts: "1000.000" });
    expect(prepared?.InboundHistory).toHaveLength(601);
    expect(prepared?.InboundHistory?.[0]?.messageId).toBe("399.000");
    expect(prepared?.InboundHistory?.at(-1)?.messageId).toBe("999.000");
    expect(f.history).toHaveBeenCalledTimes(4);
  });
});
