import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import type { RequestFrame } from "../../../../packages/gateway-protocol/src/schema/frames.js";
import { GATEWAY_STARTUP_ADMISSION_WAIT_MS } from "../../../../packages/gateway-protocol/src/startup-unavailable.js";
import { startConnect, useHandshakeHarness } from "../../api/gateway-handshake.test-support.ts";
import { HealthRespondingWebSocket, wsInstances } from "../../api/gateway-socket.test-support.ts";
import { gatewaySuccessFrame } from "../../test-helpers/gateway-frames.test-support.ts";
import { getChatAttachmentBlob } from "./attachment-payload-store.ts";
import { createStagedAttachment } from "./chat-delivery-attachments.test-support.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { resumeStoredChatOutboxes, retryQueuedChatMessage } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { startupAdmissionResponse } from "./chat-startup-response.test-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();
const createClient = useHandshakeHarness({ randomUUID });
beforeEach(() => {
  vi.stubGlobal("WebSocket", HealthRespondingWebSocket);
});

it.each(["known", "learned", "late", "refused"])("holds a timed-out reset (%s)", async (mode) => {
  const client = createClient({ clientName: "openclaw-control-ui" });
  const settings = Promise.withResolvers<boolean>();
  const host = makeChatHost({ client, pendingSettingsPatches: { "agent:main": settings.promise } });
  host.currentSessionId = mode === "known" || mode === "refused" ? "base" : undefined;
  host.confirmConversationReset = vi.fn(async () => {
    host.currentSessionId = mode === "late" ? undefined : mode === "refused" ? "other" : "base";
    return true;
  });
  const { ws, connectFrame: hello } = await startConnect(client);
  ws.emitMessage(gatewaySuccessFrame(hello.id, { ...host.hello, auth: { recoveryScope: "test" } }));
  await vi.advanceTimersByTimeAsync(0);
  setInterval(() => ws.emitMessage({ type: "event", event: "tick" }), 4_000);
  const sending = handleSendChat(host, "/reset");
  await vi.waitFor(() => expect(host.chatQueue[0]?.sendState).toBe("waiting-model"));
  host.currentSessionId = mode === "late" ? "base" : "other";
  settings.resolve(true);
  await vi.advanceTimersByTimeAsync(GATEWAY_STARTUP_ADMISSION_WAIT_MS - 1);
  const sends = () => ws.sent.map((s) => JSON.parse(s)).filter((f) => f.method === "chat.send");
  const [first] = sends();
  void (mode === "refused" && ws.emitMessage(startupAdmissionResponse(first, false)));
  await Promise.all([sending, vi.advanceTimersByTimeAsync(2_001)]);
  await resumeStoredChatOutboxes(host);
  expect(host.chatQueue).toMatchObject([{ sendAttempts: 1, sendState: "held", sessionId: "base" }]);
  expect(host.chatQueue[0]?.sendError).toMatch(/reset may have completed.*Check the conversation/);
  expect(host.confirmConversationReset).toHaveBeenCalledOnce();
  expect(sends()).toMatchObject([{ params: { message: "/reset", expectedSessionId: "base" } }]);
  vi.spyOn(ws, "send").mockImplementation((data) => ws.sent.push(data));
  const retry = retryQueuedChatMessage(host, host.chatQueue[0]!.id, { source: "user" });
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(80_000);
  expect([ws.lastClose, JSON.parse(ws.sent.at(-1)!).method]).toEqual([null, "health.ping"]);
  expect(sends().map((f) => f.params)).toEqual([first.params, first.params]);
  ws.emitMessage(gatewaySuccessFrame(sends()[1].id, { runId: first.params.idempotencyKey }));
  await retry;
  expect(host.confirmConversationReset).toHaveBeenCalledTimes(2);
  expect(host.chatQueue).toEqual([]);
});

it.each(["legacy audio", "unchanged", "newer input", "navigation", "account"])(
  "settles a detached approval without replay after %s",
  async (change) => {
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
    const deadline = legacy ? GATEWAY_STARTUP_ADMISSION_WAIT_MS : 60_000;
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
    expect(ws.lastClose).toBeNull();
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
