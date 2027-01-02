import {
  NOISE_WA_HEADER,
  decodeBinaryNode,
  initAuthCreds,
  makeWASocket,
  proto,
  type BaileysEventMap,
} from "baileys";
import { WebSocketClient } from "baileys/lib/Socket/Client/index.js";
import { expect, it, onTestFinished, vi } from "vitest";

it.each(["live", "queued"])("acks an empty status before the next %s message", async (mode) => {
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
      creds: {
        ...initAuthCreds(),
        me: { id: "1:1@s.whatsapp.net", name: "Test" },
        accountSyncCounter: 1,
      },
      keys: { get: () => ({}), set: () => {} },
    },
  });
  onTestFinished(() => socket.end(undefined));

  await socket.waitForConnectionUpdate(({ connection }) =>
    Promise.resolve(connection === "connecting"),
  );
  const delivered = Promise.withResolvers<BaileysEventMap["messages.upsert"]>();
  const receive = vi.fn(delivered.resolve);
  socket.ev.on("messages.upsert", receive);

  const queued = mode === "queued";
  const attrs = queued ? { type: "text", offline: "1" } : { type: "text" };

  const participant = "2@lid";
  const handled = socket.ws.emit("CB:status", {
    tag: "status",
    attrs: { ...attrs, id: "STATUS", from: "status@broadcast", participant, t: "1" },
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

  // The offline queue processes stanzas asynchronously. Wait for the real buffer
  // to accept the message before marking delivery complete.
  const buffered = Promise.withResolvers<void>();
  if (queued) {
    const emit = socket.ev.emit.bind(socket.ev);
    vi.spyOn(socket.ev, "emit").mockImplementation((event, data) => {
      const result = emit(event, data);
      if (event === "messages.upsert") {
        buffered.resolve();
      }
      return result;
    });
  }

  socket.ws.emit("CB:message", {
    tag: "message",
    attrs: { ...attrs, id: "NEXT", from: participant, t: "2" },
    content: [
      {
        tag: "plaintext",
        attrs: {},
        content: proto.Message.encode({ conversation: "hi" }).finish(),
      },
    ],
  });
  if (queued) {
    await buffered.promise;
    expect(receive).not.toHaveBeenCalled();
    socket.ws.emit("CB:ib,,offline", {
      tag: "ib",
      attrs: {},
      content: [{ tag: "offline", attrs: { count: "2" } }],
    });
    expect(receive).toHaveBeenCalledOnce();
  }
  expect(await delivered.promise).toMatchObject({
    type: queued ? "append" : "notify",
    messages: [{ key: { id: "NEXT", remoteJid: participant }, message: { conversation: "hi" } }],
  });
});
