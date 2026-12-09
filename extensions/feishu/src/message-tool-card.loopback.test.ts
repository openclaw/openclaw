import type { IncomingMessage, ServerResponse } from "node:http";
// A Feishu turn that answers through the agent's message tool (the Codex harness
// always does, and so does every `visibleReplies: "message_tool"` route) must
// render the answer into the turn's CardKit streaming card — create the card
// entity, send it as an interactive message, write the text — the way the reply
// dispatcher renders a dispatched final, instead of posting a plain `post`
// message that never shows the documented streaming-card experience.
// A send only claims the card when it lands where the card lands: core's
// implicit answer to the turn's own message, or an explicit send whose reply
// target and thread mode equal the card's. Everything else — a thread reply to
// another message, an explicit replyTo, a top-level opt-out — keeps its
// requested target.
import { buffer as consumeBuffer } from "node:stream/consumers";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { beforeEach, describe, expect, it } from "vitest";
import { feishuPlugin } from "../channel-plugin-api.js";
import type { ClawdbotConfig } from "../runtime-api.js";
import { streamingStartBackoffUntilByAccount } from "./reply-dispatcher-state.js";
import { createFeishuReplyDispatcher } from "./reply-dispatcher.js";
import { installReplyRuntime } from "./reply-dispatcher.test-support.js";

const SESSION = "agent:main:feishu:default:direct:ou_peer";
const OTHER_SESSION = "agent:main:cron:daily-job";
const GROUP_SESSION = "agent:main:feishu:default:group:oc_group_chat";
const DM_CHAT = "oc_dm_chat";
const GROUP_CHAT = "oc_group_chat";
const OTHER_CHAT = "oc_other_chat";
const PEER = "ou_peer";
// The inbound message each turn answers, the way bot.ts wires a real turn.
const DM_INBOUND = "om_dm_inbound";
const GROUP_INBOUND = "om_group_inbound";
const OTHER_MESSAGE = "om_other";
const OTHER_THREAD = "om_other_thread";

const authPath = "/open-apis/auth/v3/tenant_access_token/internal";
const cardCreatePath = "/open-apis/cardkit/v1/cards";
const messagePath = "/open-apis/im/v1/messages";

type RecordedRequest = {
  method: string;
  path: string;
  msgType?: string;
  receiveId?: string;
  /** Markdown content of a CardKit element write. */
  cardText?: string;
  /** Message id the fake API returned for an im/v1/messages send or reply. */
  platformMessageId?: string;
};

type Turn = ReturnType<typeof createFeishuReplyDispatcher>;

/** Core's implicit answer anchor: the default `replyToMode: "all"` send. */
const implicitReplyTo = (messageId: string) =>
  ({ replyToId: messageId, source: "implicit", mode: "all" }) as const;

function feishuApiHandler(requests: RecordedRequest[]) {
  return (request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const raw = (await consumeBuffer(request)).toString("utf8");
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const text = (value: unknown) => (typeof value === "string" ? value : undefined);
      const record: RecordedRequest = {
        method: request.method ?? "GET",
        path,
        msgType: text(body.msg_type),
        receiveId: text(body.receive_id),
      };
      if (path.includes("/elements/content")) {
        record.cardText = text(body.content);
      }
      requests.push(record);

      const sendJson = (status: number, payload: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      const ok = (data?: unknown) =>
        sendJson(200, { code: 0, msg: "success", ...(data === undefined ? {} : { data }) });

      if (path === authPath) {
        return sendJson(200, {
          code: 0,
          msg: "ok",
          tenant_access_token: "{{SECRET_1x5672z4}}", // pragma: allowlist secret
          expire: 7200,
        });
      }
      if (path === cardCreatePath && record.method === "POST") {
        return ok({ card_id: `card_${requests.length}` });
      }
      if (
        path.startsWith(`${cardCreatePath}/`) &&
        (path.endsWith("/settings") || path.includes("/elements/"))
      ) {
        return ok();
      }
      if (path === messagePath || path.endsWith("/reply")) {
        record.platformMessageId = `om_msg_${requests.length}`;
        return ok({ message_id: record.platformMessageId });
      }
      if (record.method === "DELETE" && path.startsWith(`${messagePath}/`)) {
        return ok();
      }
      return sendJson(404, {
        code: 404,
        msg: `unexpected loopback request ${record.method} ${path}`,
      });
    })().catch((error: unknown) => {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: String(error) }));
    });
  };
}

function makeCfg(origin: string): ClawdbotConfig {
  return {
    channels: {
      feishu: {
        enabled: true,
        appId: "cli_loopback_card",
        appSecret: "loopback-placeholder", // pragma: allowlist secret
        domain: origin,
        renderMode: "auto",
        streaming: { mode: "partial" },
        typingIndicator: false,
        dmPolicy: "open",
        allowFrom: ["*"],
      },
    },
  } as ClawdbotConfig;
}

/**
 * The turn's reply dispatcher, wired the way bot.ts wires an inbound DM turn:
 * answering `om_dm_inbound`, with Feishu DM reply anchors stripped from visible
 * messages.
 */
function createTurnDispatcher(
  cfg: ClawdbotConfig,
  overrides: Partial<Parameters<typeof createFeishuReplyDispatcher>[0]> = {},
): Turn {
  return createFeishuReplyDispatcher({
    cfg,
    agentId: "main",
    runtime: { log: () => {}, error: () => {} } as never,
    chatId: DM_CHAT,
    sendTarget: `chat:${DM_CHAT}`,
    sessionKey: SESSION,
    replyToMessageId: DM_INBOUND,
    skipReplyToInMessages: true,
    turnCardPeerTarget: `user:${PEER}`,
    ...overrides,
  });
}

/** A group turn, wired the way bot.ts wires one: its card replies to the inbound message. */
function createGroupTurnDispatcher(cfg: ClawdbotConfig): Turn {
  return createTurnDispatcher(cfg, {
    chatId: GROUP_CHAT,
    sendTarget: `chat:${GROUP_CHAT}`,
    sessionKey: GROUP_SESSION,
    replyToMessageId: GROUP_INBOUND,
    skipReplyToInMessages: false,
    turnCardPeerTarget: undefined,
  });
}

/**
 * The message tool's send action for the turn, through the real action handler.
 * `reply` mirrors the reply facts core resolves for a message-tool send: an
 * implicit anchor to the turn's inbound message by default, an explicit
 * `replyTo` when the caller names one, and none for a top-level opt-out.
 */
function messageToolSend(
  cfg: ClawdbotConfig,
  params: {
    text: string;
    to?: string;
    sessionKey?: string;
    reply?: { replyToId: string; source: "explicit" | "implicit"; mode?: "first" | "all" };
    action?: "send" | "thread-reply";
    messageId?: string;
  },
) {
  return feishuPlugin.actions!.handleAction!({
    channel: "feishu",
    cfg,
    action: params.action ?? "send",
    params: {
      to: params.to ?? `user:${PEER}`,
      text: params.text,
      ...(params.messageId ? { messageId: params.messageId } : {}),
    },
    sessionKey: params.sessionKey ?? SESSION,
    ...(params.reply ? { reply: params.reply } : {}),
  });
}

function sendDetails(result: unknown): Record<string, unknown> {
  const envelope = result as {
    details?: Record<string, unknown>;
    result?: { details?: Record<string, unknown> };
  };
  const details = envelope.details ?? envelope.result?.details;
  if (!details) {
    throw new Error(`expected action details, got ${JSON.stringify(result)}`);
  }
  return details;
}

const cardCreates = (requests: RecordedRequest[]) =>
  requests.filter((r) => r.path === cardCreatePath && r.method === "POST");
const interactiveSends = (requests: RecordedRequest[]) =>
  requests.filter((r) => r.msgType === "interactive");
const posts = (requests: RecordedRequest[]) => requests.filter((r) => r.msgType === "post");
const cardWrites = (requests: RecordedRequest[]) =>
  requests.filter((r) => r.path.includes("/elements/content"));
const cardCloses = (requests: RecordedRequest[]) =>
  requests.filter((r) => r.method === "PATCH" && r.path.endsWith("/settings"));

async function withFeishuTurn(
  run: (ctx: {
    requests: RecordedRequest[];
    cfg: ClawdbotConfig;
    createTurn: (
      cfg: ClawdbotConfig,
      overrides?: Partial<Parameters<typeof createFeishuReplyDispatcher>[0]>,
    ) => Turn;
    createGroupTurn: (cfg: ClawdbotConfig) => Turn;
  }) => Promise<void>,
) {
  const requests: RecordedRequest[] = [];
  const turns: Turn[] = [];
  await withServer(feishuApiHandler(requests), async (origin) => {
    const restoreRuntime = installReplyRuntime();
    try {
      await run({
        requests,
        cfg: makeCfg(origin),
        createTurn: (cfg, overrides) => {
          const turn = createTurnDispatcher(cfg, overrides);
          turns.push(turn);
          return turn;
        },
        createGroupTurn: (cfg) => {
          const turn = createGroupTurnDispatcher(cfg);
          turns.push(turn);
          return turn;
        },
      });
    } finally {
      // End every turn even when an assertion aborts the test body, so a lent
      // card slot never leaks into the next test's session and chat.
      for (const turn of turns) {
        await turn.dispatcherOptions.onIdle?.();
      }
      restoreRuntime();
    }
  });
}

beforeEach(() => {
  streamingStartBackoffUntilByAccount.clear();
});

describe("a message-tool answer to a Feishu turn", () => {
  it("renders into the turn's streaming card instead of a plain post", async () => {
    await withFeishuTurn(async ({ requests, cfg, createTurn }) => {
      const turn = createTurn(cfg);
      const result = sendDetails(
        await messageToolSend(cfg, {
          text: "你好！今天是 2026 年 12 月 7 日，星期一。",
          reply: implicitReplyTo(DM_INBOUND),
        }),
      );

      // One CardKit streaming card carries the answer: create the card entity,
      // send it as an interactive message, write the text into the card.
      expect(cardCreates(requests)).toHaveLength(1);
      expect(interactiveSends(requests)).toHaveLength(1);
      expect(cardWrites(requests).at(-1)?.cardText).toContain("星期一");
      // The answer never goes out as a plain post.
      expect(posts(requests)).toHaveLength(0);
      // The send receipt names the card's message, the way a dispatched final does.
      expect(result).toMatchObject({
        ok: true,
        action: "send",
        messageId: interactiveSends(requests)[0]!.platformMessageId,
      });

      // Ending the turn closes the card with the answer inside it — no second
      // message and no "no visible content" fallback.
      await turn.dispatcherOptions.onIdle?.();
      expect(cardCloses(requests)).toHaveLength(1);
      expect(posts(requests)).toHaveLength(0);
      expect(interactiveSends(requests)).toHaveLength(1);
    });
  });

  it("keeps every message-tool answer of one turn in the same card", async () => {
    await withFeishuTurn(async ({ requests, cfg, createTurn }) => {
      const turn = createTurn(cfg);
      await messageToolSend(cfg, { text: "第一段回答", reply: implicitReplyTo(DM_INBOUND) });
      await messageToolSend(cfg, { text: "第二段回答", reply: implicitReplyTo(DM_INBOUND) });

      expect(cardCreates(requests)).toHaveLength(1);
      expect(interactiveSends(requests)).toHaveLength(1);
      expect(posts(requests)).toHaveLength(0);
      const lastWrite = cardWrites(requests).at(-1)?.cardText ?? "";
      expect(lastWrite).toContain("第一段回答");
      expect(lastWrite).toContain("第二段回答");

      await turn.dispatcherOptions.onIdle?.();
      expect(posts(requests)).toHaveLength(0);
    });
  });

  it("renders parallel message-tool answers of one turn without losing either", async () => {
    await withFeishuTurn(async ({ requests, cfg, createTurn }) => {
      const turn = createTurn(cfg);
      // Two answers of the same turn in flight at once: the second render must
      // append after the first commits, not overwrite it from a stale snapshot.
      await Promise.all([
        messageToolSend(cfg, { text: "并行的第一段", reply: implicitReplyTo(DM_INBOUND) }),
        messageToolSend(cfg, { text: "并行的第二段", reply: implicitReplyTo(DM_INBOUND) }),
      ]);

      expect(cardCreates(requests)).toHaveLength(1);
      expect(interactiveSends(requests)).toHaveLength(1);
      expect(posts(requests)).toHaveLength(0);
      const lastWrite = cardWrites(requests).at(-1)?.cardText ?? "";
      expect(lastWrite).toContain("并行的第一段");
      expect(lastWrite).toContain("并行的第二段");

      await turn.dispatcherOptions.onIdle?.();
      expect(posts(requests)).toHaveLength(0);
    });
  });

  it("renders a message-tool answer and the turn's final of the same text into one card", async () => {
    await withFeishuTurn(async ({ requests, cfg, createTurn }) => {
      const turn = createTurn(cfg);
      await messageToolSend(cfg, { text: "回答正文", reply: implicitReplyTo(DM_INBOUND) });
      // Core hands the dispatcher the same text as the turn's final: the answer
      // must stay in the one card, not fork a second post beside it.
      await turn.delivery.deliver({ text: "回答正文" }, { kind: "final" });
      await turn.dispatcherOptions.onIdle?.();

      expect(cardCreates(requests)).toHaveLength(1);
      expect(interactiveSends(requests)).toHaveLength(1);
      expect(posts(requests)).toHaveLength(0);
    });
  });

  it("answers a group turn's message-tool send with the group's card", async () => {
    await withFeishuTurn(async ({ requests, cfg, createGroupTurn }) => {
      const turn = createGroupTurn(cfg);
      await messageToolSend(cfg, {
        text: "群里的回答",
        to: `chat:${GROUP_CHAT}`,
        sessionKey: GROUP_SESSION,
        reply: implicitReplyTo(GROUP_INBOUND),
      });

      expect(cardCreates(requests)).toHaveLength(1);
      expect(posts(requests)).toHaveLength(0);
      expect(cardWrites(requests).at(-1)?.cardText).toContain("群里的回答");

      await turn.dispatcherOptions.onIdle?.();
    });
  });

  it("keeps a send's requested place: explicit replies, thread replies and top-level sends post beside the group turn's card", async () => {
    await withFeishuTurn(async ({ requests, cfg, createGroupTurn }) => {
      const turn = createGroupTurn(cfg);

      // An explicit replyTo to another message.
      await messageToolSend(cfg, {
        text: "显式回复另一条消息",
        to: `chat:${GROUP_CHAT}`,
        sessionKey: GROUP_SESSION,
        reply: { replyToId: OTHER_MESSAGE, source: "explicit" },
      });
      // A thread reply to another thread.
      await messageToolSend(cfg, {
        text: "回复另一个话题",
        to: `chat:${GROUP_CHAT}`,
        sessionKey: GROUP_SESSION,
        action: "thread-reply",
        messageId: OTHER_THREAD,
      });
      // A top-level opt-out with no reply anchor.
      await messageToolSend(cfg, {
        text: "顶层发送",
        to: `chat:${GROUP_CHAT}`,
        sessionKey: GROUP_SESSION,
      });

      // Every one of them keeps its requested target as an ordinary message.
      expect(posts(requests)).toHaveLength(3);
      expect(cardCreates(requests)).toHaveLength(0);

      // The turn's own implicit answer still renders into its card.
      await messageToolSend(cfg, {
        text: "本 turn 的回答",
        to: `chat:${GROUP_CHAT}`,
        sessionKey: GROUP_SESSION,
        reply: implicitReplyTo(GROUP_INBOUND),
      });
      expect(cardCreates(requests)).toHaveLength(1);
      expect(posts(requests)).toHaveLength(3);
      expect(cardWrites(requests).at(-1)?.cardText).toContain("本 turn 的回答");

      await turn.dispatcherOptions.onIdle?.();
    });
  });

  it("leaves the card to its own turn: other sessions, other chats and later sends post", async () => {
    await withFeishuTurn(async ({ requests, cfg, createTurn }) => {
      const turn = createTurn(cfg);

      // A send produced by another session (a cron job or hook) to this chat.
      await messageToolSend(cfg, {
        text: "来自别的会话",
        sessionKey: OTHER_SESSION,
        reply: implicitReplyTo(DM_INBOUND),
      });
      // A send from this session to another chat.
      await messageToolSend(cfg, { text: "发到别的聊天", to: `chat:${OTHER_CHAT}` });
      expect(posts(requests)).toHaveLength(2);
      expect(cardCreates(requests)).toHaveLength(0);

      // The turn's own send still renders into its card.
      await messageToolSend(cfg, { text: "本 turn 的回答", reply: implicitReplyTo(DM_INBOUND) });
      expect(cardCreates(requests)).toHaveLength(1);
      expect(posts(requests)).toHaveLength(2);

      // The turn has ended and its card is closed: later sends post again.
      await turn.dispatcherOptions.onIdle?.();
      await messageToolSend(cfg, { text: "turn 结束后的发送" });
      expect(posts(requests)).toHaveLength(3);
      expect(cardCreates(requests)).toHaveLength(1);
    });
  });
});
