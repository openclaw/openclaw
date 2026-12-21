import { once } from "node:events";
import * as http from "node:http";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tlonPlugin } from "./channel.js";
import { normalizeTlonChatPostId } from "./targets.js";
import { sendDm, sendClubMessage } from "./urbit/send.js";

const TEXT_LIMIT = 10_000;
const textSender = tlonPlugin.message?.send?.text;
if (!textSender) {
  throw new Error("expected preferred Tlon text sender");
}
const chats = [
  { chat: "DM", to: "~nec", root: "~nec/1.234" },
  { chat: "club", to: "club:0v1.abcde", root: "~zod/1.234" },
];
const targets = [
  { name: "DM", to: "~nec", threadId: undefined },
  { name: "legacy DM quote", to: "~nec", threadId: undefined, quote: { replyToId: "1234" } },
  {
    name: "legacy club quote",
    to: "club:0v1.abcde",
    threadId: undefined,
    quote: { replyToId: "1.234", replyToIdSource: "implicit" as const },
  },
  {
    name: "implicit DM quote",
    to: "~nec",
    threadId: undefined,
    quote: { replyToId: "~nec/1.234", replyToIdSource: "implicit" as const },
  },
  {
    name: "implicit club quote",
    to: "club:0v1.abcde",
    threadId: undefined,
    quote: { replyToId: "~zod/1.234" },
  },
  ...chats.map(({ chat, to, root }) => ({
    name: "explicit " + chat + " quote",
    to,
    threadId: root,
    quote: { threadId: root, replyToId: root, replyToIdSource: "explicit" as const },
  })),
  ...chats.flatMap(({ chat, to, root }) =>
    ["1234", root].map((replyToId) => ({
      name: "queued " + chat + " quote without a root " + replyToId,
      to,
      threadId: undefined,
      quote: { replyToId, replyToIdSource: "explicit" as const },
    })),
  ),
  ...(["implicit", undefined] as const).flatMap((replyToIdSource) =>
    chats.map(({ chat, to }) => ({
      name: chat + " root with " + (replyToIdSource ?? "unmarked") + " quote",
      to,
      threadId: "~zod/1.234",
      quote: { threadId: "~zod/1.234", replyToId: "~nec/5.678", replyToIdSource },
    })),
  ),
  { name: "DM reply", to: "~nec", threadId: "~nec/1.234" },
  { name: "club reply", to: "club:0v1.abcde", threadId: "~zod/1.234" },
  { name: "group", to: "chat/~nec/general", threadId: undefined },
  { name: "thread", to: "chat/~nec/general", threadId: "1700000000000" },
  { name: "routed thread", to: "chat/~nec/general", threadId: "1700000000000" },
  {
    name: "queued reply",
    to: "chat/~nec/general",
    threadId: "1700000000000",
    quote: { threadId: "1234", replyToId: "1700000000000" },
  },
  {
    name: "group quote overriding a malformed inherited root",
    to: "chat/~nec/general",
    threadId: "1700000000000",
    quote: { threadId: "1.23", replyToId: "1700000000000", replyToIdSource: "explicit" as const },
  },
];

function loopbackConfig(port: number) {
  return {
    channels: {
      tlon: {
        ship: "~zod",
        url: `http://127.0.0.1:${port}`,
        code: "mock-code",
        network: { dangerouslyAllowPrivateNetwork: true },
      },
    },
  };
}

function finishLogin(response: http.ServerResponse) {
  response.writeHead(200, { "set-cookie": "urbauth-~zod=mock-cookie" });
  response.end("ok");
}

type TlonPoke = {
  id: number;
  action: string;
  app?: string;
  mark?: string;
  json?: {
    ship?: string;
    diff?: {
      delta?: {
        add?: {
          memo?: { content?: unknown; author?: string };
        };
      };
    };
  };
};

function extractStoryText(content: unknown): string {
  const verses = Array.isArray(content) ? (content as unknown[]) : [];
  const parts: string[] = [];
  for (const verse of verses) {
    if (
      verse &&
      typeof verse === "object" &&
      "inline" in verse &&
      Array.isArray((verse as { inline?: unknown }).inline)
    ) {
      for (const item of (verse as { inline: unknown[] }).inline) {
        if (typeof item === "string") {
          parts.push(item);
        }
      }
    }
  }
  return parts.join("");
}

describe("tlon outbound loopback", () => {
  let server: http.Server | undefined;

  async function listenLoopback(handler: http.RequestListener): Promise<number> {
    server = http.createServer(handler);
    server.on("clientError", (_err, socket) => socket.destroy());
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected loopback server address");
    }
    return address.port;
  }

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server?.close((err) => (err ? reject(err) : resolve()));
        server?.closeAllConnections?.();
      });
      server = undefined;
    }
  });

  it.each(["login", "redirect", "dispatch refresh"] as const)(
    "stops requests when authority closes during %s",
    async (phase) => {
      const paused = createDeferred<http.ServerResponse | undefined>();
      const resume = createDeferred<void>();
      const laterRequests: string[] = [];
      const port = await listenLoopback((req, res) => {
        if (req.url === "/~/login") {
          if (phase !== "dispatch refresh") {
            paused.resolve(res);
          } else {
            finishLogin(res);
          }
        } else {
          laterRequests.push(req.url ?? "");
          res.writeHead(204);
          res.end();
        }
      });
      const controller = new AbortController();
      const revoked = new Error(`authority closed during ${phase}`);
      const onPlatformSendDispatch = vi.fn(async () => {
        if (phase === "dispatch refresh") {
          paused.resolve(undefined);
          await resume.promise;
        }
      });
      const result = textSender({
        cfg: loopbackConfig(port),
        to: "~nec",
        text: "cancelled message",
        assertDirectAdapterHandoff: () => controller.signal.throwIfAborted(),
        onPlatformSendDispatch,
      }).catch((error: unknown) => error);
      const response = await paused.promise;
      controller.abort(revoked);
      if (response) {
        if (phase === "redirect") {
          response.writeHead(302, { location: "/~/redirected-login" });
          response.end();
        } else {
          finishLogin(response);
        }
      }
      resume.resolve();

      expect(await result).toBe(revoked);
      expect(laterRequests).toEqual([]);
      expect(onPlatformSendDispatch).toHaveBeenCalledTimes(phase === "dispatch refresh" ? 1 : 0);
    },
  );

  it.each(targets)(
    "retains an accepted $name result after authority closes",
    async ({ name, to, threadId, quote }) => {
      const accepted = createDeferred<{ response: http.ServerResponse; payload: unknown }>();
      let pokeId: number;
      const port = await listenLoopback((req, res) => {
        if (req.url === "/~/login") {
          finishLogin(res);
          return;
        }
        if (req.method === "GET") {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(`data: ${JSON.stringify({ id: pokeId, response: "poke", ok: "ok" })}\n\n`);
          return;
        }
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk: string) => {
          body += chunk;
        });
        req.on("end", () => {
          const payload = JSON.parse(body) as TlonPoke[];
          if (payload[0]?.action === "poke") {
            pokeId = payload[0].id;
            accepted.resolve({ response: res, payload });
          } else {
            res.writeHead(204).end();
          }
        });
      });
      const controller = new AbortController();
      const onPlatformSendDispatch = vi.fn(async () => {});
      const cfg = loopbackConfig(port);
      const address =
        name === "routed thread"
          ? tlonPlugin.threading?.resolveReplyTransport?.({
              cfg,
              to,
              threadId: "1234",
              currentMessageId: "5678",
              replyToId: "1.700.000.000.000",
              replyToIsExplicit: true,
            })
          : { threadId };
      expect(address?.threadId).toBe(threadId);
      if (quote && "threadId" in quote && to === "chat/~nec/general") {
        const admitted = await tlonPlugin.message?.durableFinal?.admitDeferredDelivery?.({
          cfg,
          channel: "tlon",
          to,
          phase: "recovery",
          threadId: quote.threadId,
        });
        expect(admitted).toEqual({ status: "allowed" });
      }
      const result = textSender({
        cfg,
        to,
        ...(quote ?? address),
        text: "accepted message",
        assertDirectAdapterHandoff: () => controller.signal.throwIfAborted(),
        onPlatformSendDispatch,
      });
      const { response, payload } = await Promise.race([
        accepted.promise,
        result.then(() => {
          throw new Error("Delivery completed before a poke was accepted");
        }),
      ]);
      expect(onPlatformSendDispatch).toHaveBeenCalledTimes(1);
      const memo = { content: [{ inline: ["accepted message"] }], author: "~zod" };
      const writ = {
        id: threadId,
        delta: {
          reply: {
            id: expect.stringMatching(/^~zod\/[\d.]+$/u),
            meta: null,
            delta: { add: { "reply-essay": { ...memo, blob: null }, time: null } },
          },
        },
      };
      expect(payload).toMatchObject([
        to === "~nec" && threadId
          ? { app: "chat", mark: "chat-dm-action-2", json: { ship: "~nec", diff: writ } }
          : to.startsWith("club:") && threadId
            ? {
                app: "chat",
                mark: "chat-club-action-2",
                json: { id: "0v1.abcde", diff: { uid: "0v4", delta: { writ } } },
              }
            : to.startsWith("club:")
              ? {
                  app: "chat",
                  mark: "chat-club-action",
                  json: {
                    id: "0v1.abcde",
                    diff: { uid: "0v0", delta: { writ: { delta: { add: { memo } } } } },
                  },
                }
              : to === "~nec"
                ? {
                    app: "chat",
                    mark: "chat-dm-action",
                    json: { ship: "~nec", diff: { delta: { add: { memo } } } },
                  }
                : {
                    app: "channels",
                    mark: "channel-action-1",
                    json: {
                      channel: {
                        nest: "chat/~nec/general",
                        action: {
                          post: threadId
                            ? { reply: { id: "1.700.000.000.000", action: { add: memo } } }
                            : { add: memo },
                        },
                      },
                    },
                  },
      ]);
      controller.abort(new Error("authority closed after poke acceptance"));
      response.writeHead(204);
      response.end();

      const sent = await result;
      expect(sent.receipt.parts).toHaveLength(1);
      expect(sent.receipt.parts[0]?.kind).toBe("text");
      expect(sent.receipt.platformMessageIds).toEqual([sent.messageId]);
      expect(sent.receipt.threadId).toBe(threadId);
      expect(sent.receipt.replyToId).toBe(threadId);
    },
  );

  it.each(chats)(
    "rejects a conflicting explicit $chat quote permanently before login or upload",
    async ({ to, root }) => {
      const requests = vi.fn();
      const port = await listenLoopback((req, res) => {
        requests(req.url);
        res.writeHead(400);
        res.end();
      });
      const onPlatformSendDispatch = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
      const params = {
        cfg: loopbackConfig(port),
        to,
        threadId: root,
        replyToId: "~nec/5.678",
        replyToIdSource: "explicit" as const,
        text: "Conflict",
        onPlatformSendDispatch,
      };
      const mediaSender = tlonPlugin.message?.send?.media;
      if (!mediaSender) {
        throw new Error("expected preferred Tlon media sender");
      }
      for (const send of [
        () => textSender!(params),
        () => mediaSender({ ...params, mediaUrl: `http://127.0.0.1:${port}/attachment.png` }),
      ]) {
        const result = send();
        await expect(result).rejects.toBeInstanceOf(PlatformMessageNotDispatchedError);
        await expect(result).rejects.toMatchObject({
          retryable: false,
          message: expect.stringContaining("one Tlon root post ID"),
          cause: expect.any(Error),
        });
      }
      expect(onPlatformSendDispatch).not.toHaveBeenCalled();
      expect(requests).not.toHaveBeenCalled();
    },
  );

  it.each([
    { to: "chat/~nec/general", threadId: "1.700.000", replyToId: "1.23" },
    { to: "chat/~nec/general", threadId: "bad" },
    { to: "chat/~nec/general", threadId: "1.23", replyToId: "1.23" },
    { to: "~nec", threadId: "~nec/1.23", replyToId: "~nec/1.23" },
    { to: "club:0v1.abcde", threadId: "~nec/1.23", replyToId: "~nec/1.23" },
    { to: "~nec", threadId: "~zod/1.234", replyToId: "1234", replyToIdSource: "explicit" as const },
    {
      to: "club:0v1.abcde",
      threadId: "~zod/1.234",
      replyToId: "1234",
      replyToIdSource: "explicit" as const,
    },
    { to: "~nec", threadId: "1700000" },
    { to: "~nec", threadId: "~bus/1.234" },
    {
      to: "~nec",
      threadId: "~zod/1.234",
      replyToId: "~nec/1.234",
      replyToIdSource: "explicit" as const,
    },
    {
      to: "club:0v1.abcde",
      threadId: "~zod/1.234",
      replyToId: "~nec/1.234",
      replyToIdSource: "explicit" as const,
    },
    { to: "~nec", threadId: "~nec/1.234/more" },
    { to: "club:0v1.abcde", threadId: "1700000" },
  ])("refuses an invalid thread before login ($to)", async (target) => {
    const requests = vi.fn();
    const port = await listenLoopback((req, res) => {
      requests(req.url);
      res.writeHead(400);
      res.end();
    });
    const result = textSender!({ cfg: loopbackConfig(port), ...target, text: "Invalid" });
    await expect(result).rejects.toThrow(/Tlon/);
    await expect(result).rejects.toMatchObject({ retryable: false });
    expect(requests).not.toHaveBeenCalled();
  });

  it("checks chat parent IDs on direct Tlon writes before a poke", async () => {
    const poke = vi.fn().mockResolvedValue(undefined);
    const params = { api: { poke }, fromShip: "~zod", text: "hello" };
    for (const parentId of ["", "~nec/0", "~bus/1.234"]) {
      await expect(sendDm({ ...params, toShip: "~nec", parentId })).rejects.toThrow(/Tlon/);
    }
    await expect(
      sendClubMessage({ ...params, clubId: "0v1.abcde", parentId: "1234" }),
    ).rejects.toThrow(/Tlon/);
    expect(poke).not.toHaveBeenCalled();
    const sent = await sendDm({ ...params, toShip: "~nec", parentId: "~nec/1234" });
    expect(poke).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        mark: "chat-dm-action-2",
        json: expect.objectContaining({
          ship: "~nec",
          diff: expect.objectContaining({ id: "~nec/1.234" }),
        }),
      }),
    );
    expect(sent.receipt).toMatchObject({ threadId: "~nec/1.234", replyToId: "~nec/1.234" });
  });

  it("requires a scalar Tlon chat identity", () => {
    expect(normalizeTlonChatPostId(["~nec/1234"])).toBeUndefined();
  });

  it("delivers each chunked unit as a bounded independent poke the urbit transport accepts", async () => {
    const pokes: TlonPoke[] = [];
    const acknowledgements = new Map<string, number>();
    const rejectedOversized: Array<{ length: number }> = [];
    let loginCount = 0;
    const port = await listenLoopback((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/~/login") {
        loginCount += 1;
        res.writeHead(200, {
          "Content-Type": "text/plain",
          "set-cookie": "urbauth-~zod=mock-cookie",
        });
        res.end("ok");
        return;
      }
      if (req.method === "PUT" && url.pathname.startsWith("/~/channel/")) {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk: string) => {
          body += chunk;
        });
        req.on("end", () => {
          const received = JSON.parse(body) as TlonPoke[];
          if (received[0]?.action === "delete") {
            res.writeHead(204).end();
            return;
          }
          pokes.push(...received);
          acknowledgements.set(url.pathname, received[0]!.id);
          const oversized = received.some(
            (poke) =>
              extractStoryText(poke.json?.diff?.delta?.add?.memo?.content).length > TEXT_LIMIT,
          );
          if (oversized) {
            rejectedOversized.push({ length: received.length });
            res.writeHead(413, { "Content-Type": "text/plain" });
            res.end("memo too long");
            return;
          }
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("ok");
        });
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({
            id: acknowledgements.get(url.pathname),
            response: "poke",
            ok: "ok",
          })}\n\n`,
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
    });

    const cfg = loopbackConfig(port);

    const outbound = tlonPlugin.outbound;
    if (!outbound) {
      throw new Error("expected tlon plugin to declare an outbound adapter");
    }
    const chunker = outbound.chunker;
    if (!chunker || outbound.textChunkLimit !== TEXT_LIMIT) {
      throw new Error("expected tlon outbound to declare a bounded chunker");
    }

    const text = "x".repeat(10_001);
    const chunks = chunker(text, TEXT_LIMIT);
    for (const chunk of chunks) {
      await outbound.sendText?.({ cfg, to: "~nec", text: chunk });
    }

    expect(outbound.chunkerMode).toBe("markdown");
    expect(chunks).toEqual(["x".repeat(TEXT_LIMIT), "x"]);
    expect(pokes).toHaveLength(chunks.length);
    expect(loginCount).toBeGreaterThan(0);
    expect(rejectedOversized).toEqual([]);
    const delivered = pokes.map((poke) =>
      extractStoryText(poke.json?.diff?.delta?.add?.memo?.content),
    );
    expect(delivered.every((part) => part.length <= TEXT_LIMIT)).toBe(true);
    expect(delivered.join("")).toBe(text);
  });

  it("redacts a reflected session cookie from a rejected poke", async () => {
    const cookie = "urbauth-~zod=0v1g.abcde.ijklm.prst";
    const port = await listenLoopback((req, res) => {
      if (req.url === "/~/login") {
        res.writeHead(200, { "set-cookie": cookie });
        res.end("ok");
        return;
      }
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(`invalid session: ${req.headers.cookie}`);
    });

    const error = await textSender({
      cfg: loopbackConfig(port),
      to: "~nec",
      text: "reflected credentials",
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("Poke failed: 500");
    expect(message).toContain("invalid session");
    expect(message).not.toContain(cookie);
  });
});
