import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { RequestFrame } from "../../../../packages/gateway-protocol/src/schema/frames.js";
import { GATEWAY_STARTUP_ADMISSION_WAIT_MS } from "../../../../packages/gateway-protocol/src/startup-unavailable.js";
import { startConnect, useHandshakeHarness } from "../../api/gateway-handshake.test-support.ts";
import { HealthRespondingWebSocket, wsInstances } from "../../api/gateway-socket.test-support.ts";
import { gatewaySuccessFrame } from "../../test-helpers/gateway-frames.test-support.ts";
import { getChatAttachmentBlob } from "./attachment-payload-store.ts";
import { createStagedAttachment } from "./chat-delivery-attachments.test-support.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { reconcilePendingInputPage } from "./chat-pending-inputs.ts";
import { resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { startupAdmissionResponse } from "./chat-startup-response.test-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();
const createClient = useHandshakeHarness({ randomUUID });

it.each(["silent", "late", "native", "normal ticks", "lost ping", "lost", "refused", "new leaf"])(
  "settles one confirmed reset (%s)",
  async (scenario) => {
    const silent = scenario === "silent";
    const regular = scenario === "normal ticks";
    if (scenario === "native") {
      Object.assign(window, {
        __OPENCLAW_NATIVE_EMBED__: { platform: "android", formFactor: "phone" },
      });
    }
    if (!silent && scenario !== "lost ping") {
      vi.stubGlobal("WebSocket", HealthRespondingWebSocket);
    }
    const client = createClient({ clientName: "openclaw-control-ui" });
    const confirmConversationReset = vi.fn(async () => true);
    const host = makeChatHost({ client, chatMessage: "/reset", confirmConversationReset });
    const { ws, connectFrame } = await startConnect(client);
    const auth = { ...host.hello?.auth, recoveryScope: "test" };
    ws.emitMessage(gatewaySuccessFrame(connectFrame.id, { ...host.hello, auth }));
    await vi.advanceTimersByTimeAsync(0);
    expect(client.managesInitialHistoryTimeout).toBe(scenario !== "native");
    const tick = () => ws.emitMessage({ type: "event", event: "tick" });
    const timer = silent ? undefined : setInterval(tick, regular ? 30_000 : 4_000);
    if (regular) {
      await vi.advanceTimersByTimeAsync(16_000);
    }
    const changedLeaf = scenario === "new leaf";
    if (changedLeaf) {
      host.currentSessionId = "existing-chat";
      host.chatDisplayedLeafEntryId = "confirmed-branch";
    }
    const sending = handleSendChat(host);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    const sends = () => ws.sent.map((s) => JSON.parse(s)).filter((f) => f.method === "chat.send");
    const [{ id, params }] = sends();
    expect(params.message).toBe("/reset");
    const runId = params.idempotencyKey;
    const refused = scenario === "refused";
    if (refused || changedLeaf) {
      const refusal = startupAdmissionResponse(sends()[0], false);
      refusal.error!.retryAfterMs = GATEWAY_STARTUP_ADMISSION_WAIT_MS + 1_000;
      ws.emitMessage(refusal);
      if (changedLeaf) {
        expect(params.expectedLeafEntryId).toBe("confirmed-branch");
        host.chatDisplayedLeafEntryId = "another-branch";
      }
    }
    const wait =
      scenario === "lost" || refused || changedLeaf
        ? GATEWAY_STARTUP_ADMISSION_WAIT_MS + 1_000
        : silent
          ? 40_000
          : 80_000;
    await vi.advanceTimersByTimeAsync(wait);
    clearInterval(timer);
    if (scenario === "lost ping" || scenario === "late") {
      expect(ws.sent.filter((s) => JSON.parse(s).method === "health.ping")).toHaveLength(1);
    }
    if (changedLeaf) {
      expect(sends().map((frame) => frame.params.expectedLeafEntryId)).toEqual([
        "confirmed-branch",
      ]);
      expect(host.chatQueue[0]).toMatchObject({ sendRunId: runId, sendState: "held" });
    } else if (refused) {
      expect(sends()).toHaveLength(2);
      const retry = sends()[1];
      expect(retry.id).not.toBe(id);
      expect(retry.params).toEqual(params);
      ws.emitMessage(gatewaySuccessFrame(retry.id, { runId, status: "started" }));
      await vi.advanceTimersByTimeAsync(0);
    } else if (scenario !== "lost") {
      ws.emitMessage(gatewaySuccessFrame(id, { runId, status: silent ? "ok" : "started" }));
    } else {
      expect(host.chatQueue[0]).toMatchObject({ sendRunId: runId, sendState: "held" });
      reconcilePendingInputPage(host, undefined, [
        { runId, state: "consumed", consumedByEventId: "saved" },
      ]);
    }
    await sending;
    expect(host.chatQueue).toHaveLength(changedLeaf ? 1 : 0);
    expect(confirmConversationReset).toHaveBeenCalledOnce();
    expect(sends()).toHaveLength(refused ? 2 : 1);
    expect(wsInstances).toHaveLength(1);
  },
);

it.each(["legacy audio", "unchanged", "newer input", "navigation", "account"])(
  "settles a detached approval without replay after %s",
  async (change) => {
    vi.stubGlobal("WebSocket", HealthRespondingWebSocket);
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
