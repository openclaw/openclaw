import { once } from "node:events";
import { createServer, type RequestListener, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterEach, expect, it } from "vitest";
import { tlonRuntimeOutbound } from "../channel.runtime.js";
import { ensureUrbitChannelOpen, pokeUrbitChannel, scryUrbitPath } from "./channel-ops.js";
import { UrbitHttpError } from "./errors.js";
import { UrbitSSEClient } from "./sse-client.js";

const COOKIE = "urbauth-~zod=0v1g.abcde.ijklm.prst";
const PATH = "/groups-ui/v6/init.json";
let server: ReturnType<typeof createServer>;
afterEach(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
});
async function serve(handler: RequestListener) {
  const closed: Promise<unknown>[] = [];
  server = createServer((request, response) => {
    if (request.method !== "POST") {
      closed.push(
        new Promise((resolve) => {
          request.socket.once("close", resolve);
        }),
      );
    }
    handler(request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    cookie: COOKIE,
    ship: "~zod",
    channelId: "test",
    ssrfPolicy: { allowPrivateNetwork: true },
    closed: () => Promise.all(closed).then(() => undefined),
  };
}
const scry = async (handler: RequestListener) =>
  scryUrbitPath(await serve(handler), { path: PATH, auditContext: "test" });
const pokeParams = { app: "test", mark: "test", json: {}, auditContext: "test" };
it.each(["client", "outbound"])("waits for the ship's poke result through %s", async (source) => {
  const pokes = new Map<string, { id: number; error: boolean }>();
  let attempts = 0;
  const deps = await serve((request, response) => {
    if (request.method === "POST") {
      response.writeHead(200, { "Set-Cookie": `${COOKIE}; Path=/; HttpOnly` }).end("ok");
    } else if (request.method === "PUT") {
      void text(request).then((body) => {
        for (const action of JSON.parse(body)) {
          if (action.action === "poke") {
            pokes.set(request.url!, { id: action.id, error: attempts++ === 0 });
          }
        }
        response.writeHead(204).end();
      });
    } else if (request.method === "GET") {
      const poke = pokes.get(request.url!);
      if (!poke) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(
        `id: 1\ndata: ${JSON.stringify({
          id: poke.id + 1,
          response: "poke",
          ok: "ok",
        })}\n\n`,
      );
      response.write(
        `id: 2\ndata: ${JSON.stringify({
          id: poke.id,
          response: "poke",
          ...(poke.error ? { err: "synthetic application rejection" } : { ok: "ok" }),
        })}\n\n`,
      );
    } else {
      response.writeHead(405).end();
    }
  });
  const client = new UrbitSSEClient(deps.baseUrl, COOKIE, deps);
  const send = () =>
    source === "client"
      ? client.poke(pokeParams)
      : tlonRuntimeOutbound.sendText!({
          cfg: {
            channels: {
              tlon: {
                ship: "~zod",
                url: deps.baseUrl,
                code: "proof",
                network: { dangerouslyAllowPrivateNetwork: true },
              },
            },
          } as OpenClawConfig,
          to: "~nec",
          text: "hello",
        });
  try {
    await expect(send()).rejects.toThrow("synthetic application rejection");
    await expect(send()).resolves.toBeDefined();
    expect(attempts).toBe(2);
  } finally {
    await client.close();
  }
});
function streamBody(res: ServerResponse, size: number, suffix = "") {
  const chunk = Buffer.alloc(64 * 1024, "X");
  const body = Readable.from(
    (function* () {
      for (let written = 0; written < size; written += chunk.length) {
        yield chunk;
      }
      yield suffix;
    })(),
  );
  res.once("close", () => body.destroy());
  body.pipe(res);
}
it.each(["success", "creation", "activation"])("releases channel %s bodies", async (step) => {
  let puts = 0;
  const deps = await serve((request, response) => {
    if (request.method !== "PUT") {
      response.writeHead(404).end();
      return;
    }
    const fail = step === "creation" || (step === "activation" && puts === 1);
    puts++;
    response.writeHead(fail ? 500 : 200, { "Content-Type": "application/json" });
    response.write('{"ok":true');
  });
  const opening = ensureUrbitChannelOpen(deps, { createBody: [], createAuditContext: "test" });
  if (step === "success") {
    await opening;
  } else {
    await expect(opening).rejects.toThrow(`Channel ${step}`);
  }
  expect(puts).toBe(step === "creation" ? 1 : 2);
  await expect(deps.closed()).resolves.toBeUndefined();
});
it("closes unread scry failure bodies", async () => {
  const deps = await serve((_request, response) => {
    response.writeHead(503, { "Content-Type": "application/json" });
    response.write('{"error":"unavailable"');
  });
  await expect(scryUrbitPath(deps, { path: PATH, auditContext: "test" })).rejects.toThrow(
    /Scry|503/,
  );
  await expect(deps.closed()).resolves.toBeUndefined();
});
it("reads a successful scry response over HTTP", async () => {
  await expect(
    scry((_request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" }).end('{"groups":{}}');
    }),
  ).resolves.toEqual({ groups: {} });
});
it.each([
  ["Poke", true],
  ["Subscribe", true],
  ["Subscribe", false],
] as const)("bounds %s errors and redacts cookies (JSON: %s)", async (operation, json) => {
  const deps = await serve((request, response) => {
    response.writeHead(500, { "Content-Type": json ? "application/json" : "text/plain" });
    response.write(
      json
        ? `{"error":"invalid session","cookie":"${request.headers.cookie}","padding":"`
        : `invalid session: ${request.headers.cookie}\n`,
    );
    streamBody(response, 4 * 1024 * 1024, json ? '"}' : "");
  });
  let error: unknown;
  if (operation === "Poke") {
    error = await pokeUrbitChannel(deps, pokeParams).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(UrbitHttpError);
  } else {
    const client = new UrbitSSEClient(deps.baseUrl, COOKIE, deps);
    client.isConnected = true;
    const errors: unknown[] = [];
    await client.subscribe({ app: "test", path: "/test", err: (cause) => errors.push(cause) });
    expect(errors).toHaveLength(1);
    error = errors[0];
  }
  const message = error instanceof Error ? error.message : String(error);
  expect(message).toContain(`${operation} failed: 500`);
  expect(message).toContain("invalid session");
  expect(message).not.toContain(COOKIE);
  expect(Buffer.byteLength(message, "utf8")).toBeLessThan(32 * 1024);
  expect(message).toContain("X");
  await expect(deps.closed()).resolves.toBeUndefined();
});
it("bounds streaming successful scry responses", async () => {
  const deps = await serve((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.write('{"payload":"');
    streamBody(response, 18 * 1024 * 1024, '"}');
  });
  await expect(scryUrbitPath(deps, { path: PATH, auditContext: "test" })).rejects.toThrow(
    `Tlon scry response for path ${PATH}: JSON response exceeds 16777216 bytes`,
  );
  await expect(deps.closed()).resolves.toBeUndefined();
});
it("confirms an authenticated outbound message and closes its unread poke body", async () => {
  let observedCookie: string | undefined;
  let pokeId: number | undefined;
  const deps = await serve((request, response) => {
    if (request.method === "POST" && request.url === "/~/login") {
      response.writeHead(200, { "Set-Cookie": `${COOKIE}; Path=/; HttpOnly` }).end("ok");
    } else if (request.method === "PUT") {
      observedCookie = request.headers.cookie;
      void text(request).then((body) => {
        const action = JSON.parse(body)[0];
        if (action.action === "poke") {
          pokeId = action.id;
          response.writeHead(200, { "Content-Type": "application/json" });
          response.write('{"accepted":true');
        } else {
          response.writeHead(204).end();
        }
      });
    } else if (request.method === "GET") {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ id: pokeId, response: "poke", ok: "ok" })}\n\n`);
    } else {
      response.writeHead(404).end();
    }
  });
  const sendText = tlonRuntimeOutbound.sendText;
  if (!sendText) {
    throw new Error("expected the Tlon outbound text adapter");
  }
  const tlon = {
    ship: "~zod",
    url: deps.baseUrl,
    code: "proof",
    network: { dangerouslyAllowPrivateNetwork: true },
  };
  const result = await sendText({
    cfg: { channels: { tlon } } as OpenClawConfig,
    to: "~nec",
    text: "hello",
  });
  expect(result.channel).toBe("tlon");
  expect(result.messageId).toMatch(/^~zod\//);
  expect(result.receipt?.primaryPlatformMessageId).toBe(result.messageId);
  expect(observedCookie).toBe(COOKIE);
  await expect(deps.closed()).resolves.toBeUndefined();
});
