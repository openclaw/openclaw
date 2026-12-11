import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocket, WebSocketServer } from "ws";
import { GATEWAY_PER_MESSAGE_DEFLATE } from "./ws-compression.js";

export function createGatewayTakeoverUpgrade(limit = 8) {
  let active = 0;
  return (
    server: WebSocketServer,
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    enabled: boolean,
    accept: (ws: WebSocket) => void,
  ): void => {
    const options = server.options;
    const offer = request.headers["sec-websocket-extensions"];
    if (
      !enabled ||
      active >= limit ||
      options.verifyClient ||
      options.perMessageDeflate !== GATEWAY_PER_MESSAGE_DEFLATE ||
      !request.headers.origin ||
      request.headers.origin === "null" ||
      !offer ||
      !/(?:^|,)\s*permessage-deflate(?:\s*[;,]|\s*$)/u.test(offer) ||
      /\bserver_no_context_takeover\b/u.test(offer) ||
      new URLSearchParams(request.url?.split("?", 2)[1]).get("slowCompression") !== "1"
    ) {
      server.handleUpgrade(request, socket, head, accept);
      return;
    }

    active++;
    let reserved = true;
    const release = () => {
      if (!reserved) return;
      reserved = false;
      socket.off("close", release);
      active--;
    };
    socket.once("close", release);
    // Without verifyClient, ws reads these options synchronously. Restore them
    // before invoking application callbacks, including nested upgrades.
    const original = options.perMessageDeflate;
    options.perMessageDeflate = {
      ...original,
      serverNoContextTakeover: false,
      zlibDeflateOptions: { level: 1 },
    };
    try {
      server.handleUpgrade(request, socket, head, (ws) => {
        options.perMessageDeflate = original;
        if (ws.extensions !== "permessage-deflate") release();
        accept(ws);
      });
    } catch (error) {
      if (!socket.destroyed) socket.destroy();
      throw error;
    } finally {
      options.perMessageDeflate = original;
    }
  };
}
