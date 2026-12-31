/* @vitest-environment jsdom */

import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { expect, it, vi } from "vitest";
import { GatewayPendingRequests } from "../../../../packages/gateway-client/src/pending-request.js";
import type { RequestFrame } from "../../../../packages/gateway-protocol/src/schema/frames.js";
import {
  normalizeStoredQueueItem,
  sameQueuedDeliveryVersion,
} from "../../lib/chat/outbox-store-codec.ts";
import { saveRecording } from "../../lib/chat/recording-target.ts";
import { useFakeClock } from "../../test-helpers/fake-clock.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { makeChatHost, requireRecord } from "./chat-host.test-support.ts";
import { admitHostQueueItems, idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import {
  resumeStoredChatOutboxes,
  retryQueuedChatMessage,
  steerQueuedChatMessage,
} from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();

it.each(["session", "branch", "sibling", "unbound", "unknown", "replay"] as const)(
  "steers during an idle read without losing the original destination (%s)",
  async (change) => {
    if (change === "replay") {
      useFakeClock();
    }
    const visible = "agent:main:main:thread:$Ab";
    const sibling = "agent:main:main:thread:$ab";
    const pending = new GatewayPendingRequests({
      createRequestId: () => "idle",
      createRequestError: () => gatewayRequestError("INVALID_REQUEST", "idle read failed"),
      nowMs: Date.now,
    });
    const frames: RequestFrame[] = [];
    const calls: string[] = [];
    const recording = change === "branch";
    const send = vi.fn((payload: unknown) => {
      calls.push("send");
      const params = requireRecord(payload, "steer");
      if (change === "replay" && calls.filter((event) => event === "send").length === 1) {
        throw new GatewayProtocolRequestTimeoutError({
          method: "chat.send",
          timeoutMs: 30_000,
          requestSent: true,
        });
      }
      if (change === "session" && params.expectedSessionId === "original") {
        throw gatewayRequestError("INVALID_REQUEST", "Session changed");
      }
      return { status: "started", runId: params.idempotencyKey, messageSeq: 1 };
    });
    const host = makeChatHost({
      sessionKey: visible,
      currentSessionId: change === "unknown" ? undefined : "original",
      chatDisplayedLeafEntryId: "anchor",
      client: createTestGatewayClient(async (method, params, options) => {
        if (method === "chat.send") {
          return send(params);
        }
        if (method !== "chat.history") {
          return {};
        }
        const key = requireRecord(params, "idle read").sessionKey;
        calls.push(key === sibling ? "sibling" : "visible");
        if (frames.length) {
          return idleChatHistory(sibling);
        }
        return pending.request(
          { send: (raw) => frames.push(JSON.parse(raw) as RequestFrame) },
          method,
          params,
          options,
        );
      }),
    });
    if (recording) {
      host.chatRunId = "active";
      host.chatAttachments = [
        {
          id: "clip",
          fileName: "mic.wav",
          mimeType: "audio/wav",
          dataUrl:
            "data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQIAAAAAAA==",
          recordedAudio: true,
          recordingRevision: "destination",
          recordingTarget: { runId: crypto.randomUUID(), sessionId: "original", leaf: "anchor" },
        },
      ];
    } else {
      host.chatQueue = (change === "sibling" ? [visible, sibling] : [visible]).map(
        (route, index) => ({
          id: "item-" + index,
          text: "Correction",
          sendRunId: "send-" + index,
          createdAt: index + 1,
          sendState: "waiting-idle",
          sessionKey: visible,
          routingSessionKey: route,
          sessionId:
            change === "unknown" || change === "unbound"
              ? undefined
              : index === 0
                ? "original"
                : "other",
          sendAttempts: 0,
        }),
      );
      admitHostQueueItems(host);
    }
    const draining = recording
      ? handleSendChat(host, undefined, { followUpMode: "queue" })
      : resumeStoredChatOutboxes(host);
    await waitForFast(() => expect(frames).toHaveLength(1));
    expect(frames[0]?.params).toMatchObject({ limit: 1 });
    host.chatRunId = "active";
    const row = host.chatQueue[0]!;
    const steering = steerQueuedChatMessage(host, row.id);
    try {
      await vi.dynamicImportSettled();
      if (recording || change === "unknown") {
        expect(send).not.toHaveBeenCalled();
      } else {
        await waitForFast(() => expect(send).toHaveBeenCalled());
      }
    } finally {
      pending.handleResponse({
        type: "res",
        id: frames[0]!.id,
        ok: true,
        payload: {
          messages: [],
          sessionInfo: {
            key: visible,
            sessionId: "original",
            activeLeafEntryId: "other-branch",
            hasActiveRun: true,
          },
        },
      });
      await Promise.all([draining, steering]);
    }
    if (recording) {
      expect(send).not.toHaveBeenCalled();
      expect(host.chatQueue[0]).toMatchObject({
        id: row.id,
        savedRecording: "local",
        sendState: "failed",
      });
    } else if (change === "session") {
      expect(send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ expectedSessionId: "original", queueMode: "steer" }),
      );
      expect(host.chatQueue[0]).toMatchObject({ text: "Correction", sendState: "failed" });
      await retryQueuedChatMessage(host, row.id, { source: "user" });
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1]?.[0]).toMatchObject({
        expectedSessionId: "original",
        queueMode: "steer",
      });
      expect(host.chatQueue[0]).toMatchObject({
        id: row.id,
        text: "Correction",
        sendState: "failed",
      });
    } else if (change === "unknown") {
      expect(send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "Correction", queueMode: "steer" }),
      );
    } else if (change === "replay") {
      expect(host.chatQueue[0]?.sendState).toBe("waiting-reconnect");
      await vi.advanceTimersByTimeAsync(500);
      await waitForFast(() => expect(send).toHaveBeenCalledTimes(2));
      expect(send.mock.calls[0]?.[0]).toMatchObject({ expectedSessionId: "original" });
      expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    } else if (change === "unbound") {
      expect(send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ expectedSessionId: "original", queueMode: "steer" }),
      );
    } else if (change === "sibling") {
      expect(calls.slice(0, 2)).toEqual(["visible", "send"]);
    }
  },
);

it("only restores an explicit Steer guard paired with its saved conversation", () => {
  const row = {
    id: "message",
    text: "Correction",
    createdAt: 1,
    queueMode: "steer" as const,
    sessionId: "original",
    sendAttempts: 1,
    sendRunId: "send",
  };
  const guarded = normalizeStoredQueueItem({ ...row, guardedSteer: true });
  expect(guarded).toMatchObject({ guardedSteer: true, sessionId: "original" });
  expect(sameQueuedDeliveryVersion({ ...guarded!, guardedSteer: undefined }, guarded!)).toBe(false);
  expect(saveRecording(guarded!, "local").guardedSteer).toBeUndefined();
  for (const fields of [
    {},
    { guardedSteer: "true" },
    { guardedSteer: true, sessionId: undefined },
    { guardedSteer: true, queueMode: undefined },
  ]) {
    expect(normalizeStoredQueueItem({ ...row, ...fields })?.guardedSteer).toBeUndefined();
  }
});
