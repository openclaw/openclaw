import fs from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { text as readRequestBody } from "node:stream/consumers";
import { setImmediate as nextTurn } from "node:timers/promises";
import { App } from "@slack/bolt";
import { WebAPIPlatformError, WebClient } from "@slack/web-api";
import type { ContextVisibilityMode, OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  dispatchInboundMessageWithBufferedDispatcher,
  getReplyFromConfig,
  type GetReplyOptions,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import * as SessionTranscriptRuntime from "openclaw/plugin-sdk/session-transcript-runtime";
import {
  appendSessionTranscriptMessageByIdentity,
  filterAnsweredChannelHistory,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import type * as SystemEventRuntime from "openclaw/plugin-sdk/system-event-runtime";
import { enqueueRoutedSystemEvent } from "openclaw/plugin-sdk/system-event-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { slackPlugin } from "../../channel.js";
import type { SlackMessageEvent } from "../../types.js";
import { registerSlackMessageEvents } from "../events/messages.js";
import type * as SlackMediaRuntime from "../media.runtime.js";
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
    clearRuntimeConfigSnapshot();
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
    let readSupplementalContext: GetReplyOptions["readSupplementalContext"];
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
      readSupplementalContext = prepared?.readSupplementalContext;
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
      prepare,
      setHistory,
      setThread,
      seed,
      storePath,
      supplementalReader: () => readSupplementalContext,
      readSupplementalContext: () => readSupplementalContext?.({ assertCurrent: () => {} }),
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
    f.setHistory([
      { ts: "19.000", user: "U1", text: "latest platform edit" },
      { ts: "18.000", user: "U1", text: "surviving reply" },
    ]);
    const refreshed = await f.prepare();
    expect(refreshed?.InboundHistory?.map((entry) => entry.body)).toEqual([
      "surviving reply",
      "latest platform edit",
    ]);
    expect(refreshed?.Body).not.toContain("offline discussion");
    f.history.mockRejectedValue(new WebAPIPlatformError({ ok: false, error: "internal_error" }));
    expect((await f.readSupplementalContext())?.InboundHistory).toEqual(refreshed?.InboundHistory);
    f.setHistory([{ ts: "18.000", user: "U1", text: "edited surviving reply" }]);
    f.ctx.resolveUserName = async () => {
      throw new WebAPIPlatformError({ ok: false, error: "internal_error" });
    };
    expect((await f.readSupplementalContext())?.InboundHistory?.map((entry) => entry.body)).toEqual(
      ["edited surviving reply"],
    );
    f.setHistory([]);
    expect((await f.readSupplementalContext())?.InboundHistory).toEqual([]);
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
      const refreshed = await f.readSupplementalContext();
      expect(refreshed?.InboundHistory?.flatMap((entry) => entry.media ?? []) ?? []).toEqual(media);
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

  it("uses current roots before and after edit notifications with room history disabled", async () => {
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
        const deliver = (event: Record<string, unknown>) =>
          app.processEvent({
            body: {
              type: "event_callback",
              team_id: "T1",
              api_app_id: "A1",
              event: { channel: "C1", channel_type: "channel", ...event },
            },
            ack: async () => {},
          });
        const mention = (ts: string) =>
          deliver({ type: "app_mention", user: "U1", text: "<@B1> check", thread_ts: root.ts, ts });
        await mention("20.001");
        expect(starters).toEqual(["original root"]);
        root.text = "edited root";
        const current = await f.readSupplementalContext();
        const currentRoot = current?.ThreadHistoryBody ?? current?.ThreadStarterBody;
        expect(currentRoot).toContain(root.text);
        expect(currentRoot).not.toContain("original root");
        await deliver({
          type: "message",
          subtype: "message_changed",
          message: { ...root },
          event_ts: "21.001",
        });
        await mention("22.001");
        await mention("23.001");
        expect(starters).toEqual(["original root", "edited root", "edited root"]);
        expect(requests).toEqual([
          "/api/conversations.replies",
          "/api/conversations.replies",
          "/api/conversations.replies",
        ]);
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

  it("prepares an allowed question without refreshing its excluded opener at historyLimit zero", async () => {
    const f = fixture(0, "allowlist");
    const root = { ts: "10.105", user: "UDENIED", text: "Excluded opening post." };
    f.setThread(root, [root]);
    const prepared = await f.prepare({ thread_ts: root.ts });
    expect(prepared?.RawBody).toContain("current request");
    expect(prepared?.ThreadStarterBody).toBeUndefined();
    expect(prepared?.ThreadHistoryBody).toBeUndefined();
    expect(f.replies).toHaveBeenCalledTimes(1);
    f.replies.mockRejectedValue(new WebAPIPlatformError({ ok: false, error: "internal_error" }));
    await expect(f.readSupplementalContext()).resolves.toMatchObject({
      ThreadStarterBody: undefined,
      ThreadHistoryBody: undefined,
      InboundHistory: undefined,
    });
    expect(f.replies).toHaveBeenCalledTimes(1);
    expect(f.history).not.toHaveBeenCalled();
  });

  it("keeps a history-enabled eager opener failure optional before execution", async () => {
    const f = fixture();
    f.replies.mockRejectedValueOnce(
      new WebAPIPlatformError({ ok: false, error: "internal_error" }),
    );
    const prepared = await f.prepare({ thread_ts: "10.103" });
    expect(prepared?.RawBody).toContain("current request");
    expect(prepared?.ThreadStarterBody).toBeUndefined();
    expect(f.replies).toHaveBeenCalledWith(expect.objectContaining({ ts: "10.103", limit: 1 }));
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

  it("recovers only the exact warm thread without replaying an answered batch", async () => {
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
    const root = { ts: "10.000", user: "U1", text: "thread root" };
    const second = { ts: "19.000", user: "U1", text: "thread history two" };
    const messages = [
      { ts: "11.000", user: "U1", text: "outside thread cap" },
      { ts: "18.000", user: "U1", text: "ask <@U2> about Friday" },
      second,
      { ts: "20.000", user: "U1", text: "current request" },
      { ts: "21.000", user: "U1", text: "future thread message" },
    ];
    f.setThread(root, messages);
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
    f.setThread({ ...root, text: "edited thread root" }, messages);
    const current = await f.readSupplementalContext();
    expect(current?.ThreadStarterBody).toBe("edited thread root");
    expect(current?.ThreadHistoryBody).toBeUndefined();
    expect(current?.InboundHistory).toEqual(prepared?.InboundHistory);
    second.text = "  thread history two  ";
    setRuntimeConfigSnapshot(f.ctx.cfg);
    const target = {
      agentId: "main",
      sessionId: "warm-thread",
      sessionKey: "agent:main:slack:channel:c1:thread:10.000",
      storePath: f.storePath,
    };
    await appendSessionTranscriptMessageByIdentity({
      ...target,
      message: {
        role: "user",
        content: "ask <@U2> (Alice) about Friday\n  thread history two",
        timestamp: now,
        __openclaw: {
          transport: {
            channel: "slack",
            messageId: "19.000",
            messageIds: ["18.000", "19.000"],
          },
        },
      },
    });
    await appendSessionTranscriptMessageByIdentity({
      ...target,
      message: { role: "assistant", content: "answered", stopReason: "stop", timestamp: now },
    });
    const answered = await f.prepare({ thread_ts: "10.000" });
    assert(answered?.InboundHistory);
    expect(
      await filterAnsweredChannelHistory({ ...target, history: answered.InboundHistory }),
    ).toEqual([]);
  });

  it.each([false, true])(
    "retains prepared replies, not a stale opener, when a deferred read is omitted (warm=%s)",
    async (warm) => {
      const f = fixture(5);
      const root = { ts: "10.004", user: "U1", text: "old opener" };
      if (warm) {
        const now = Date.now();
        await f.seed(
          { sessionId: "warm-thread", updatedAt: now, lastInteractionAt: now },
          `agent:main:slack:channel:c1:thread:${root.ts}`,
        );
      }
      const replies = [
        root,
        { ts: "11.000", user: "U1", text: "preceding reply" },
        { ts: "12.000", user: "UDENIED", text: "denied reply" },
      ];
      f.setThread(root, replies);
      const prepared = await f.prepare({ thread_ts: root.ts });
      expect(
        warm
          ? prepared?.InboundHistory?.map((entry) => entry.body).join("\n")
          : prepared?.ThreadHistoryBody,
      ).toContain("preceding reply");
      const warn = vi.spyOn(f.ctx.logger, "warn").mockImplementation(() => undefined);
      f.replies.mockImplementation(async ({ limit }: { limit: number }) => {
        if (limit === 1) {
          return { messages: [{ ...root, text: "edited opener" }] };
        }
        throw new WebAPIPlatformError({ ok: false, error: "internal_error" });
      });
      const refreshed = await f.readSupplementalContext();
      expect(refreshed?.ThreadStarterBody).toBe("edited opener");
      const refreshedHistory = warm
        ? refreshed?.InboundHistory?.map((entry) => entry.body).join("\n")
        : refreshed?.ThreadHistoryBody;
      expect(refreshedHistory).toContain("preceding reply");
      expect(refreshedHistory).not.toMatch(/old opener|denied reply/);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ reason: expect.stringContaining("internal_error") }),
        warm ? "Slack automatic history omitted" : "Slack automatic thread history omitted",
      );

      f.replies.mockImplementation(async ({ limit }: { limit: number }) => ({
        messages: limit === 1 ? [] : [{ ts: "13.000", user: "U1", text: "partial refresh" }],
        has_more: limit !== 1,
      }));
      const removedRoot = await f.readSupplementalContext();
      expect(removedRoot?.ThreadStarterBody).toBeUndefined();
      const retainedHistory = warm
        ? removedRoot?.InboundHistory?.map((entry) => entry.body).join("\n")
        : removedRoot?.ThreadHistoryBody;
      expect(retainedHistory).toContain("preceding reply");
      expect(retainedHistory).not.toMatch(/opener|denied reply|partial refresh/);

      for (const outcome of ["empty", "thread_not_found", "missing_scope"]) {
        f.setThread(root, replies);
        await f.prepare({ thread_ts: root.ts });
        let error = outcome;
        f.replies.mockImplementation(async ({ limit }: { limit: number }) => {
          if (limit === 1 || error === "empty") {
            return { messages: [] };
          }
          throw new WebAPIPlatformError({ ok: false, error });
        });
        const unavailable = await f.readSupplementalContext();
        expect(unavailable?.ThreadStarterBody).toBeUndefined();
        expect(unavailable?.ThreadHistoryBody).toBeUndefined();
        expect(unavailable?.InboundHistory).toEqual([]);
        error = "internal_error";
        const retried = await f.readSupplementalContext();
        expect(retried?.ThreadHistoryBody).toBeUndefined();
        expect(retried?.InboundHistory).toEqual([]);
      }
    },
  );

  it.for([
    {
      mode: "immediate",
      threadTs: "10.101",
      error: new WebAPIPlatformError({ ok: false, error: "service_unavailable" }),
    },
    {
      mode: "followup",
      threadTs: "10.102",
      error: new WebAPIPlatformError({ ok: false, error: "internal_error" }),
    },
  ] as const)(
    "delivers a retry notice without submitting the question after a $mode opener refresh failure at historyLimit zero",
    async ({ mode, threadTs, error }, { signal }) => {
      const state = await createOpenClawTestState({
        label: `slack-refresh-${mode}`,
        env: { OPENCLAW_ALLOW_SLOW_REPLY_TESTS: "1" },
      });
      const modelStarted = createDeferred<void>();
      const releaseModel = createDeferred<void>();
      const settled = createDeferred<void>();
      const releaseOnAbort = () => releaseModel.resolve();
      signal.addEventListener("abort", releaseOnAbort, { once: true });
      const modelRequests: string[] = [];
      const delivered: ReplyPayload[] = [];
      let previous: ReturnType<typeof getReplyFromConfig> | undefined;
      try {
        await withServer(
          (request, response) => {
            void (async () => {
              request.resume();
              modelRequests.push(request.url ?? "");
              if (mode !== "immediate" && modelRequests.length === 1) {
                modelStarted.resolve();
                await releaseModel.promise;
              }
              const chunk = (delta: unknown, finishReason: string | null) => ({
                id: "synthetic-completion",
                object: "chat.completion.chunk",
                created: 1,
                model: "test-model",
                choices: [{ index: 0, delta, finish_reason: finishReason }],
              });
              response.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
              response.write(
                `data: ${JSON.stringify(chunk({ role: "assistant", content: "Synthetic answer." }, null))}\n\n`,
              );
              response.write(`data: ${JSON.stringify(chunk({}, "stop"))}\n\n`);
              response.end("data: [DONE]\n\n");
            })().catch((requestError: unknown) => {
              response.destroy(
                requestError instanceof Error ? requestError : new Error(String(requestError)),
              );
            });
          },
          async (baseUrl) => {
            const f = fixture(0);
            const cfg = f.ctx.cfg;
            cfg.agents = {
              entries: { main: { workspace: state.workspaceDir } },
              defaults: {
                workspace: state.workspaceDir,
                model: { primary: "test-provider/test-model" },
                thinkingDefault: "off",
              },
            };
            cfg.messages = { queue: { mode: "followup", debounceMsByChannel: { slack: 0 } } };
            cfg.tools = { profile: "minimal" };
            cfg.models = {
              providers: {
                "test-provider": {
                  api: "openai-completions",
                  apiKey: "synthetic-test-key",
                  baseUrl: `${baseUrl}/v1`,
                  models: [
                    {
                      id: "test-model",
                      name: "Synthetic model",
                      reasoning: false,
                      input: ["text"],
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                      contextWindow: 32768,
                      maxTokens: 8192,
                    },
                  ],
                },
              },
            };
            await state.writeConfig(cfg);
            setRuntimeConfigSnapshot(cfg);
            setActivePluginRegistry(
              createTestRegistry([{ pluginId: "slack", source: "test", plugin: slackPlugin }]),
            );
            const root = { ts: threadTs, user: "U1", text: "Prepared opening post." };
            f.setThread(root, [root]);
            const now = Date.now();
            await f.seed(
              { sessionId: `refresh-${mode}`, updatedAt: now, lastInteractionAt: now },
              `agent:main:slack:channel:c1:thread:${threadTs}`,
            );
            if (mode !== "immediate") {
              const earlier = await f.prepare({
                thread_ts: threadTs,
                ts: "19.500",
                text: "<@B1> Earlier request",
              });
              if (!earlier) {
                throw new Error("Expected the earlier Slack turn to be prepared");
              }
              previous = getReplyFromConfig(earlier, { abortSignal: signal }, cfg);
              await Promise.race([
                modelStarted.promise,
                previous.then(() => {
                  throw new Error("The earlier turn settled before model submission");
                }),
              ]);
            }
            const prepared = await f.prepare({ thread_ts: threadTs });
            if (!prepared) {
              throw new Error("Expected the Slack question to be prepared");
            }
            expect(prepared.ThreadStarterBody).toBe("Prepared opening post.");
            expect(prepared.ThreadHistoryBody).toBeUndefined();
            expect(prepared.InboundHistory ?? []).toEqual([]);
            expect(f.history).not.toHaveBeenCalled();
            const reader = f.supplementalReader();
            if (!reader) {
              throw new Error("Expected the production deferred Slack reader");
            }
            const preparedReads = f.replies.mock.calls.length;
            f.replies.mockImplementation(async () => {
              throw error;
            });
            const pending = dispatchInboundMessageWithBufferedDispatcher({
              cfg,
              ctx: prepared,
              replyOptions: {
                abortSignal: signal,
                turnAdoptionLifecycle: { onAdopted: async () => {} },
                readSupplementalContext: reader,
                onQueuedFollowupReplyBatch: async (batch) => {
                  delivered.push(...batch.payloads);
                },
                onQueuedFollowupSettled: () => {
                  settled.resolve();
                },
              },
              dispatcherOptions: {
                deliver: async (payload) => {
                  delivered.push(payload);
                },
              },
            });
            try {
              if (mode === "followup") {
                expect((await pending).deferredToActiveRun).toBe("followup");
                expect(f.replies.mock.calls).toHaveLength(preparedReads);
              }
              releaseModel.resolve();
              await previous;
              const result = await pending;
              if (mode !== "immediate") {
                expect(result.deferredToActiveRun).toBe("followup");
                await settled.promise;
              }
              expect(delivered.map((payload) => payload.text)).toEqual([
                "Slack couldn't refresh this thread's opening message. Please try again.",
              ]);
              expect(modelRequests).toHaveLength(mode === "immediate" ? 0 : 1);
              expect(f.replies.mock.calls).toHaveLength(preparedReads + 1);
              expect(f.replies.mock.calls.every(([args]) => args.limit === 1)).toBe(true);
            } finally {
              releaseModel.resolve();
              await previous?.catch(() => undefined);
              await pending.catch(() => undefined);
            }
          },
        );
      } finally {
        releaseModel.resolve();
        signal.removeEventListener("abort", releaseOnAbort);
        await previous?.catch(() => undefined);
        clearRuntimeConfigSnapshot();
        resetPluginRuntimeStateForTest();
        await state.cleanup();
      }
    },
  );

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

  it.each(["caption", "table", "file-only"] as const)(
    "keeps the visible author's native %s edit during history media enrichment",
    async (kind) => {
      const f = fixture(3, "all");
      f.ctx.cfg.messages = { ackReactionScope: "off" };
      f.ctx.cfg.channels!.slack!.channels = { C1: { users: ["U1"], requireMention: true } };
      setRuntimeConfigSnapshot(f.ctx.cfg);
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
      const fileOnly = {
        text: undefined,
        blocks: [],
        files: [{ ...imageFile("F2"), name: "schedule.pdf", mimetype: "application/pdf" }],
      };
      let platformMessage: Partial<typeof original> = original;
      await withServer(
        (_request, response) => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ ok: true, messages: [platformMessage] }));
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
          const handleSlackMessage = vi.fn(async () => false);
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
            await edit(
              23,
              kind === "caption"
                ? { text: "Friday <@U1>" }
                : kind === "table"
                  ? {
                      text: undefined,
                      blocks: [
                        {
                          type: "table",
                          rows: [[{ type: "raw_text", text: "Updated schedule" }]],
                        },
                      ],
                    }
                  : fileOnly,
            );
            await edit(24, { text: "Sunday", user: "U3" });
            await edit(22, { text: "Thursday" });
            return imageResponse();
          });

          const prepared = await f.prepare({}, {}, ctx);
          const entry = prepared?.InboundHistory?.[0];
          expect(prepared?.InboundHistory).toHaveLength(1);
          assert(entry);
          expect(entry.body).not.toMatch(/Thursday|Sunday/);
          if (kind === "caption") {
            expect(entry.body.split("\n")[0]).toBe("Friday <@U1> (U1)");
            expect(entry?.body).toContain("Retained schedule");
          } else if (kind === "table") {
            expect(entry?.body).toContain("Updated schedule");
            expect(entry?.body).not.toContain("Retained schedule");
          } else {
            expect(entry?.body).toContain("[attached: schedule.pdf (application/pdf");
            expect(entry?.body).not.toContain("Retained schedule");
          }
          expect(prepared?.Body).toContain(entry.body);
          expect(prepared?.RawBody).toContain("current request");
          expect(entry?.media).toEqual([
            expect.objectContaining({
              kind: "image",
              contentType: "image/png",
              messageId: original.ts,
              path: expect.any(String),
            }),
          ]);

          platformMessage = { ...original, text: "Saturday <@U1>" };
          const refreshed = await f.readSupplementalContext();
          expect(refreshed?.InboundHistory?.[0]?.body?.split("\n")[0]).toBe("Saturday <@U1> (U1)");
          expect(refreshed?.InboundHistory?.[0]?.body).toContain("Retained schedule");
          expect(refreshed?.InboundHistory?.[0]?.media).toEqual(entry?.media);

          platformMessage = { ...original, ...fileOnly };
          const refreshedFileOnly = await f.readSupplementalContext();
          expect(refreshedFileOnly?.InboundHistory?.[0]?.body).toContain(
            "[attached: schedule.pdf (application/pdf",
          );
          expect(refreshedFileOnly?.InboundHistory?.[0]?.body).not.toMatch(
            /Saturday|Retained schedule/,
          );
          expect(refreshedFileOnly?.InboundHistory?.[0]?.media).toEqual(entry?.media);
          expect(mediaFetchMock).toHaveBeenCalledOnce();
          expect(handleSlackMessage).not.toHaveBeenCalled();
          expect(enqueueRoutedSystemEvent).not.toHaveBeenCalled();
        },
      );
    },
  );

  it.each([
    ["warm", "preparation", false],
    ["warm", "supplemental context", false],
    ["warm", "supplemental context", true],
    ["initial", "supplemental context", false],
    ["forced DM", "supplemental context", false],
    ["forced DM filter", "supplemental context", false],
  ] as const)(
    "keeps page-one native edits for %s during %s (transient: %s)",
    async (kind, phase, failPage) => {
      const afterFilter = kind === "forced DM filter";
      const forcedDm = kind === "forced DM" || afterFilter;
      const f = fixture(3, "all");
      f.ctx.cfg.messages = { ackReactionScope: "off" };
      f.ctx.cfg.channels!.slack!.channels = { C1: { users: ["U1"], requireMention: true } };
      setRuntimeConfigSnapshot(f.ctx.cfg);
      const root = { ts: "30.000", user: "U1", text: "thread root" };
      const channelId = forcedDm ? "D1" : "C1";
      const channelType = forcedDm ? "im" : "channel";
      const question: Partial<SlackMessageEvent> = {
        channel: channelId,
        channel_type: channelType,
        ts: "40.000",
        thread_ts: root.ts,
        text: forcedDm ? "current request" : "<@B1> current request",
      };
      const original = {
        ts: "38.000",
        user: forcedDm ? "U1" : "U2",
        text: "Thursday",
        thread_ts: root.ts,
      };
      const later = { ts: "39.000", user: "U1", text: "other note" };
      const now = Date.now();
      if (kind !== "initial") {
        await f.seed(
          {
            sessionId: "warm-thread",
            updatedAt: now,
            lastInteractionAt: now,
            sessionStartedAt: 30_000,
          },
          forcedDm ? "agent:main:main" : `agent:main:slack:channel:c1:thread:${root.ts}`,
        );
      }
      if (afterFilter) {
        const target = {
          agentId: "main",
          sessionId: "warm-thread",
          sessionKey: "agent:main:main",
          storePath: f.storePath,
        };
        await appendSessionTranscriptMessageByIdentity({
          ...target,
          message: {
            role: "user",
            content: "Thursday",
            timestamp: now,
            __openclaw: {
              transport: { channel: "slack", messageId: original.ts, messageIds: [original.ts] },
            },
          },
        });
        await appendSessionTranscriptMessageByIdentity({
          ...target,
          message: { role: "assistant", content: "answered", stopReason: "stop", timestamp: now },
        });
      }
      const filtered = Promise.withResolvers<void>();
      const releaseFilter = Promise.withResolvers<void>();
      let holdFilter = false;
      const controller = new AbortController();
      let heldPage = Promise.withResolvers<ServerResponse>();
      let holdPage = phase === "preparation";
      await withServer(
        (request, response) => {
          void readRequestBody(request).then((body) => {
            const query = new URLSearchParams(body);
            if (
              request.url === "/api/conversations.replies" &&
              query.get("cursor") === "page-two"
            ) {
              if (holdPage) {
                heldPage.resolve(response);
              } else {
                response.writeHead(200, { "content-type": "application/json" });
                response.end(JSON.stringify({ ok: true, messages: [later] }));
              }
              return;
            }
            const page =
              query.get("limit") === "1"
                ? { messages: [root] }
                : {
                    messages:
                      failPage && holdPage
                        ? [{ ts: "37.000", user: "U3", text: "new partial row" }, original]
                        : [original],
                    response_metadata: { next_cursor: "page-two" },
                  };
            response.writeHead(200, { "content-type": "application/json" });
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
          const handleSlackMessage = vi.fn(async () => false);
          registerSlackMessageEvents({ ctx, handleSlackMessage });
          if (afterFilter) {
            const filterHistory = SessionTranscriptRuntime.filterAnsweredChannelHistory;
            vi.spyOn(SessionTranscriptRuntime, "filterAnsweredChannelHistory").mockImplementation(
              async (params) => {
                const remaining = await filterHistory(params);
                if (holdFilter) {
                  expect(remaining.map((entry) => entry.messageId)).not.toContain(original.ts);
                  filtered.resolve();
                  await releaseFilter.promise;
                }
                return remaining;
              },
            );
          }
          if (phase === "supplemental context") {
            const initial = await f.prepare(
              question,
              {
                abortSignal: controller.signal,
                source: forcedDm ? "message" : "app_mention",
              },
              ctx,
            );
            if (kind === "warm") {
              expect(initial?.InboundHistory?.map((entry) => entry.body)).toEqual([
                "Thursday",
                "other note",
              ]);
            } else {
              expect(initial?.ThreadHistoryBody).toContain("Thursday");
              expect(initial?.ThreadHistoryBody).toContain("other note");
            }
            if (forcedDm) {
              expect(initial).toMatchObject({
                ChatType: "direct",
                SessionKey: "agent:main:main",
                TransportThreadId: root.ts,
              });
            }
            if (afterFilter) {
              expect(
                initial?.ThreadHistoryBodyForReusedSession?.body ?? initial?.ThreadHistoryBody,
              ).not.toContain("Thursday");
            }
            holdPage = true;
          }
          holdFilter = afterFilter;
          const editHistory = () =>
            channelEvents(app)({
              type: "message",
              subtype: "message_changed",
              channel: channelId,
              channel_type: channelType,
              message: { ...original, text: "Friday" },
              event_ts: "41.000",
            });
          const reading =
            phase === "preparation"
              ? f.prepare(
                  question,
                  {
                    abortSignal: controller.signal,
                    source: forcedDm ? "message" : "app_mention",
                  },
                  ctx,
                )
              : f.readSupplementalContext();
          let pageTwo: ServerResponse | undefined;
          try {
            pageTwo = await Promise.race([
              heldPage.promise,
              Promise.resolve(reading).then(() => {
                throw new Error("Slack history completed before requesting page two");
              }),
            ]);
            vi.mocked(enqueueRoutedSystemEvent).mockClear();
            if (!afterFilter) {
              await editHistory();
            }
          } finally {
            pageTwo?.writeHead(failPage ? 503 : 200, { "content-type": "application/json" });
            pageTwo?.end(
              JSON.stringify(
                failPage
                  ? { ok: false, error: "service_unavailable" }
                  : { ok: true, messages: [later] },
              ),
            );
            if (afterFilter) {
              try {
                await Promise.race([
                  filtered.promise,
                  Promise.resolve(reading).then(() => {
                    throw new Error("Slack history completed before answer filtering");
                  }),
                ]);
                await editHistory();
              } finally {
                releaseFilter.resolve();
              }
            }
            await reading;
          }

          const payload = await reading;
          if (kind === "warm") {
            expect(payload?.InboundHistory?.map((entry) => [entry.messageId, entry.body])).toEqual([
              [original.ts, "Friday"],
              [later.ts, "other note"],
            ]);
            expect(payload?.ThreadStarterBody).toBe("thread root");
          } else {
            const body = payload?.ThreadHistoryBody;
            assert(body);
            expect(body).toContain("Friday");
            expect(body).not.toContain("Thursday");
            expect(body.indexOf(`[slack message id: ${original.ts}`)).toBeGreaterThanOrEqual(0);
            expect(body.indexOf(`[slack message id: ${later.ts}`)).toBeGreaterThan(
              body.indexOf(`[slack message id: ${original.ts}`),
            );
          }
          if (afterFilter) {
            const effectiveHistory =
              payload?.ThreadHistoryBodyForReusedSession?.body ?? payload?.ThreadHistoryBody;
            expect(effectiveHistory).toContain("Friday");
            expect(effectiveHistory).not.toContain("Thursday");
          }
          if (phase === "preparation") {
            expect(payload).toMatchObject({
              RawBody: expect.stringContaining("current request"),
              Body: expect.not.stringContaining("Thursday"),
            });
          }
          const names = vi.spyOn(ctx, "resolveUserName");
          const lateEdit = (event_ts: string) =>
            channelEvents(app)({
              type: "message",
              subtype: "message_changed",
              channel: channelId,
              channel_type: channelType,
              message: { ...original, text: "ignored <@U9>" },
              event_ts,
            });
          await lateEdit("42.000");
          expect(names.mock.calls.some(([id]) => id === "U9")).toBe(false);
          if (phase === "supplemental context" && !failPage && !forcedDm) {
            heldPage = Promise.withResolvers<ServerResponse>();
            const cancellation = new Error("history read cancelled");
            const cancelling = f.readSupplementalContext();
            const rejected = expect(Promise.resolve(cancelling)).rejects.toBe(cancellation);
            const pendingPage = await Promise.race([
              heldPage.promise,
              Promise.resolve(cancelling).then(() => {
                throw new Error("Slack history completed before cancellation page two");
              }),
            ]);
            try {
              controller.abort(cancellation);
              await lateEdit("43.000");
              expect(names.mock.calls.some(([id]) => id === "U9")).toBe(false);
            } finally {
              pendingPage.writeHead(200, { "content-type": "application/json" });
              pendingPage.end(JSON.stringify({ ok: true, messages: [later] }));
              await rejected;
            }
          }
          expect(handleSlackMessage).not.toHaveBeenCalled();
          if (!forcedDm) {
            expect(enqueueRoutedSystemEvent).not.toHaveBeenCalled();
          }
        },
      );
    },
  );
});
