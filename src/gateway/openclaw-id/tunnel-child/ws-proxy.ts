import net from "node:net";
import WebSocket, { type RawData } from "ws";
import {
  decodeWsMessage,
  encodeHead,
  encodeWsMessage,
  STREAM_RESET,
  type WsRequestHead,
} from "../../../../packages/openclaw-id-protocol/src/index.js";
import { resolveTimeoutMs } from "../../../config/timeout-defaults.js";
import type { IrohSendStream } from "./addon.js";
import { FrameReader, writeFrame } from "./frames.js";
import { responseHeaders } from "./headers.js";
import type { GatewayIngressTarget } from "./http-proxy.js";

const HIGH_WATER = 16;
const LOW_WATER = 4;

export function proxyWs(params: {
  head: WsRequestHead;
  reader: FrameReader;
  send: IrohSendStream;
  headers: Record<string, string | string[]>;
  target: GatewayIngressTarget;
}): Promise<number | "reset"> {
  const { head, reader, send, headers, target } = params;
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://localhost${head.path}`, head.protocols, {
      createConnection: () => net.connect(target.socketPath),
      // SAFETY: ws passes headers to http.request, which also accepts string[] values.
      headers: headers as Record<string, string>,
      perMessageDeflate: false,
      handshakeTimeout: resolveTimeoutMs("gateway.ws-proxy.handshake", 10_000),
      followRedirects: false,
      maxPayload: 32 * 1024 * 1024,
    });
    const out = new FrameQueue(send, ws);
    let opened = false;

    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      out.push(
        encodeHead({ status: res.statusCode ?? 502, headers: responseHeaders(res.rawHeaders) }),
      );
      void out.finish().then(() => resolve(res.statusCode ?? 502));
    });
    ws.on("error", () => {
      if (opened) {
        ws.terminate();
        return;
      }
      send.reset(STREAM_RESET.gateway_unreachable).catch(() => {});
      resolve("reset");
    });
    ws.on("open", () => {
      opened = true;
      out.push(encodeHead({ status: 101, protocol: ws.protocol || null }));
      pumpClient(reader, ws, send).catch(() => ws.terminate());
    });
    ws.on("message", (data: RawData, isBinary: boolean) => {
      // SAFETY: ws delivers Buffer, Buffer[] or ArrayBuffer; the array case is handled first and Buffer.from accepts both others.
      const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      out.push(encodeWsMessage({ op: isBinary ? "binary" : "text", data: bytes }));
    });
    ws.on("close", (code: number, reason: Buffer) => {
      if (!opened) {
        return;
      }
      out.push(encodeWsMessage({ op: "close", code: code || 1005, reason: reason.toString() }));
      void out.finish().then(() => resolve(101));
    });
  });
}

class FrameQueue {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;
  private failed = false;

  constructor(
    private readonly send: IrohSendStream,
    private readonly ws: WebSocket,
  ) {}

  push(payload: Uint8Array): void {
    this.pending += 1;
    if (this.pending > HIGH_WATER) {
      this.ws.pause();
    }
    this.tail = this.tail
      .then(() => (this.failed ? undefined : writeFrame(this.send, payload)))
      .catch(() => {
        this.failed = true;
        this.ws.terminate();
      })
      .finally(() => {
        this.pending -= 1;
        if (this.pending <= LOW_WATER) {
          this.ws.resume();
        }
      });
  }

  finish(): Promise<void> {
    return this.tail.then(() => (this.failed ? undefined : this.send.finish())).catch(() => {});
  }
}

async function pumpClient(reader: FrameReader, ws: WebSocket, send: IrohSendStream): Promise<void> {
  for (;;) {
    const frame = await reader.next();
    if (frame === null) {
      ws.terminate();
      return;
    }
    let message;
    try {
      message = decodeWsMessage(frame);
    } catch {
      send.reset(STREAM_RESET.bad_request).catch(() => {});
      ws.terminate();
      return;
    }
    if (message.op === "close") {
      if (isSendableCloseCode(message.code)) {
        ws.close(message.code, message.reason);
      } else {
        ws.close();
      }
      return;
    }
    await sendWs(
      ws,
      message.op === "text" ? Buffer.from(message.data).toString("utf8") : message.data,
    );
  }
}

function sendWs(ws: WebSocket, data: string | Uint8Array): Promise<void> | undefined {
  if (ws.readyState !== WebSocket.OPEN) {
    return undefined;
  }
  if (ws.bufferedAmount < 1 << 20) {
    ws.send(data);
    return undefined;
  }
  return new Promise((resolve) => {
    ws.send(data, () => resolve());
  });
}

function isSendableCloseCode(code: number | null): code is number {
  return (
    code !== null &&
    ((code >= 1000 && code <= 1003) ||
      (code >= 1007 && code <= 1014) ||
      (code >= 3000 && code <= 4999))
  );
}
