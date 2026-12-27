import {
  NOISE_WA_HEADER,
  decodeBinaryNode,
  initAuthCreds,
  makeWASocket,
  proto,
  type WAMessage,
} from "baileys";
import { WebSocketClient } from "baileys/lib/Socket/Client/index.js";
import { expect, it, onTestFinished, vi } from "vitest";

it("acknowledges an empty WhatsApp status and delivers the next message", async () => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const firstWrite = Promise.withResolvers<Uint8Array | string>();
  vi.spyOn(WebSocketClient.prototype, "connect").mockImplementation(() => {});
  vi.spyOn(WebSocketClient.prototype, "isOpen", "get").mockReturnValue(true);
  vi.spyOn(WebSocketClient.prototype, "send").mockImplementation((frame, done) => {
    firstWrite.resolve(frame);
    done?.();
    return true;
  });

  const socket = makeWASocket({
    waWebSocketUrl: "wss://example.invalid",
    auth: {
      creds: { ...initAuthCreds(), me: { id: "1:1@s.whatsapp.net", name: "Test" } },
      keys: { get: () => ({}), set: () => {} },
    },
  });
  onTestFinished(() => socket.end(undefined));

  const delivered = Promise.withResolvers<WAMessage[]>();
  socket.ev.on("messages.upsert", ({ messages }) => delivered.resolve(messages));

  const participant = "2@lid";
  const handled = socket.ws.emit("CB:status", {
    tag: "status",
    attrs: { id: "STATUS", from: "status@broadcast", participant, type: "text", t: "1" },
    content: [],
  });
  expect(handled).toBe(true);

  // The first in-memory frame starts with the Baileys header and a three-byte length.
  const frame = await firstWrite.promise;
  expect.assert(frame instanceof Uint8Array);
  const ack = await decodeBinaryNode(Buffer.from(frame.subarray(NOISE_WA_HEADER.length + 3)));
  expect(ack).toMatchObject({
    tag: "ack",
    attrs: { id: "STATUS", class: "status", to: "status@broadcast", participant },
  });
  expect(ack.attrs).not.toHaveProperty("error");

  socket.ws.emit("CB:message", {
    tag: "message",
    attrs: { id: "NEXT", from: participant, type: "text", t: "2" },
    content: [
      {
        tag: "plaintext",
        attrs: {},
        content: proto.Message.encode({ conversation: "hi" }).finish(),
      },
    ],
  });
  expect(await delivered.promise).toMatchObject([
    { key: { id: "NEXT", remoteJid: participant }, message: { conversation: "hi" } },
  ]);
});
