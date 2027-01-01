import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import vector from "../../../../packages/openclaw-id-protocol/fixtures/v2/grant-publication.json" with { type: "json" };
import {
  answerBrowserChannel,
  beginBrowserChannel,
  bytesToBase64url,
  createBrowserDevice,
  encodeHead,
  nativeMlDsa87,
  nativeRecoveryMlDsa87,
  prepareClawBinding,
  randomBytes,
  signDiscoveryRoute,
  verifyDiscoveryRoute,
  type BrowserChannel,
  type IrohEndpointKey,
} from "../../../../packages/openclaw-id-protocol/src/index.js";
import {
  parseTunnelToGatewayMessage,
  type AnswerBrowserChannel,
  type TunnelChannelRequest,
} from "../tunnel-ipc.js";
import { loadIrohBinding } from "./addon.js";
import { createBrowserChannelBridge } from "./browser-channel.js";
import { FrameReader, writeFrame } from "./frames.js";
import { BROWSER_CHANNEL_ALPN_BYTES, IngressServer } from "./server.js";

let binding: ReturnType<typeof loadIrohBinding> | undefined;
try {
  binding = loadIrohBinding();
} catch {
  binding = undefined;
}

const facts = () => ({
  clientKey: `iroh:${"a".repeat(64)}` as const,
  serverKey: `iroh:${"b".repeat(64)}` as const,
  channelBinding: new Uint8Array(32),
  hello: new Uint8Array(32),
});

it("bounds private IPC fields and cancels only the matching proof", async () => {
  const requests: TunnelChannelRequest[] = [];
  const bridge = createBrowserChannelBridge((request) => requests.push(request));
  const a = new AbortController(),
    b = new AbortController();
  const first = bridge.answerBrowserChannel({ ...facts(), id: 1, signal: a.signal });
  const second = bridge.answerBrowserChannel({ ...facts(), id: 2, signal: b.signal });
  const [one, two] = requests;
  expect(parseTunnelToGatewayMessage(one)?.type).toBe("channel-hello");
  expect(
    parseTunnelToGatewayMessage({ ...one, channelBinding: new Uint8Array(33) }),
  ).toBeUndefined();
  expect(parseTunnelToGatewayMessage({ ...one, hello: new Uint8Array(31) })).toBeUndefined();
  expect(
    parseTunnelToGatewayMessage({
      type: "channel-response",
      id: 1,
      response: new Uint8Array(4692),
    }),
  ).toBeUndefined();
  a.abort();
  await expect(first).rejects.toThrow();
  expect(requests.at(-1)).toEqual({ type: "channel-cancel", id: one!.id });
  bridge.receive({ type: "channel-challenge", id: one!.id, challenge: new Uint8Array(4659) });
  bridge.receive({ type: "channel-challenge", id: two!.id, challenge: new Uint8Array(4659) });
  const plan = await second;
  const finish = plan.finish(new Uint8Array(4691));
  expect(parseTunnelToGatewayMessage(requests.at(-1))?.type).toBe("channel-response");
  bridge.receive({ type: "channel-accepted", id: two!.id, receipt: new Uint8Array(4627) });
  expect((await finish).length).toBe(4627);
  b.abort();
  expect(requests.at(-1)).toEqual({ type: "channel-cancel", id: two!.id });
});

it("refuses a wrong stage, truncated challenge or explicit parent refusal", async () => {
  for (const reply of [
    { type: "channel-accepted", id: 1, receipt: new Uint8Array(4627) },
    { type: "channel-challenge", id: 1, challenge: new Uint8Array(4658) },
    { type: "channel-refused", id: 1 },
  ] as const) {
    const bridge = createBrowserChannelBridge(() => {});
    const answer = bridge.answerBrowserChannel({
      ...facts(),
      id: 1,
      signal: new AbortController().signal,
    });
    bridge.receive(reply);
    await expect(answer).rejects.toThrow();
  }
});

async function setup(answer: AnswerBrowserChannel) {
  if (!binding) {
    throw new Error("Native binding required");
  }
  const bind = () =>
    binding!.bind({
      secretKey: randomBytes(32),
      ipTransports: false,
      bindAddr: "127.0.0.1:0",
      alpns: [BROWSER_CHANNEL_ALPN_BYTES],
    });
  const endpoint = await bind(),
    client = await bind();
  const clientKey: IrohEndpointKey = `iroh:${client.id()}`;
  const serverKey: IrohEndpointKey = `iroh:${endpoint.id()}`;
  const socketPath = join(tmpdir(), `channel-${randomUUID()}.sock`);
  const seen: string[] = [];
  const upstream = createServer((req, res) => {
    seen.push(`${req.url}:${String(req.headers["x-openclaw-id-channel-id"])}`);
    res.end("ok");
  });
  upstream.listen(socketPath);
  await once(upstream, "listening");
  const server = new IngressServer({
    endpoint,
    target: { socketPath },
    proxyToken: "test",
    forwardedProto: "https",
    log: () => {},
    answerBrowserChannel: answer,
  });
  server.setMembership([clientKey]);
  const running = server.run();
  const conn = await client.connect(endpoint.id(), BROWSER_CHANNEL_ALPN_BYTES, {
    directAddrs: endpoint.boundSockets(),
  });
  const { send, recv } = await conn.openBi();
  return {
    server,
    seen,
    conn,
    clientKey,
    serverKey,
    send,
    reader: new FrameReader(recv),
    async close() {
      await Promise.all([client.close(), server.shutdown(), running]);
      upstream.close();
    },
  };
}

describe.skipIf(!binding)("browser admission over native loopback", () => {
  it("exposes HTTP only after live dual proof and a signed receipt followed by FIN", async () => {
    const r = vector.request;
    const plan = await prepareClawBinding({
      ...r,
      kind: "setup",
      initial: { ...r.initial, role: "owner" },
    });
    const derived = await nativeRecoveryMlDsa87.derive(new Uint8Array(32).fill(1));
    const sign = derived.sign.bind(derived);
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    const state = { binding: plan.binding, bindingDigest: plan.bindingDigest, previous: null };
    const scopeDigest = bytesToBase64url(randomBytes(32));
    const live = vi.fn(() => true);
    let context: Omit<BrowserChannel, "clientKey" | "serverKey" | "channelBinding">;
    const release = Promise.withResolvers<void>();
    let channelId: number | undefined;
    const session = await setup(
      async ({ id, signal, clientKey, serverKey, channelBinding, hello }) => {
        channelId = id;
        signal.addEventListener("abort", () => release.resolve(), { once: true });
        const server = await answerBrowserChannel(
          { ...context, clientKey, serverKey, channelBinding },
          hello,
          sign,
          nativeMlDsa87,
        );
        return { challenge: server.challenge, finish: (proof) => server.finish(proof, live) };
      },
    );
    try {
      const { serverKey, clientKey, conn, reader, send, server } = session;
      const route = await verifyDiscoveryRoute(
        state,
        await signDiscoveryRoute(state, serverKey, sign),
        nativeMlDsa87,
      );
      if (!route) {
        throw new Error("route");
      }
      context = {
        ...state,
        route,
        role: "owner" as const,
        grantId: "owner-1",
        scopeDigest,
        keys: signer.keys,
      };
      const browser = await beginBrowserChannel(
        {
          ...context,
          clientKey,
          serverKey,
          channelBinding: new Uint8Array(conn.tlsExporterBinding()),
        },
        nativeMlDsa87,
        signer.sign.bind(signer),
      );
      await writeFrame(send, browser.hello);
      const challenge = await reader.next(4659);
      expect(server.connectionCount()).toBe(0);
      const response = await browser.respond(new Uint8Array(challenge!));
      await writeFrame(send, response);
      await send.finish();
      const receipt = await reader.next(4627);
      expect(await reader.next()).toBeNull();
      expect(await browser.accept(new Uint8Array(receipt!))).toBe(true);
      expect(live).toHaveBeenCalledTimes(2);
      const http = await conn.openBi();
      await writeFrame(
        http.send,
        encodeHead({
          kind: "http",
          method: "GET",
          path: "/verified",
          headers: [["X-OpenClaw-Id-Channel-Id", "forged"]],
        }),
      );
      await http.send.finish();
      const result = new FrameReader(http.recv);
      await result.next();
      expect((await result.next())?.toString()).toBe("ok");
      expect(channelId).toBe(1);
      expect(session.seen).toEqual([`/verified:${channelId}`]);
      conn.close(0, "done");
      await release.promise;
    } finally {
      await session.close();
    }
  });

  it.each(["oversize", "trailing", "revoked", "refused"])(
    "closes without admission: %s",
    async (reason) => {
      const finish = vi.fn(async () => {
        throw new Error("refused");
      });
      const answer = vi.fn(async () => ({ challenge: new Uint8Array(4659), finish }));
      const session = await setup(answer);
      try {
        const { conn, send, reader, server } = session;
        if (reason === "oversize") {
          await send.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
        } else {
          await writeFrame(send, new Uint8Array(32));
          expect((await reader.next())?.length).toBe(4659);
          if (reason === "revoked") {
            server.setMembership([]);
            server.setMembership([session.clientKey]);
          } else {
            await writeFrame(send, new Uint8Array(4691));
            if (reason === "trailing") {
              await send.write(Buffer.from([1]));
            }
            await send.finish();
          }
        }
        expect((await conn.closed()).kind).toBe("application");
        expect(server.connectionCount()).toBe(0);
        expect(session.seen).toEqual([]);
        expect(finish).toHaveBeenCalledTimes(reason === "refused" ? 1 : 0);
        expect(answer).toHaveBeenCalledTimes(reason === "oversize" ? 0 : 1);
      } finally {
        await session.close();
      }
    },
  );
});
