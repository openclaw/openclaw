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

// mock-isolation: Deliver events straight to the monitor without a webhook spool.
vi.mock("./bot.js", () => ({ createLineBot: createLineBotMock }));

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

// mock-isolation: Route transport to the owned loopback server without external DNS.
vi.mock("openclaw/plugin-sdk/ssrf-runtime", () => ({
  resolvePinnedHostnameWithPolicy: vi.fn(async () => ({
    hostname: "api.line.me",
    addresses: ["127.0.0.1"],
  })),
}));

const { monitorLineProvider } = await import("./monitor.js");
const { lineOutboundAdapter } = await import("./outbound.js");
const { lineMessageActions } = await import("./rich-messages.js");
const { setLineRuntime } = await import("./runtime.js");
const { chunkText } = await import("openclaw/plugin-sdk/reply-runtime");
const { isChannelPartialDeliveryError } = await import("openclaw/plugin-sdk/channel-inbound");

const USER = "Ureplytokenproof0000000000000001";
const SESSION = "agent:main:line:default:direct:ureplytokenproof0000000000000001";
const cfg: OpenClawConfig = lineConfig({});

let requests: RecordedRequest[];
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
  vi.doUnmock("openclaw/plugin-sdk/webhook-ingress");
  vi.doUnmock("./channel-access-token.js");
  vi.doUnmock("openclaw/plugin-sdk/ssrf-runtime");
  vi.resetModules();
});

async function messageToolSend(turn: Turn | undefined, text: string, to = `line:${USER}`) {
  const payload = await lineMessageActions.prepareSendPayload!({
    ctx: {
      channel: "line",
      action: "send",
      cfg,
      params: {},
      ...(turn ? { toolContext: { currentMessageId: turn.ctxPayload.MessageSid } } : {}),
    },
    to,
    payload: { text },
  });
  return await lineOutboundAdapter.sendPayload!({
    cfg,
    to,
    text,
    payload: payload!,
    accountId: "default",
  });
}

type Play = (turn: Turn) => Promise<void>;

async function startMonitor() {
  const plays = new Map<string, Play>();
  setLineRuntime({
    channel: {
      text: { chunkText, resolveTextChunkLimit: () => 5000 },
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

async function runEvent(replyToken: string | undefined, play: Play) {
  const monitor = await startMonitor();
  try {
    await monitor.deliver("m1", replyToken, play);
  } finally {
    await monitor.stop();
  }
}

const sent = () =>
  requests.map(({ path, body }) => [
    path.split("/").at(-1),
    body.replyToken ?? body.to,
    body.messages.map((message) => message.text).join(" "),
  ]);

describe("a message-tool answer to a LINE event", () => {
  it("spends the event's reply token once, before any push", async () => {
    await runEvent("rt-1", async (turn) => {
      await messageToolSend(turn, "the answer");
      await messageToolSend(turn, "a follow-up");
      await turn.delivery.deliver({ text: "the final" }, { kind: "final" });
    });

    expect(sent()).toEqual([
      ["reply", "rt-1", "the answer"],
      ["push", USER, "a follow-up"],
      ["push", USER, "the final"],
    ]);
  });

  it("leaves the next event's token alone when one turn sends repeatedly", async () => {
    const monitor = await startMonitor();
    try {
      await monitor.deliver("m-first", "rt-first", async (first) => {
        await monitor.deliver("m-second", "rt-second", async (second) => {
          await messageToolSend(first, "first, part one");
          await messageToolSend(first, "first, part two");
          await messageToolSend(first, "first, part three");
          await messageToolSend(second, "second");
        });
      });
    } finally {
      await monitor.stop();
    }

    expect(sent()).toEqual([
      ["reply", "rt-first", "first, part one"],
      ["push", USER, "first, part two"],
      ["push", USER, "first, part three"],
      ["reply", "rt-second", "second"],
    ]);
  });

  it("pushes the answer when LINE refuses an expired reply token", async () => {
    replyAnswer = { status: 400, body: '{"message":"Invalid reply token"}' };
    await runEvent("rt-expired", async (turn) => {
      await messageToolSend(turn, "the answer");
    });

    expect(sent()).toEqual([
      ["reply", "rt-expired", "the answer"],
      ["push", USER, "the answer"],
    ]);
  });

  it.each([
    ["accepted without a readable receipt", { status: 200, body: "not JSON" }, true],
    ["left unclear by a server error", { status: 500, body: "{}" }, false],
  ])("never pushes a reply %s", async (_name, answer, partial) => {
    replyAnswer = answer;
    let failure: unknown;
    await runEvent("rt-unclear", async (turn) => {
      failure = await messageToolSend(turn, "the answer").catch((error: unknown) => error);
    });

    expect(failure).toBeInstanceOf(Error);
    expect(isChannelPartialDeliveryError(failure)).toBe(partial);
    expect(sent()).toEqual([["reply", "rt-unclear", "the answer"]]);
  });

  it("pushes to another chat and without an inbound event, keeping the token for the answer", async () => {
    await runEvent("rt-kept", async (turn) => {
      await messageToolSend(turn, "elsewhere", "line:Uotherchat00000000000000000000001");
      await messageToolSend(undefined, "no event");
      await turn.delivery.deliver({ text: "the answer" }, { kind: "final" });
    });

    expect(sent()).toEqual([
      ["push", "Uotherchat00000000000000000000001", "elsewhere"],
      ["push", USER, "no event"],
      ["reply", "rt-kept", "the answer"],
    ]);
  });
});
