import type { GroupMetadata } from "baileys";
import { expect, it } from "vitest";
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
    const started = Promise.withResolvers<void>();
    const lookup = Promise.withResolvers<GroupMetadata>();
    sock.groupMetadata.mockImplementationOnce(() => {
      started.resolve();
      return lookup.promise;
    });

    const current = roster("Current", "300001@lid");
    const send = () => listener.sendMessage(current.id, "@+15550101002");
    try {
      const pending = send();
      await Promise.race([started.promise, pending]);
      expect(sock.groupMetadata).toHaveBeenCalledWith(current.id);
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
