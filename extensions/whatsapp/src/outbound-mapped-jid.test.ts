import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { whatsappChannelOutbound } from "./channel-outbound.js";
import { WHATSAPP_CONNECTION_CONTROLLER_CAPABILITY } from "./connection-controller-runtime-context.js";
import {
  getAuthDir,
  installWebMonitorInboxUnitTestHooks,
  startInboxMonitor,
} from "./monitor-inbox.test-harness.js";
import { getWhatsAppChannelRuntime } from "./runtime.js";

installWebMonitorInboxUnitTestHooks();

it.each(["15555550000@s.whatsapp.net", "15555550000@c.us", "+15555550000"])(
  "quotes an earlier outbound message in the mapped chat for %s",
  async (to) => {
    const authDir = getAuthDir();
    await fs.writeFile(path.join(authDir, "lid-mapping-15555550000.json"), '"987654"');
    const cfg = { channels: { whatsapp: { accounts: { work: { authDir } } } } };
    const { listener, sock } = await startInboxMonitor(async () => {}, { accountId: "work" });
    const registration = getWhatsAppChannelRuntime().runtimeContexts.register({
      channelId: "whatsapp",
      accountId: "work",
      capability: WHATSAPP_CONNECTION_CONTROLLER_CAPABILITY,
      context: { getActiveListener: () => listener, getCurrentSock: () => sock },
    });
    try {
      sock.sendMessage.mockResolvedValueOnce({
        key: { id: `original-${to}`, remoteJid: "987654@lid", fromMe: true },
        message: { conversation: "Original" },
      });
      const target = { cfg, to, accountId: "work" };
      const original = await whatsappChannelOutbound.sendText!({ ...target, text: "Original" });
      expect(sock.fetchAccountReachoutTimelock).toHaveBeenCalledTimes(1);
      await whatsappChannelOutbound.sendText!({
        ...target,
        text: "Reply",
        replyToId: original.messageId,
      });
      expect(sock.fetchAccountReachoutTimelock).toHaveBeenCalledTimes(2);
      expect(sock.sendMessage).toHaveBeenLastCalledWith(
        "987654@lid",
        { text: "Reply" },
        expect.objectContaining({
          quoted: {
            key: expect.objectContaining({
              id: `original-${to}`,
              remoteJid: "987654@lid",
              fromMe: true,
            }),
            message: { conversation: "Original" },
          },
        }),
      );
    } finally {
      registration.dispose();
      await listener.close();
    }
  },
);
