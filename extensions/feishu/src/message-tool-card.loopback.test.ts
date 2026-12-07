import type { IncomingMessage, ServerResponse } from "node:http";
// A Feishu turn that answers through the agent's message tool (the Codex harness
// always does, and so does every `visibleReplies: "message_tool"` route) must
// render the answer into the turn's CardKit streaming card — create the card
// entity, send it as an interactive message, write the text — the way the reply
// dispatcher renders a dispatched final, instead of posting a plain `post`
// message that never shows the documented streaming-card experience.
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

/** The turn's reply dispatcher, wired the way bot.ts wires an inbound DM turn. */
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
    turnCardPeerTarget: `user:${PEER}`,
    ...overrides,
  });
}

/** The message tool's `send` action for the turn, through the real action handler. */
function messageToolSend(
  cfg: ClawdbotConfig,
  params: { text: string; to?: string; sessionKey?: string },
) {
  return feishuPlugin.actions!.handleAction!({
    channel: "feishu",
    cfg,
    action: "send",
    params: { to: params.to ?? `user:${PEER}`, text: params.text },
    sessionKey: params.sessionKey ?? SESSION,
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
        await messageToolSend(cfg, { text: "你好！今天是 2026 年 12 月 7 日，星期一。" }),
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
      await messageToolSend(cfg, { text: "第一段回答" });
      await messageToolSend(cfg, { text: "第二段回答" });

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

  it("answers a group turn's message-tool send with the group's card", async () => {
    await withFeishuTurn(async ({ requests, cfg, createTurn }) => {
      const turn = createTurn(cfg, {
        chatId: GROUP_CHAT,
        sendTarget: `chat:${GROUP_CHAT}`,
        sessionKey: GROUP_SESSION,
        turnCardPeerTarget: undefined,
      });
      await messageToolSend(cfg, {
        text: "群里的回答",
        to: `chat:${GROUP_CHAT}`,
        sessionKey: GROUP_SESSION,
      });

      expect(cardCreates(requests)).toHaveLength(1);
      expect(posts(requests)).toHaveLength(0);
      expect(cardWrites(requests).at(-1)?.cardText).toContain("群里的回答");

      await turn.dispatcherOptions.onIdle?.();
    });
  });

  it("leaves the card to its own turn: other sessions, other chats and later sends post", async () => {
    await withFeishuTurn(async ({ requests, cfg, createTurn }) => {
      const turn = createTurn(cfg);

      // A send produced by another session (a cron job or hook) to this chat.
      await messageToolSend(cfg, { text: "来自别的会话", sessionKey: OTHER_SESSION });
      // A send from this session to another chat.
      await messageToolSend(cfg, { text: "发到别的聊天", to: `chat:${OTHER_CHAT}` });
      expect(posts(requests)).toHaveLength(2);
      expect(cardCreates(requests)).toHaveLength(0);

      // The turn's own send still renders into its card.
      await messageToolSend(cfg, { text: "本 turn 的回答" });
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
