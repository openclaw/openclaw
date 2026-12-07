// A turn that answers a LINE event through the agent's message tool (the Codex
// harness default) must spend the event's free reply token, as the inbound reply
// path does, instead of a push billed against the account's monthly quota.
import { json } from "node:stream/consumers";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterAll, aroundEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig, ReplyPayload } from "../api.js";
import { lineConfig } from "./channel-account.test-support.js";

type LineBotOptions = Parameters<typeof import("./bot.js").createLineBot>[0];
type RecordedRequest = {
  path: string;
  body: { to?: string; replyToken?: string; messages: Array<{ type: string; text?: string }> };
};
type Turn = {
  route: { sessionKey: string };
  ctxPayload: { From: string; MessageSid: string };
  delivery: { deliver: (payload: ReplyPayload, info: { kind: "final" }) => Promise<unknown> };
};

const { createLineBotMock } = vi.hoisted(() => ({
  createLineBotMock: vi.fn((_options: LineBotOptions) => ({
    account: { accountId: "default" },
    handleWebhook: vi.fn(),
    stop: vi.fn(async () => {}),
  })),
}));

vi.mock("./bot.js", () => ({ createLineBot: createLineBotMock }));

vi.mock("openclaw/plugin-sdk/runtime-env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/runtime-env")>()),
  danger: (value: unknown) => String(value),
  logVerbose: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/webhook-ingress", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/webhook-ingress")>()),
  registerWebhookTargetWithPluginRoute: (params: { target: unknown }) => ({
    target: params.target,
    unregister: () => {},
  }),
}));

// mock-isolation: Use the synthetic token without reading stored credentials.
vi.mock("./channel-access-token.js", () => ({
  resolveLineChannelAccessToken: vi.fn(() => "line-loopback-proof-token"),
}));

vi.mock("openclaw/plugin-sdk/channel-activity-runtime", () => ({
  recordChannelActivity: vi.fn(),
}));

// mock-isolation: Route transport to the owned loopback server without external DNS.
vi.mock("openclaw/plugin-sdk/ssrf-runtime", () => ({
  resolvePinnedHostnameWithPolicy: vi.fn(async () => ({
    hostname: "api.line.me",
    addresses: ["127.0.0.1"],
  })),
}));

const { monitorLineProvider } = await import("./monitor.js");
const { lineOutboundAdapter } = await import("./outbound.js");
const { setLineRuntime } = await import("./runtime.js");
const { chunkMarkdownText } = await import("openclaw/plugin-sdk/reply-runtime");
const { isChannelPartialDeliveryError } = await import("openclaw/plugin-sdk/channel-inbound");

const USER = "Ureplytokenproof0000000000000001";
const SESSION = "agent:main:line:default:direct:ureplytokenproof0000000000000001";
const cfg: OpenClawConfig = lineConfig({});

let requests: RecordedRequest[];
/** How the loopback LINE API answers a reply request, when not with a normal receipt. */
let replyAnswer: { status: number; body: string } | undefined;
let loopbackOrigin: string;

aroundEach(async (runTest) => {
  await withServer(
    (request, response) => {
      void (async () => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const body = (await json(request)) as RecordedRequest["body"];
        requests.push({ path: url.pathname, body });
        const respond = (status: number, data: unknown) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify(data));
        };
        if (url.pathname === "/v2/bot/message/reply" && replyAnswer) {
          response.writeHead(replyAnswer.status, { "content-type": "application/json" });
          response.end(replyAnswer.body);
          return;
        }
        if (url.pathname === "/v2/bot/message/push" || url.pathname === "/v2/bot/message/reply") {
          respond(200, {
            sentMessages: body.messages.map((_, i) => ({ id: `${requests.length}-${i}` })),
          });
          return;
        }
        respond(404, {});
      })().catch((error: unknown) => {
        response.writeHead(500);
        response.end(String(error));
      });
    },
    async (baseUrl) => {
      loopbackOrigin = baseUrl;
      await runTest();
    },
  );
});

beforeEach(() => {
  requests = [];
  replyAnswer = undefined;
  createLineBotMock.mockClear();
  const originalFetch = globalThis.fetch;
  const loopbackFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return url.hostname === "api.line.me"
      ? originalFetch(new URL(`${url.pathname}${url.search}`, loopbackOrigin).toString(), init)
      : originalFetch(input, init);
  };
  vi.stubGlobal("fetch", Object.assign(loopbackFetch, { mock: {} }));
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.doUnmock("./bot.js");
  vi.doUnmock("openclaw/plugin-sdk/runtime-env");
  vi.doUnmock("openclaw/plugin-sdk/webhook-ingress");
  vi.doUnmock("./channel-access-token.js");
  vi.doUnmock("openclaw/plugin-sdk/channel-activity-runtime");
  vi.doUnmock("openclaw/plugin-sdk/ssrf-runtime");
  vi.resetModules();
});

/** The message tool's send for the turn, as core hands it to the LINE outbound adapter. */
function messageToolSend(
  turn: Turn,
  text: string,
  { sessionKey = turn.route.sessionKey, to = turn.ctxPayload.From } = {},
) {
  return lineOutboundAdapter.sendPayload!({
    cfg,
    to,
    text,
    payload: { text },
    accountId: "default",
    sessionKey,
  });
}

type Play = (turn: Turn) => Promise<void>;

/** Starts the LINE monitor and returns a function that delivers one inbound event to it. */
async function startMonitor() {
  const plays = new Map<string, Play>();
  setLineRuntime({
    channel: {
      text: { chunkMarkdownText, resolveTextChunkLimit: () => 5000 },
      inbound: {
        run: async (runParams: { adapter: { resolveTurn: () => Turn } }) => {
          const turn = runParams.adapter.resolveTurn();
          await plays.get(turn.ctxPayload.MessageSid)?.(turn);
          return { dispatched: false };
        },
      },
    },
  } as unknown as Parameters<typeof setLineRuntime>[0]);
  const monitor = await monitorLineProvider({
    channelAccessToken: "token",
    channelSecret: "secret", // pragma: allowlist secret
    config: cfg,
    runtime: {} as RuntimeEnv,
  });
  const onMessage = createLineBotMock.mock.calls.at(-1)?.[0]?.onMessage;
  if (!onMessage) {
    throw new Error("expected the LINE bot to receive an inbound message handler");
  }
  const deliver = (messageSid: string, replyToken: string | undefined, play: Play) => {
    plays.set(messageSid, play);
    return onMessage(
      {
        ctxPayload: { From: `line:${USER}`, MessageSid: messageSid, RawBody: "hi" },
        replyToken,
        route: { accountId: "default", agentId: "main", sessionKey: SESSION },
        isGroup: false,
        accountId: "default",
        turn: { record: {} },
      } as unknown as Parameters<typeof onMessage>[0],
      { cfg } as Parameters<typeof onMessage>[1],
    );
  };
  return { deliver, stop: () => monitor.stop() };
}

/** Runs one inbound LINE event whose turn is played by `play`. */
async function runEvent(replyToken: string | undefined, play: Play) {
  const monitor = await startMonitor();
  try {
    await monitor.deliver("m1", replyToken, play);
  } finally {
    await monitor.stop();
  }
}

const sent = () =>
  requests.map((request) => ({
    path: request.path,
    replyToken: request.body.replyToken,
    to: request.body.to,
    text: request.body.messages.map((message) => message.text).join(" "),
  }));

describe("a message-tool answer to a LINE event", () => {
  it("spends the event's reply token, once, before any push", async () => {
    await runEvent("rt-proof-1", async (turn) => {
      await messageToolSend(turn, "the answer");
      await messageToolSend(turn, "a follow-up");
      // A final the inbound path delivers later in the same turn finds the token spent.
      await turn.delivery.deliver({ text: "the calm line" }, { kind: "final" });
    });

    expect(sent()).toEqual([
      {
        path: "/v2/bot/message/reply",
        replyToken: "rt-proof-1",
        to: undefined,
        text: "the answer",
      },
      { path: "/v2/bot/message/push", replyToken: undefined, to: USER, text: "a follow-up" },
      { path: "/v2/bot/message/push", replyToken: undefined, to: USER, text: "the calm line" },
    ]);
  });

  it("pushes once when LINE refuses an expired reply token", async () => {
    replyAnswer = { status: 400, body: '{"message":"Invalid reply token"}' };
    await runEvent("rt-proof-expired", async (turn) => {
      await messageToolSend(turn, "the answer");
    });

    expect(sent()).toEqual([
      {
        path: "/v2/bot/message/reply",
        replyToken: "rt-proof-expired",
        to: undefined,
        text: "the answer",
      },
      { path: "/v2/bot/message/push", replyToken: undefined, to: USER, text: "the answer" },
    ]);
  });

  it("never pushes after LINE accepts a reply whose receipt cannot be read", async () => {
    replyAnswer = { status: 200, body: "accepted, but not JSON" };
    let failure: unknown;
    await runEvent("rt-proof-accepted", async (turn) => {
      failure = await messageToolSend(turn, "the answer").catch((error: unknown) => error);
    });

    // The send reports partial delivery, so nothing replays the visible answer.
    expect(isChannelPartialDeliveryError(failure)).toBe(true);
    expect(sent().map((request) => request.path)).toEqual(["/v2/bot/message/reply"]);
  });

  it("leaves the token to its own turn: other sessions, other chats and later sends push", async () => {
    let finished: Turn | undefined;
    await runEvent("rt-proof-2", async (turn) => {
      // A send produced by another session (a cron or hook delivering to this chat).
      await messageToolSend(turn, "from elsewhere", { sessionKey: "agent:main:cron:job-1" });
      // A send from this session to another chat.
      await messageToolSend(turn, "to another chat", {
        to: "line:Uotherchat00000000000000000000001",
      });
      finished = turn;
    });
    // The turn has ended, so its event can no longer be answered with the token.
    await messageToolSend(finished!, "after the turn");

    expect(sent().map((request) => request.path)).toEqual([
      "/v2/bot/message/push",
      "/v2/bot/message/push",
      "/v2/bot/message/push",
    ]);
  });

  it("answers interleaved events in one chat with their own tokens", async () => {
    const monitor = await startMonitor();
    let releaseFirst!: () => void;
    const firstMayAnswer = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    try {
      // A second message arrives while the first turn is still running.
      const first = monitor.deliver("m-first", "rt-first", async (turn) => {
        await firstMayAnswer;
        await messageToolSend(turn, "answer one");
      });
      const second = monitor.deliver("m-second", "rt-second", async (turn) => {
        releaseFirst();
        await first;
        await messageToolSend(turn, "answer two");
      });
      await Promise.all([first, second]);
    } finally {
      await monitor.stop();
    }

    expect(sent()).toEqual([
      { path: "/v2/bot/message/reply", replyToken: "rt-first", to: undefined, text: "answer one" },
      { path: "/v2/bot/message/reply", replyToken: "rt-second", to: undefined, text: "answer two" },
    ]);
  });
});
