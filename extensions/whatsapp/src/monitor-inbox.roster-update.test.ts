import type { GroupMetadata } from "baileys";
import { expect, it, vi } from "vitest";
import {
  expectCachedGroupMetadata,
  installStreamsInboundMessageHooks,
  startInboxMonitorWithBaileysCache,
} from "./monitor-inbox.streams-inbound-messages.test-support.js";

installStreamsInboundMessageHooks();

function roster(subject: string, lid: string): GroupMetadata {
  return {
    id: "123-456@g.us",
    subject,
    owner: undefined,
    participants: [{ id: "15550101002@s.whatsapp.net", lid }],
  };
}

it.each(["succeeds", "fails"])(
  "mentions the updated participant on both sends when an older lookup %s",
  async (outcome) => {
    const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
    const lookup = Promise.withResolvers<GroupMetadata>();
    sock.groupMetadata.mockReturnValueOnce(lookup.promise);

    const current = roster("Current", "300001@lid");
    const send = () => listener.sendMessage(current.id, "@+15550101002");
    try {
      const pending = send();
      await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledWith(current.id));
      sock.ev.emit("groups.update", [structuredClone(current)]);
      if (outcome === "succeeds") {
        lookup.resolve(roster("Former", "200001@lid"));
      } else {
        lookup.reject(new Error("unavailable"));
      }
      await pending;
      await expectCachedGroupMetadata(baileysCache, current);
      await send();
      await expectCachedGroupMetadata(baileysCache, current);
      expect(sock.groupMetadata).toHaveBeenCalledOnce();
      const payload = { text: "@300001", mentions: ["300001@lid"] };
      expect(sock.sendMessage.mock.calls).toEqual([
        [current.id, payload, expect.anything()],
        [current.id, payload, expect.anything()],
      ]);
    } finally {
      await listener.close();
    }
  },
);

it("uses the second lookup's participant ID when a different group updates", async () => {
  const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
  const first = Promise.withResolvers<GroupMetadata>();
  const second = Promise.withResolvers<GroupMetadata>();
  sock.groupMetadata.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const former = roster("Former", "200001@lid");
  const current = roster("Current", "300001@lid");
  const send = () => listener.sendMessage(current.id, "@+15550101002");
  try {
    const firstSend = send();
    await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledTimes(1));
    const secondSend = send();
    await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledTimes(2));
    first.resolve(structuredClone(former));
    await firstSend;
    await expectCachedGroupMetadata(baileysCache, former);
    sock.ev.emit("groups.update", [{ ...roster("Other", "400001@lid"), id: "789-123@g.us" }]);
    second.resolve(current);
    await secondSend;

    expect(sock.groupMetadata).toHaveBeenCalledTimes(2);
    await expectCachedGroupMetadata(baileysCache, former);
    expect(sock.sendMessage.mock.calls).toEqual([
      [current.id, { text: "@200001", mentions: ["200001@lid"] }, expect.anything()],
      [current.id, { text: "@300001", mentions: ["300001@lid"] }, expect.anything()],
    ]);
  } finally {
    await listener.close();
  }
});
