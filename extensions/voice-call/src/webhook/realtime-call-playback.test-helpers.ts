import { once } from "node:events";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { rawDataToString } from "openclaw/plugin-sdk/webhook-ingress";
import { onTestFinished, vi } from "vitest";
import { WebSocket } from "ws";
import type { CallRecord } from "../types.js";
import { connectWs, startUpgradeWsServer, waitForClose } from "../websocket-test-support.js";
import type { RealtimeCallHandler } from "./realtime-handler.js";
import { sendCarrierStart } from "./realtime-handler.lifecycle.test-helpers.js";

export async function openCall(call: CallRecord, handler: RealtimeCallHandler) {
  const stream = handler.issueStreamSession({
    providerName: "twilio",
    callId: expectDefined(call.providerCallId, "test call provider ID"),
    direction: call.direction,
  });
  const server = await startUpgradeWsServer({
    urlPath: new URL(stream.streamUrl).pathname,
    onUpgrade: (request, socket, head) => handler.handleWebSocketUpgrade(request, socket, head),
  });
  const ws = await connectWs(server.url);
  const marks: string[] = [];
  const receivedAudio: Buffer[] = [];
  ws.on("message", (data) => {
    const frame = JSON.parse(rawDataToString(data)) as {
      event?: string;
      mark?: { name?: string };
      media?: { payload?: string };
    };
    if (frame.event === "mark" && frame.mark?.name) {
      marks.push(frame.mark.name);
    }
    if (frame.event === "media" && frame.media?.payload) {
      receivedAudio.push(Buffer.from(frame.media.payload, "base64"));
    }
  });
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  sendCarrierStart(ws, `MZ-${call.providerCallId}`, call.providerCallId);
  onTestFinished(async () => {
    vi.useRealTimers();
    if (ws.readyState !== WebSocket.CLOSED && ws.readyState !== WebSocket.CLOSING) {
      const closed = waitForClose(ws);
      ws.close();
      await closed;
    }
    await handler.close();
    await server.close();
  });
  return {
    server,
    ws,
    receivedAudio,
    acknowledgePlayback: async () => {
      await flushCarrier(ws);
      for (const name of marks.splice(0)) {
        ws.send(JSON.stringify({ event: "mark", mark: { name } }));
      }
      await flushCarrier(ws);
    },
  };
}
export async function flushCarrier(ws: WebSocket) {
  const pong = once(ws, "pong");
  ws.ping();
  await pong;
}
export async function sendFrames(ws: WebSocket, count: number, byte = 0x00) {
  for (let i = 0; i < count; i++) {
    ws.send(
      JSON.stringify({
        event: "media",
        media: { payload: Buffer.alloc(160, byte).toString("base64") },
      }),
    );
  }
  await flushCarrier(ws);
}
