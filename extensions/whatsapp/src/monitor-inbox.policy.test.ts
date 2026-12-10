// WhatsApp monitor inbox policy behavior.
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { describe, expect, it, vi } from "vitest";
import { prepareWhatsAppInboundContext } from "./auto-reply/monitor/inbound-dispatch.js";
import type { WebInboundMessage } from "./inbound/types.js";
import {
  buildNotifyMessageUpsert,
  installWebMonitorInboxUnitTestHooks,
  mockLoadConfig,
  settleInboundWork,
  startInboxMonitor,
  waitForInboundWorkDrained,
  waitForMessageCalls,
  waitForPairingPromptSent,
} from "./monitor-inbox.test-harness.js";
import { getWhatsAppRuntime } from "./runtime.js";

const DEFAULT_MESSAGES_CFG = { messagePrefix: undefined, responsePrefix: undefined } as const;
const TIMESTAMP_OFF_MESSAGES_CFG = { ...DEFAULT_MESSAGES_CFG, timestampPrefix: false } as const;

function emitMessage(
  sock: Awaited<ReturnType<typeof startInboxMonitor>>["sock"],
  params: { id: string; remoteJid?: string; participant?: string; conversation: string },
) {
  sock.ev.emit(
    "messages.upsert",
    buildNotifyMessageUpsert({
      ...params,
      remoteJid: params.remoteJid ?? "11111@g.us",
      text: params.conversation,
      timestamp: Math.floor(Date.now() / 1000),
    }),
  );
}

async function startWebInboxMonitor(params: {
  config?: Record<string, unknown>;
  loadConfig?: () => Record<string, unknown>;
  sendReadReceipts?: boolean;
}) {
  if (params.config) {
    mockLoadConfig.mockReturnValue(params.config);
  }
  const onMessage = vi.fn();
  const { listener, sock } = await startInboxMonitor(onMessage, {
    cfg: (params.config ?? mockLoadConfig()) as never,
    ...(params.loadConfig ? { loadConfig: params.loadConfig as never } : {}),
    ...(params.sendReadReceipts === undefined ? {} : { sendReadReceipts: params.sendReadReceipts }),
  });
  return { onMessage, listener, sock };
}

function firstInboundPayload(onMessage: ReturnType<typeof vi.fn>) {
  const payload = onMessage.mock.calls[0]?.[0];
  if (!payload || typeof payload !== "object") {
    throw new Error("expected first inbound payload");
  }
  return payload as WebInboundMessage;
}

describe("web monitor inbox", () => {
  installWebMonitorInboxUnitTestHooks();

  it("admits a group-local collaborator without expanding other groups or DMs", async () => {
    const config = {
      channels: {
        whatsapp: {
          dmPolicy: "allowlist",
          allowFrom: ["+111"],
          groupPolicy: "allowlist",
          groups: {
            "11111@g.us": { allowFrom: ["+999"] },
            "22222@g.us": {},
          },
        },
      },
    };
    const { onMessage, listener, sock } = await startWebInboxMonitor({ config });
    try {
      for (const [id, remoteJid, participant] of [
        ["local-collaborator", "11111@g.us", "999@s.whatsapp.net"],
        ["unrelated-group", "22222@g.us", "999@s.whatsapp.net"],
        ["unrelated-dm", "999@s.whatsapp.net", undefined],
        ["owner-not-in-local-list", "11111@g.us", "111@s.whatsapp.net"],
      ] as const) {
        emitMessage(sock, {
          id,
          remoteJid,
          participant,
          conversation: id === "owner-not-in-local-list" ? "/activation always" : "@123 help",
        });
        await waitForInboundWorkDrained();
      }
      expect(onMessage.mock.calls.map(([msg]) => msg.event.id)).toEqual(["local-collaborator"]);
    } finally {
      await listener.close();
    }
  });

  it.each([{ allowFrom: [] }, { allowFrom: ["", " "] }])(
    "denies an explicitly empty group sender list under open policy: $allowFrom",
    async ({ allowFrom }) => {
      const { onMessage, listener, sock } = await startWebInboxMonitor({
        config: {
          channels: {
            whatsapp: {
              allowFrom: ["+123"],
              groupPolicy: "open",
              groups: { "11111@g.us": { allowFrom } },
            },
          },
        },
      });
      try {
        emitMessage(sock, {
          id: "owner",
          participant: "123@s.whatsapp.net",
          conversation: "@123 help",
        });
        await waitForInboundWorkDrained();
        expect(onMessage).not.toHaveBeenCalled();
        expect(sock.readMessages).not.toHaveBeenCalled();
      } finally {
        await listener.close();
      }
    },
  );

  it("delivery coordinator blocks unauthorized senders outside allowFrom", async () => {
    const config = {
      channels: { whatsapp: { allowFrom: ["+111"] } },
      messages: DEFAULT_MESSAGES_CFG,
    };

    const { onMessage, listener, sock } = await startWebInboxMonitor({ config });

    // Message from unauthorized sender +999 (not in allowFrom)
    emitMessage(sock, {
      id: "unauth1",
      remoteJid: "999@s.whatsapp.net",
      conversation: "unauthorized message",
    });
    await waitForPairingPromptSent(sock, "999@s.whatsapp.net", "+999");

    // Should NOT call onMessage for unauthorized senders
    expect(onMessage).not.toHaveBeenCalled();
    // Should NOT send read receipts for blocked senders (privacy + avoids Baileys Bad MAC churn).
    expect(sock.readMessages).not.toHaveBeenCalled();

    await listener.close();
  });

  it("delivery coordinator applies hot-reloaded dmPolicy to the active listener", async () => {
    const startupConfig = {
      channels: { whatsapp: { dmPolicy: "open", allowFrom: ["*"] } },
      messages: DEFAULT_MESSAGES_CFG,
    };
    const reloadedConfig = {
      channels: { whatsapp: { dmPolicy: "allowlist", allowFrom: ["+111"] } },
      messages: DEFAULT_MESSAGES_CFG,
    };
    mockLoadConfig.mockReturnValue(startupConfig);

    const { onMessage, listener, sock } = await startWebInboxMonitor({
      config: startupConfig,
      loadConfig: () => mockLoadConfig() as Record<string, unknown>,
    });
    mockLoadConfig.mockReturnValue(reloadedConfig);

    emitMessage(sock, {
      id: "hot-reload-block",
      remoteJid: "999@s.whatsapp.net",
      conversation: "should be blocked after reload",
    });
    await waitForInboundWorkDrained();

    expect(onMessage).not.toHaveBeenCalled();
    expect(sock.sendMessage).not.toHaveBeenCalled();
    expect(sock.readMessages).not.toHaveBeenCalled();

    await listener.close();
  });

  it.each([false, true])(
    "uses current DM access when a queued row starts a turn (revoked=%s)",
    async (revoked) => {
      const allowedConfig: OpenClawConfig = {
        channels: { whatsapp: { dmPolicy: "allowlist", allowFrom: ["+999"] } },
      };
      const revokedConfig: OpenClawConfig = {
        channels: { whatsapp: { dmPolicy: "allowlist", allowFrom: ["+111"] } },
      };
      let currentConfig = allowedConfig;
      mockLoadConfig.mockReturnValue(allowedConfig);
      const firstTurn = createDeferred<void>();
      const queuedRowPrepared = createDeferred<void>();
      const work = { pending: 0, held: -1 };
      const dispatched: string[] = [];
      const onMessage = vi.fn(async (msg: WebInboundMessage) => {
        const { inbound } = await prepareWhatsAppInboundContext({
          msg,
          combinedBody: msg.payload.body,
          sender: { id: "+999", e164: "+999" },
          route: {
            agentId: "main",
            channel: "whatsapp",
            accountId: "default",
            sessionKey: "agent:main:whatsapp:direct:fixture",
            mainSessionKey: "agent:main:main",
            lastRoutePolicy: "session",
            matchedBy: "default",
          },
          buildContext: getWhatsAppRuntime().channel.inbound.buildContext,
        });
        if (inbound.channelIngress?.ingress.admission === "dispatch" && msg.event.id) {
          dispatched.push(msg.event.id);
        }
        if (msg.event.id === "lane-head") {
          await firstTurn.promise;
        }
      });
      const { listener, sock } = await startInboxMonitor(onMessage, {
        cfg: allowedConfig,
        loadConfig: () => currentConfig,
        onPendingWorkChanged: (count) => {
          work.pending = count;
          if (count === work.held) {
            queuedRowPrepared.resolve();
          }
        },
      });
      try {
        emitMessage(sock, {
          id: "lane-head",
          remoteJid: "999@s.whatsapp.net",
          conversation: "first",
        });
        await waitForMessageCalls(onMessage, 1);
        await settleInboundWork();
        work.held = work.pending;
        emitMessage(sock, {
          id: "lane-queued",
          remoteJid: "999@s.whatsapp.net",
          conversation: "queued while allowed",
        });
        expect(work.pending).toBe(work.held + 1);
        await queuedRowPrepared.promise;
        expect(onMessage).toHaveBeenCalledTimes(1);
        if (revoked) {
          currentConfig = revokedConfig;
          mockLoadConfig.mockReturnValue(revokedConfig);
          emitMessage(sock, {
            id: "after-revocation",
            remoteJid: "999@s.whatsapp.net",
            conversation: "new request",
          });
        }
        firstTurn.resolve();
        await waitForInboundWorkDrained();
        expect(dispatched).toEqual(revoked ? ["lane-head"] : ["lane-head", "lane-queued"]);
      } finally {
        firstTurn.resolve();
        await listener.close();
      }
    },
  );

  it("delivery coordinator skips read receipts in self-chat mode", async () => {
    const config = {
      channels: { whatsapp: { allowFrom: ["+123"] } },
      messages: DEFAULT_MESSAGES_CFG,
    };

    const { onMessage, listener, sock } = await startWebInboxMonitor({ config });

    emitMessage(sock, { id: "self1", remoteJid: "123@s.whatsapp.net", conversation: "self ping" });
    await waitForMessageCalls(onMessage, 1);

    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(firstInboundPayload(onMessage)).toMatchObject({
      admission: { conversation: { id: "+123" }, ingress: { decision: "allow" } },
      payload: { body: "self ping" },
      platform: { recipientJid: "+123" },
    });
    expect(sock.readMessages).not.toHaveBeenCalled();

    await listener.close();
  });

  it("delivery coordinator skips read receipts when disabled", async () => {
    const { onMessage, listener, sock } = await startWebInboxMonitor({ sendReadReceipts: false });
    emitMessage(sock, {
      id: "rr-off-1",
      remoteJid: "222@s.whatsapp.net",
      conversation: "read receipts off",
    });
    await waitForMessageCalls(onMessage, 1);

    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(sock.readMessages).not.toHaveBeenCalled();

    await listener.close();
  });

  it.each([
    {
      name: "open groups ignore DM allowFrom",
      groupPolicy: "open",
      allowFrom: ["+1234"],
      expectedCalls: 1,
      expectedSender: "+999",
    },
    {
      name: "disabled groups block all senders",
      groupPolicy: "disabled",
      allowFrom: ["+1234"],
      expectedCalls: 0,
    },
    {
      name: "group allowlist blocks unknown senders",
      groupAllowFrom: ["+1234"],
      expectedCalls: 0,
    },
    {
      name: "group allowlist admits listed senders",
      groupAllowFrom: ["+15551234567"],
      participant: "15551234567@s.whatsapp.net",
      expectedCalls: 1,
      expectedSender: "+15551234567",
    },
    {
      name: "group allowlist wildcard admits all",
      groupAllowFrom: ["*"],
      participant: "9999999999@s.whatsapp.net",
      remoteJid: "22222@g.us",
      expectedCalls: 1,
    },
    { name: "empty group allowlist blocks all", expectedCalls: 0 },
  ])(
    "$name",
    async ({
      name,
      groupPolicy = "allowlist",
      allowFrom,
      groupAllowFrom,
      participant = "999@s.whatsapp.net",
      remoteJid,
      expectedCalls,
      expectedSender,
    }) => {
      const { onMessage, listener, sock } = await startWebInboxMonitor({
        config: {
          channels: {
            whatsapp: {
              groupPolicy,
              ...(allowFrom ? { allowFrom } : {}),
              ...(groupAllowFrom ? { groupAllowFrom } : {}),
            },
          },
          messages: groupPolicy === "open" ? DEFAULT_MESSAGES_CFG : TIMESTAMP_OFF_MESSAGES_CFG,
        },
      });
      emitMessage(sock, { id: name, remoteJid, participant, conversation: name });
      await waitForInboundWorkDrained();
      expect(onMessage).toHaveBeenCalledTimes(expectedCalls);
      if (expectedCalls === 1) {
        const payload = firstInboundPayload(onMessage);
        expect(payload.admission?.conversation.kind).toBe("group");
        if (expectedSender) {
          expect(payload.platform.senderE164).toBe(expectedSender);
        }
      }
      await listener.close();
    },
  );
});
