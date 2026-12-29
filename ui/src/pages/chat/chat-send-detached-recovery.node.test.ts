import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { RequestFrame } from "../../../../packages/gateway-protocol/src/schema/frames.js";
import { GATEWAY_STARTUP_ADMISSION_WAIT_MS } from "../../../../packages/gateway-protocol/src/startup-unavailable.js";
import { startConnect, useHandshakeHarness } from "../../api/gateway-handshake.test-support.ts";
import { HealthRespondingWebSocket, wsInstances } from "../../api/gateway-socket.test-support.ts";
import { bindUiTimeouts } from "../../lib/ui-timeouts.ts";
import { gatewaySuccessFrame } from "../../test-helpers/gateway-frames.test-support.ts";
import { getChatAttachmentBlob } from "./attachment-payload-store.ts";
import { createStagedAttachment } from "./chat-delivery-attachments.test-support.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();
const createClient = useHandshakeHarness({ randomUUID });
beforeEach(() => {
  vi.stubGlobal("WebSocket", HealthRespondingWebSocket);
});

it.each([
  ["legacy audio", GATEWAY_STARTUP_ADMISSION_WAIT_MS, undefined],
  ["unchanged", 60_000, undefined],
  ["newer input", 60_000, undefined],
  ["navigation", 60_000, undefined],
  ["account", 60_000, undefined],
  ["unchanged", 90_000, "ui.gateway.startup-admission"],
  ["unchanged", 3_000, "ui.gateway.first-reply"],
] as const)(
  "settles a detached approval without replay after %s at %i ms (%s)",
  async (change, deadline, override) => {
    if (override) {
      onTestFinished(bindUiTimeouts((key) => (key === override ? deadline : undefined)));
    }
    const legacy = change === "legacy audio";
    const message = "/approve approval-123 allow-once";
    const attachment = legacy
      ? { id: "voice", mimeType: "audio/wav", dataUrl: "data:audio/wav;base64,YQ==" }
      : createStagedAttachment("approved-document");
    const bytes = getChatAttachmentBlob(attachment);
    const host = makeChatHost({
      chatMessage: message,
      chatAttachments: [attachment],
      chatRunId: "active-run",
      chatStream: "Waiting for approval",
    });
    const connect = async (recoveryScope: string) => {
      const client = createClient({
        onHello: (hello) => {
          host.hello = hello;
        },
      });
      host.client = client;
      const { ws, connectFrame } = await startConnect(client);
      ws.emitMessage(
        gatewaySuccessFrame(connectFrame.id, {
          type: "hello-ok",
          protocol: 4,
          auth: { role: "operator", scopes: ["operator.admin"], recoveryScope },
          policy: { tickIntervalMs: 1_000 },
          features: { capabilities: legacy ? [] : ["long-operation-receipts-v1"] },
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      return ws;
    };
    const ws = await connect("account-a");
    const sends = () =>
      wsInstances.flatMap((socket) =>
        socket.sent
          .map((frame) => JSON.parse(frame) as RequestFrame)
          .filter((frame) => frame.method === "chat.send"),
      );
    const settled = vi.fn();
    const sending = handleSendChat(host).then(settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(sends()).toHaveLength(1);
    const first = sends()[0]!;
    expect(first.params).not.toHaveProperty("detachedCommand");
    expect(host.chatMessage).toBe("");
    const newer = !legacy && change !== "unchanged";
    const replacement = createStagedAttachment("replacement");
    if (newer) {
      host.chatMessage = "New draft";
      host.chatAttachments = [replacement];
      host.chatError = "Current notice";
    }
    if (change === "navigation") {
      host.sessionKey = "agent:main:other";
    } else if (change === "account") {
      host.connectionEpoch = (host.connectionEpoch ?? 0) + 1;
      await connect("account-b");
    }
    for (let seq = 1; seq < deadline / 1_000; seq++) {
      await vi.advanceTimersByTimeAsync(1_000);
      for (const socket of wsInstances) {
        socket.emitMessage({ type: "event", event: "tick", seq, payload: {} });
      }
    }
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).not.toHaveBeenCalled();
    expect(ws.lastClose).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledOnce();
    await sending;
    expect(ws.lastClose).toEqual(
      legacy ? null : { code: 4000, reason: "gateway first reply timeout" },
    );
    expect(host.chatSubmitGuards?.size).toBe(0);
    expect(host.chatMessage).toBe(newer ? "New draft" : message);
    expect(host.chatAttachments[0]?.id).toBe(newer ? replacement.id : attachment.id);
    if (change === "navigation" || change === "account") {
      expect(host.chatError).toBe("Current notice");
    }
    const saved = Object.values(host.chatComposerFallbackByScope);
    if (change === "navigation") {
      expect(saved).toHaveLength(1);
      expect(saved[0]?.message).toBe(message);
      expect(getChatAttachmentBlob(saved[0]!.attachments[0]!)).toBe(bytes);
    } else {
      expect(saved).toHaveLength(0);
    }
    if (change === "unchanged") {
      expect(getChatAttachmentBlob(host.chatAttachments[0]!)).toBe(bytes);
    }
    ws.emitMessage(gatewaySuccessFrame(first.id, { status: "started", runId: "late" }));
    await vi.advanceTimersByTimeAsync(0);
    await resumeStoredChatOutboxes(host);
    expect(host.chatMessage).toBe(newer ? "New draft" : message);
    expect(sends()).toHaveLength(1);
  },
);
