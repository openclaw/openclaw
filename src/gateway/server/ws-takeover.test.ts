import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { GATEWAY_PER_MESSAGE_DEFLATE } from "./ws-compression.js";
import { createGatewayTakeoverUpgrade } from "./ws-takeover.js";

it("negotiates outbound takeover only on request, caps it and reuses closed slots", async () => {
  const http = createServer();
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: GATEWAY_PER_MESSAGE_DEFLATE,
  });
  const upgrade = createGatewayTakeoverUpgrade(8);
  http.on("upgrade", (req, socket, head) => {
    upgrade(wss, req, socket, head, true, (ws) => {
      ws.send("warm ".repeat(300));
      ws.send("warm ".repeat(300));
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("missing test address");
  const peers: WebSocket[] = [];
  const connect = async (hint: boolean, noTakeover = false, browser = true) => {
    const peer = new WebSocket(
      `ws://127.0.0.1:${address.port}/${hint ? "?slowCompression=1" : ""}`,
      {
        origin: browser ? "https://example.test" : undefined,
        perMessageDeflate: { serverNoContextTakeover: noTakeover },
      },
    );
    peers.push(peer);
    const headers = once(peer, "upgrade");
    const first = once(peer, "message");
    const [response] = await headers;
    expect(String((await first)[0])).toBe("warm ".repeat(300));
    return { peer, extension: String(response.headers["sec-websocket-extensions"]) };
  };
  try {
    expect((await connect(false)).extension).toContain("server_no_context_takeover");
    expect((await connect(true, false, false)).extension).toContain("server_no_context_takeover");
    expect((await connect(true, true)).extension).toContain("server_no_context_takeover");
    for (let i = 0; i < 8; i++) {
      const { extension } = await connect(true);
      expect(extension).toContain("client_no_context_takeover");
      expect(extension).not.toContain("server_no_context_takeover");
    }
    expect((await connect(true)).extension).toContain("server_no_context_takeover");
    const closed = once(peers[3]!, "close");
    peers[3]!.close();
    await closed;
    expect((await connect(true)).extension).not.toContain("server_no_context_takeover");
  } finally {
    for (const peer of peers) peer.terminate();
    wss.close();
    http.close();
  }
});
