/* @vitest-environment jsdom */

import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { GatewayPendingRequests } from "../../../../packages/gateway-client/src/pending-request.js";
import type { RequestFrame } from "../../../../packages/gateway-protocol/src/schema/frames.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { normalizeStoredQueueItem } from "../../lib/chat/outbox-store-codec.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { useFakeClock } from "../../test-helpers/fake-clock.ts";
import { createTestGatewayClient as clientWithRequest } from "../../test-helpers/gateway-client.ts";
import {
  retryableGatewayError as unavailable,
  gatewayRequestError,
} from "../../test-helpers/gateway-errors.test-support.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { reloadChatDocumentStorage } from "./chat-delivery-attachments.test-support.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost, requestCalls, requireRecord } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { admitHostQueueItems, idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { markQueuedChatSendsWaitingForReconnect } from "./chat-queue-reconnect.ts";
import { removeQueuedMessage, updateQueuedMessage } from "./chat-queue.ts";
import { retryQueuedChatMessage, resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import {
  captureDurableChatAttachments,
  hydrateDurableComposerAttachments,
} from "./durable-composer-persistence.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { prepareOutboxPayload } from "./outbox-payloads.ts";
import { captureRecording } from "./recording-binding.ts";
useChatSendBrowserFixture();

function requestTimeout(method: string) {
  return new GatewayProtocolRequestTimeoutError({ method, timeoutMs: 30_000, requestSent: true });
}
function failStorage() {
  vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
    throw new Error("quota");
  });
}
function started(params: unknown) {
  return {
    runId: requireRecord(params, "send payload").idempotencyKey,
    status: "started",
    messageSeq: 1,
  };
}
function waitingInput(id: string, text: string, sendRunId: string): ChatQueueItem {
  return {
    id,
    text,
    sendRunId,
    createdAt: 1,
    sendState: "waiting-reconnect",
    sessionKey: "agent:main",
  };
}
function expectDrained(host: ReturnType<typeof makeChatHost>) {
  expect(host.chatQueue).toEqual([]);
  expect(listStoredChatOutboxes(host)).toStrictEqual([]);
}

describe("transient outbox delivery recovery", () => {
  it.each([
    [undefined, "waiting-reconnect"],
    [null, "waiting-reconnect"],
    ["anchor", "held"],
  ] as const)(
    "restores an older interrupted outbox with leaf %s without inventing a target",
    (leaf, state) => {
      const saved = {
        id: "queued",
        text: "Original question",
        createdAt: 1,
        sessionId: "original",
        sendRunId: "original-run",
        sendAttempts: 1,
        sendState: "sending",
        ...(leaf !== undefined ? { expectedLeafEntryId: leaf } : {}),
      };
      const restored = normalizeStoredQueueItem(saved);
      expect(restored).toMatchObject({ ...saved, sendState: state });
      expect(restored?.expectedLeafEntryId).toBe(leaf);
      expect(normalizeStoredQueueItem(restored)).toEqual(restored);
    },
  );

  it.each(["quota", "ack", "lost ack"] as const)(
    "commits the reviewed key and leaf before writing a frame (%s)",
    async (scenario) => {
      const pending = new GatewayPendingRequests({
        createRequestId: () => "wire",
        createRequestError: (error) => new GatewayRequestError(error),
        nowMs: Date.now,
      });
      const frames: RequestFrame[] = [];
      let stored: ChatQueueItem | undefined;
      const history = {
        messages: [{ role: "assistant", content: "Previous" }],
        sessionId: "original",
        sessionInfo: {
          ...idleChatHistory().sessionInfo,
          sessionId: "original",
          activeLeafEntryId: "anchor",
          lifecycleRevision: "one",
        },
      };
      let reject = true;
      const host = makeChatHost({
        currentSessionId: "original",
        chatMessage: "Keep this",
        client: clientWithRequest((method, params, options) => {
          if (method !== "chat.send") {
            return Promise.resolve(history);
          }
          if (reject) {
            reject = false;
            return Promise.reject(
              new GatewayRequestError({ code: "INVALID_REQUEST", message: "Rejected" }),
            );
          }
          const write = sessionStorage.setItem.bind(sessionStorage);
          const quota = vi.spyOn(sessionStorage, "setItem").mockImplementation((key, value) => {
            if (scenario === "quota" && value.includes("anchor")) {
              throw new DOMException("quota exceeded", "QuotaExceededError");
            }
            write(key, value);
          });
          return pending
            .request(
              {
                send(raw) {
                  frames.push(JSON.parse(raw));
                  stored = listStoredChatOutboxes(host)[0]?.queue[0];
                  if (scenario === "ack") {
                    pending.handleResponse({
                      type: "res",
                      id: frames[0]!.id,
                      ok: true,
                      payload: started(params),
                    });
                  } else {
                    pending.flush(new Error("gateway closed (1006)"));
                  }
                },
              },
              method,
              params,
              options,
            )
            .finally(() => quota.mockRestore());
        }),
      });
      await loadChatHistory(host, { deferBranches: true });
      await handleSendChat(host);
      const failed = host.chatQueue[0]!;
      expect(failed.sendState).toBe("failed");
      host.chatMessage = "New draft";
      await retryQueuedChatMessage(host, failed.id, { source: "user" });
      expect(host.chatMessage).toBe("New draft");
      if (scenario === "quota") {
        expect(frames).toHaveLength(0);
        expect(host.chatQueue[0]?.text).toBe("Keep this");
        return;
      }
      expect(frames).toHaveLength(1);
      const key = requireRecord(frames[0]!.params, "reviewed").idempotencyKey;
      expect(key).not.toBe(failed.sendRunId);
      expect(stored).toMatchObject({
        sendRunId: key,
        expectedLeafEntryId: "anchor",
        sessionId: "original",
        text: "Keep this",
      });
      if (scenario === "ack") {
        expectDrained(host);
        return;
      }
      reloadChatDocumentStorage([]);
      const restored = makeChatHost({
        currentSessionId: "original",
        chatDisplayedLeafEntryId: "other",
        requestHandlers: {
          "chat.history": {
            ...history,
            sessionInfo: { ...history.sessionInfo, activeLeafEntryId: "other" },
          },
        },
      });
      onTestFinished(chatOutboxOwner(restored).subscribe(restored));
      await resumeStoredChatOutboxes(restored);
      expect(requestCalls(restored.request, "chat.send")).toHaveLength(0);
      expect(restored.chatQueue[0]).toMatchObject({
        sendRunId: key,
        expectedLeafEntryId: "anchor",
        sendState: "held",
      });
    },
  );

  it("does not replay a written reviewed frame after losing its acknowledgement", async () => {
    const frames: RequestFrame[] = [];
    const issued = Promise.withResolvers<void>();
    const pending = new GatewayPendingRequests({
      createRequestId: () => "request",
      createRequestError: (error) => new GatewayRequestError(error),
      nowMs: Date.now,
    });
    let first = true;
    const host = makeChatHost({
      currentSessionId: "original",
      chatDisplayedLeafEntryId: "anchor",
      chatMessage: "Original question",
      client: clientWithRequest((method, params, options) => {
        if (method !== "chat.send") {
          return Promise.resolve({
            messages: [{ role: "assistant", content: "Prior" }],
            sessionId: "original",
            sessionInfo: {
              ...idleChatHistory().sessionInfo,
              sessionId: "original",
              activeLeafEntryId: "anchor",
              lifecycleRevision: "one",
            },
          });
        }
        if (first) {
          first = false;
          return Promise.reject(
            new GatewayRequestError({ code: "INVALID_REQUEST", message: "Rejected" }),
          );
        }
        return pending.request(
          {
            send(raw) {
              frames.push(JSON.parse(raw));
              issued.resolve();
            },
          },
          method,
          params,
          options,
        );
      }),
    });
    await loadChatHistory(host, { deferBranches: true });
    await handleSendChat(host);
    const failed = host.chatQueue[0]!;
    expect(failed.sendState).toBe("failed");

    const retry = retryQueuedChatMessage(host, failed.id, { source: "user" });
    await Promise.race([issued.promise, retry]);
    expect(frames).toHaveLength(1);
    host.connected = false;
    markQueuedChatSendsWaitingForReconnect(host);
    pending.flush(new Error("gateway closed (1006)"));
    await retry;
    host.connected = true;
    host.connectionEpoch++;
    host.chatDisplayedLeafEntryId = "other";
    await resumeStoredChatOutboxes(host);
    expect(frames).toHaveLength(1);
    expect(host.chatQueue[0]).toMatchObject({
      sendState: "held",
      expectedLeafEntryId: "anchor",
      sendRunId: requireRecord(frames[0]!.params, "frame").idempotencyKey,
    });
  });

  it("does not infer that an unqualified media failure is safe to repeat after reload", async () => {
    const send = vi
      .fn(started)
      .mockRejectedValueOnce(gatewayRequestError("UNAVAILABLE", "Failed to prepare attachments"));
    const host = makeChatHost({
      currentSessionId: "original",
      chatDisplayedLeafEntryId: "anchor",
      chatMessage: "",
      chatAttachments: [
        {
          id: "clip",
          fileName: "voice.wav",
          mimeType: "audio/wav",
          recordedAudio: true,
          recordingRevision: "recorded",
          dataUrl:
            "data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQIAAAAAAA==",
        },
      ],
      requestHandlers: { "chat.send": send },
    });
    await handleSendChat(host);
    const held = host.chatQueue[0]!;
    expect(held.attachmentPayload).toBeDefined();
    reloadChatDocumentStorage(held.attachments ?? []);
    const restored = makeChatHost({
      currentSessionId: "original",
      chatDisplayedLeafEntryId: "anchor",
      requestHandlers: {
        "chat.send": send,
        "chat.history": { ...idleChatHistory(), sessionId: "original", inputReceipts: [] },
      },
    });
    onTestFinished(chatOutboxOwner(restored).subscribe(restored));
    await resumeStoredChatOutboxes(restored);
    await retryQueuedChatMessage(restored, held.id, { source: "user" });
    expect(send).toHaveBeenCalledOnce();
    expect(restored.chatQueue[0]).toMatchObject({
      sendState: "failed",
      recordingResult: "local",
      sendRunId: held.sendRunId,
      expectedLeafEntryId: "anchor",
      attachmentPayload: held.attachmentPayload,
    });
  });

  it("retries a known unsent guarded input only on its original branch", async () => {
    const send = vi.fn(started).mockRejectedValueOnce(
      new GatewayProtocolRequestTimeoutError({
        method: "chat.send",
        timeoutMs: 1000,
        requestSent: false,
      }),
    );
    const host = makeChatHost({
      currentSessionId: "original",
      chatDisplayedLeafEntryId: "anchor",
      chatMessage: "Keep me",
      requestHandlers: {
        "chat.send": send,
        "chat.history": {
          ...idleChatHistory(),
          sessionId: "original",
          sessionInfo: {
            ...idleChatHistory().sessionInfo,
            sessionId: "original",
            activeLeafEntryId: "anchor",
          },
        },
      },
    });
    await handleSendChat(host);
    const held = host.chatQueue[0]!;
    expect(held).toMatchObject({
      sendAttempts: 0,
      sendState: "held",
      expectedLeafEntryId: "anchor",
    });
    host.chatDisplayedLeafEntryId = "other";
    await retryQueuedChatMessage(host, held.id, { source: "user" });
    expect(send).toHaveBeenCalledOnce();
    host.chatDisplayedLeafEntryId = "anchor";
    await retryQueuedChatMessage(host, held.id, { source: "user" });
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    expectDrained(host);
  });

  it.each(["idle", "concurrent", "busy", "branch change", "discard"] as const)(
    "checks queued text after guarded text settlement without another push (%s)",
    async (scenario) => {
      const send = vi.fn(started).mockRejectedValueOnce(
        gatewayRequestError("UNAVAILABLE", "Chat history is rebuilding. Try again shortly.", {
          retryable: true,
          retryAfterMs: 250,
          details: { method: "chat.send" },
        }),
      );
      const host = makeChatHost({
        currentSessionId: "original",
        chatDisplayedLeafEntryId: "anchor",
        chatMessage: "Earlier text",
        requestHandlers: { "chat.send": send },
      });
      await handleSendChat(host);
      const held = host.chatQueue[0]!;
      expect(held.sendState).toBe("held");
      reloadChatDocumentStorage(held.attachments ?? []);
      let consumed = false;
      const idle = idleChatHistory();
      const history = vi.fn((params: unknown) => {
        const ids = requireRecord(params, "history").inputRunIds;
        return {
          ...idle,
          sessionId: "original",
          sessionInfo: {
            ...idle.sessionInfo,
            sessionId: "original",
            activeLeafEntryId: consumed && scenario === "branch change" ? "sibling" : "anchor",
            ...(consumed && scenario === "busy" ? { hasActiveRun: true, status: "running" } : {}),
          },
          inputReceipts:
            consumed && Array.isArray(ids) && ids.includes(held.sendRunId)
              ? [{ runId: held.sendRunId, state: "consumed" }]
              : [],
        };
      });
      const restored = makeChatHost({
        currentSessionId: "original",
        chatDisplayedLeafEntryId: "anchor",
        requestHandlers: { "chat.send": send, "chat.history": history },
      });
      onTestFinished(chatOutboxOwner(restored).subscribe(restored));
      await resumeStoredChatOutboxes(restored);
      const check = () => retryQueuedChatMessage(restored, held.id, { source: "user" });
      await check();
      restored.chatMessage = "Next question";
      await handleSendChat(restored);
      await check();
      expect(send).toHaveBeenCalledOnce();
      const next = restored.chatQueue[1]!;
      expect(next).toMatchObject({ sendState: "waiting-idle", text: "Next question" });
      if (scenario === "discard") {
        expect(removeQueuedMessage(restored, next.id, { discard: true })).toBe("removed");
      }
      consumed = true;
      await Promise.all(scenario === "concurrent" ? [check(), check()] : [check()]);
      expect(restored.chatQueue.some((row) => row.id === held.id)).toBe(false);
      if (scenario === "busy" || scenario === "branch change" || scenario === "discard") {
        expect(send).toHaveBeenCalledOnce();
        expect(restored.chatQueue.map((row) => row.id)).toEqual(
          scenario === "discard" ? [] : [next.id],
        );
        return;
      }
      await waitForFast(() => expect(send).toHaveBeenCalledTimes(2));
      expect(send.mock.calls[1]?.[0]).toMatchObject({
        message: "Next question",
        idempotencyKey: next.sendRunId,
        sessionId: "original",
        expectedLeafEntryId: "anchor",
      });
      expectDrained(restored);
    },
  );

  it.each(["exact", "suffix", "unrelated", "sibling", "stale"] as const)(
    "checks the active history path before waking a follow-up (%s)",
    async (scenario) => {
      const send = vi.fn(started).mockRejectedValueOnce(
        gatewayRequestError("UNAVAILABLE", "Chat history is rebuilding. Try again shortly.", {
          retryable: true,
          retryAfterMs: 250,
          details: { method: "chat.send" },
        }),
      );
      const host = makeChatHost({
        currentSessionId: "original",
        chatDisplayedLeafEntryId: "budget-leaf",
        chatMessage: "Question",
        requestHandlers: { "chat.send": send },
      });
      await handleSendChat(host);
      const held = host.chatQueue[0]!;
      expect(held.sendState).toBe("held");
      const runId = held.sendRunId!;
      reloadChatDocumentStorage([]);
      let settled = false;
      const history = (params: unknown) => {
        const ids = requireRecord(params, "history").inputRunIds;
        const idle = idleChatHistory();
        const anchor = {
          role: "assistant",
          content: "Prior",
          __openclaw: { id: settled && scenario === "sibling" ? "other" : "budget-leaf", seq: 1 },
        };
        return {
          ...idle,
          sessionId: "original",
          sessionInfo: {
            ...idle.sessionInfo,
            sessionId: "original",
            activeLeafEntryId: settled ? "reply-leaf" : "budget-leaf",
            activeRunIds: [],
            lastRunId: settled ? runId : undefined,
          },
          messages: settled
            ? [
                anchor,
                {
                  role: "user",
                  content: "Question",
                  __openclaw: {
                    id: "confirmed-clip",
                    seq: 2,
                    idempotencyKey: scenario === "exact" ? runId : runId + ":user",
                  },
                },
                {
                  role: "assistant",
                  content: "Answer",
                  stopReason: "stop",
                  __openclaw: {
                    id: "reply-leaf",
                    seq: 3,
                    runId: scenario === "unrelated" ? "different" : runId,
                  },
                },
              ]
            : [anchor],
          inputReceipts:
            settled && Array.isArray(ids) && ids.includes(runId)
              ? [
                  {
                    runId,
                    state: "consumed",
                    consumedByEventId: scenario === "stale" ? "other" : "confirmed-clip",
                  },
                ]
              : [],
        };
      };
      const restored = makeChatHost({
        currentSessionId: "original",
        chatDisplayedLeafEntryId: "budget-leaf",
        requestHandlers: { "chat.history": history, "chat.send": send },
      });
      onTestFinished(chatOutboxOwner(restored).subscribe(restored));
      await resumeStoredChatOutboxes(restored);
      const check = () => retryQueuedChatMessage(restored, held.id, { source: "user" });
      await check();
      restored.chatMessage = "Next question";
      await handleSendChat(restored);
      const next = restored.chatQueue[1]!;
      expect(next.sendState).toBe("waiting-idle");
      settled = true;
      await check();
      expect(restored.chatDisplayedLeafEntryId).toBe("reply-leaf");
      if (scenario === "exact" || scenario === "suffix") {
        expect(send).toHaveBeenCalledTimes(2);
        expect(send.mock.calls[1]?.[0]).toMatchObject({
          message: "Next question",
          idempotencyKey: next.sendRunId,
          sessionId: "original",
          expectedLeafEntryId: "reply-leaf",
        });
        expectDrained(restored);
      } else {
        expect(send).toHaveBeenCalledOnce();
        expect(restored.chatQueue.some((row) => row.id === next.id)).toBe(true);
      }
    },
  );

  it("checks delivery rather than replaying guarded text after a rebuild refusal", async () => {
    useFakeClock();
    const send = vi.fn(started).mockRejectedValueOnce(
      gatewayRequestError("UNAVAILABLE", "Chat history is rebuilding. Try again shortly.", {
        retryable: true,
        retryAfterMs: 250,
        details: { method: "chat.send" },
      }),
    );
    const receipt: { consumed?: string } = {};
    const history = vi.fn((params: unknown) => {
      const ids = requireRecord(params, "history").inputRunIds;
      const { consumed } = receipt;
      return {
        ...idleChatHistory(),
        sessionId: "original",
        inputReceipts:
          consumed && Array.isArray(ids) && ids.includes(consumed)
            ? [{ runId: consumed, state: "consumed" }]
            : [],
      };
    });
    const host = makeChatHost({
      currentSessionId: "original",
      chatDisplayedLeafEntryId: "anchor",
      chatMessage: "My question",
      requestHandlers: { "chat.send": send, "chat.history": history },
    });
    await handleSendChat(host);
    const held = host.chatQueue[0]!;
    expect(held).toMatchObject({
      sendState: "held",
      sendAttempts: 1,
      sessionId: "original",
      expectedLeafEntryId: "anchor",
    });
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      idempotencyKey: held.sendRunId,
      expectedLeafEntryId: "anchor",
      sessionId: "original",
    });

    expect(held.text).toBe("My question");

    expect(listStoredChatOutboxes(host)[0]?.queue[0]).toMatchObject({
      sendState: "held",
      sendRunId: held.sendRunId,
      expectedLeafEntryId: "anchor",
      sessionId: "original",
    });
    reloadChatDocumentStorage(held.attachments ?? []);
    const restored = makeChatHost({
      currentSessionId: "original",
      chatDisplayedLeafEntryId: "different",
      requestHandlers: { "chat.send": send, "chat.history": history },
    });
    onTestFinished(chatOutboxOwner(restored).subscribe(restored));

    await vi.advanceTimersByTimeAsync(2000);

    await resumeStoredChatOutboxes(restored);

    await retryQueuedChatMessage(restored, held.id, { source: "user" });
    expect(restored.chatQueue[0]).toMatchObject({
      sendRunId: held.sendRunId,
      expectedLeafEntryId: "anchor",
      sendState: "held",
    });
    expect(history).toHaveBeenCalledWith(
      expect.objectContaining({ inputRunIds: [held.sendRunId] }),
    );
    receipt.consumed = held.sendRunId;
    await retryQueuedChatMessage(restored, held.id, { source: "user" });
    expect(send).toHaveBeenCalledOnce();
    expectDrained(restored);
  });
  it.each([
    "accepted",
    "queued",
    "not-sent",
    "local-only",
    "cancelled",
    "interrupted",
    "quota",
    "stale",
    "reload",
    "anchored",
    "in-flight",
    "retirement",
    "shared draft",
    "old gateway quota",
    "healthy",
  ])("settles one bound voice attempt: %s", async (scenario) => {
    const send = vi.fn(started);
    const healthy =
      scenario === "healthy" || scenario === "anchored" || scenario === "shared draft";
    if (scenario === "in-flight") {
      send.mockImplementationOnce((params) => ({ ...started(params), status: "in_flight" }));
    } else if (!healthy) {
      send.mockRejectedValueOnce(unavailable());
    }
    const recover = vi.fn(() => {
      if (scenario === "retirement") {
        failStorage();
      }
      return {
        status:
          scenario === "quota" || scenario === "retirement"
            ? "not-sent"
            : scenario === "reload"
              ? "local-only"
              : scenario === "in-flight"
                ? "accepted"
                : scenario,
      };
    });
    const sessionKey = "agent:main:voice";
    const leaf = scenario === "anchored" ? "recorded-here" : null;
    const cursor = leaf
      ? btoa(
          JSON.stringify({
            version: 1,
            agentId: "main",
            sessionId: "original",
            generation: "b".repeat(32),
            lastSeq: 7,
          }),
        )
      : undefined;
    const history = {
      ...idleChatHistory(sessionKey),
      deltaCursor: cursor,
      sessionId: "original",
      sessionInfo: {
        ...idleChatHistory(sessionKey).sessionInfo,
        sessionId: "original",
        agentId: "main",
        activeLeafEntryId: leaf,
        lifecycleRevision: "life",
      },
    };
    const host = makeChatHost({
      sessionKey,
      currentSessionId: "original",
      chatMessage: "",
      selfUser: { id: "owner", name: "Owner" },
      hello: gatewayHelloForMethods(["chat.send", "chat.history", "chat.recording.recover"]),
      requestHandlers: {
        "chat.send": send,
        "chat.recording.recover": recover,
        "chat.history": history,
      },
    });
    await loadChatHistory(host);
    const meta = captureRecording(host, "b".repeat(43));
    expect(meta?.binding).toBeDefined();
    host.chatAttachments = [
      {
        id: "mic",
        fileName: "voice.wav",
        mimeType: "audio/wav",
        recordedAudio: true,
        recordingRevision: meta!.tag,
        recordingBinding: meta!.binding,
        dataUrl:
          "data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQIAAAAAAA==",
      },
    ];
    if (scenario === "old gateway quota") {
      host.hello = gatewayHelloForMethods(["chat.send", "chat.history"]);
      const clip = host.chatAttachments[0]!;
      delete clip.recordingBinding;
      clip.recordingRevision = "b".repeat(43);
      failStorage();
      await handleSendChat(host);
      expect(host.chatAttachments[0]?.unsavedRecording).toBeTypeOf("function");
      await handleSendChat(host);
      expect(send).toHaveBeenCalledOnce();
      expect(recover).not.toHaveBeenCalled();
      expect(host.chatQueue).toMatchObject([{ recordingResult: "unsaved" }]);
      host.chatAttachments[0]?.unsavedRecording?.();
      return;
    }
    if (scenario === "shared draft") {
      const saved = captureDurableChatAttachments(host.chatAttachments)![0]!;
      const restored = await hydrateDurableComposerAttachments([
        { ...saved, blob: new Blob([saved.blob], { type: saved.mimeType }) },
      ]);
      expect(restored[0]).toMatchObject({
        recordingBinding: meta!.binding,
        recordingRevision: meta!.tag,
        dataUrl: host.chatAttachments[0]!.dataUrl,
      });
      expect(restored[0]!.id).not.toBe("mic");
      await handleSendChat(host);
      expect(send).toHaveBeenCalledOnce();
      const peer = makeChatHost({
        sessionKey,
        currentSessionId: "original",
        chatMessage: "",
        chatAttachments: restored,
        selfUser: host.selfUser,
        hello: host.hello,
        requestHandlers: {
          "chat.send": send,
          "chat.history": {
            ...history,
            sessionInfo: { ...history.sessionInfo, activeLeafEntryId: "later" },
          },
        },
      });
      await loadChatHistory(peer);
      expect(peer.chatDisplayedLeafEntryId).toBe("later");
      await handleSendChat(peer);
      expect(send).toHaveBeenCalledOnce();
      expect(peer.chatQueue[0]).toMatchObject({
        recordingResult: "local",
        attachments: [{ recordingBinding: meta!.binding }],
      });
      return;
    }
    if (scenario === "reload") {
      send
        .mockReset()
        .mockImplementation(started)
        .mockImplementationOnce(() => {
          host.connected = false;
          markQueuedChatSendsWaitingForReconnect(host);
          throw unavailable();
        });
      await handleSendChat(host);
      expect(send).toHaveBeenCalledOnce();
      expect(recover).not.toHaveBeenCalled();
      const held = host.chatQueue[0]!;
      host.chatMessage = "Next question";
      await handleSendChat(host);
      expect(host.chatQueue).toHaveLength(2);
      reloadChatDocumentStorage(held.attachments ?? []);
      const restored = makeChatHost({
        sessionKey,
        currentSessionId: "original",
        selfUser: host.selfUser,
        hello: host.hello,
        requestHandlers: {
          "chat.history": history,
          "chat.send": send,
          "chat.recording.recover": recover,
        },
      });
      onTestFinished(chatOutboxOwner(restored).subscribe(restored));
      await loadChatHistory(restored);
      await Promise.all([resumeStoredChatOutboxes(restored), resumeStoredChatOutboxes(restored)]);
      expect(recover).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ idempotencyKey: held.sendRunId, sessionId: "original" }),
      );
      await waitForFast(() => expect(send).toHaveBeenCalledTimes(2));
      expect(send.mock.calls[1]?.[0]).toMatchObject({
        message: "Next question",
        sessionId: "original",
      });
      expect(restored.chatQueue).toMatchObject([
        { recordingResult: "local", sendRunId: held.sendRunId },
      ]);
      return;
    }
    if (scenario === "quota") {
      failStorage();
    }
    if (scenario === "stale") {
      host.chatDisplayedLeafEntryId = "later";
      await handleSendChat(host);
      expect(send).not.toHaveBeenCalled();
      const saved = host.chatQueue[0]!;
      expect(saved).toMatchObject({
        recordingResult: "local",
        sendState: "failed",
        attachments: [{ recordingBinding: meta!.binding }],
      });
      expect(await prepareOutboxPayload(host, saved, "handoff")).toMatchObject({
        status: "ready",
        update: {
          attachments: [
            {
              recordingBinding: meta!.binding,
              dataUrl: expect.stringContaining("data:audio/wav;"),
            },
          ],
        },
      });
      expect(recover).not.toHaveBeenCalled();
      return;
    }
    await handleSendChat(host);
    expect(send).toHaveBeenCalledOnce();
    const first = requireRecord(send.mock.calls[0]![0], "first");
    expect(first).toMatchObject({
      expectedSessionId: "original",
      expectedLeafEntryId: leaf,
      recordingAttempt: {
        attempt: 0,
        originalId: meta!.binding!.originalId,
        cursor: cursor ?? null,
      },
      attachments: [{ recordingRevision: meta!.tag }],
    });
    if (healthy) {
      expect(recover).not.toHaveBeenCalled();
      return;
    }
    expect(recover).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        idempotencyKey: first.idempotencyKey,
        sessionId: "original",
        expectedLeafEntryId: null,
      }),
    );
    if (scenario === "accepted" || scenario === "queued" || scenario === "in-flight") {
      expectDrained(host);
      return;
    }
    if (scenario === "retirement") {
      vi.mocked(sessionStorage.setItem).mockRestore();
      host.chatMessage = "Later";
      await handleSendChat(host);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1]?.[0]).toMatchObject({ message: "Later" });
      expect(recover).toHaveBeenCalledOnce();
      expect(host.chatQueue[0]).toMatchObject({
        recordingResult: "local",
        attachmentPayload: expect.anything(),
        sendRunId: first.idempotencyKey,
      });
      return;
    }
    const item = host.chatQueue[0]!;
    const retry = scenario === "not-sent" || scenario === "quota";
    expect(item).toMatchObject({
      sendState: "failed",
      recordingResult: retry ? "refused" : "local",
    });
    if (scenario === "quota") {
      expect(host.chatAttachments[0]?.unsavedRecording).toBeTypeOf("function");
    }
    await retryQueuedChatMessage(host, item.id, { source: "user" });
    expect(send).toHaveBeenCalledTimes(retry ? 2 : 1);
    if (retry) {
      expect(send.mock.calls[1]![0]).toMatchObject({
        idempotencyKey: String(first.idempotencyKey).slice(0, -1) + "1",
        recordingAttempt: { attempt: 1, originalId: meta!.binding!.originalId },
        attachments: first.attachments,
      });
      expect(host.chatAttachments).toHaveLength(0);
    }
  });

  it.each(["idle", "inherited", "steer"] as const)(
    "parks %s delivery until Gateway work resumes",
    async (queueMode) => {
      const host = makeChatHost({
        chatMessage: "Keep this input while the Gateway is suspended",
        ...(queueMode !== "idle" ? { chatRunId: "active-run", chatFollowUpMode: "steer" } : {}),
        requestHandlers: {
          "chat.history": idleChatHistory(),
          "chat.send": started,
        },
      });
      host.gatewayWorkPaused = true;
      await handleSendChat(host, undefined, queueMode === "steer" ? { followUpMode: "steer" } : {});
      expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
      expect(host.chatQueue).toHaveLength(1);
      const queuedRunId = host.chatQueue[0]?.sendRunId;
      expect(host.chatMessage).toBe("");
      await resumeStoredChatOutboxes(host);
      expect(requestCalls(host.request, "chat.history")).toHaveLength(0);
      host.gatewayWorkPaused = false;
      await resumeStoredChatOutboxes(host);
      if (queueMode === "inherited") {
        expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
        host.chatRunId = null;
        await resumeStoredChatOutboxes(host);
      }
      expect(requestCalls(host.request, "chat.send")[0]?.[1]).toMatchObject({
        idempotencyKey: queuedRunId,
        ...(queueMode === "steer" ? { queueMode } : {}),
      });
      await resumeStoredChatOutboxes(host);
      expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
    },
  );

  it.each(["durable", "volatile", "changed connection"] as const)(
    "retries a timed-out send only for its current owner (%s)",
    async (mode) => {
      const volatile = mode !== "durable";
      useFakeClock();
      if (volatile) {
        failStorage();
      }
      const send = vi
        .fn((params: unknown) => ({ runId: started(params).runId, status: "ok" }))
        .mockRejectedValueOnce(requestTimeout("chat.send"));
      const host = makeChatHost({
        sessionKey: "agent:main",
        currentSessionId: "physical-session",
        chatMessage: "Retain this input",
        requestHandlers: { "chat.send": send },
      });
      await handleSendChat(host);
      expect(host.chatQueue[0]).toMatchObject({ sendState: "waiting-reconnect", sendAttempts: 1 });
      if (volatile) {
        expect(listStoredChatOutboxes(host)).toEqual([]);
      }
      if (mode === "changed connection") {
        host.connectionEpoch += 1;
      }
      await vi.advanceTimersByTimeAsync(499);
      expect(send).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      if (mode === "changed connection") {
        expect(send).toHaveBeenCalledTimes(1);
        expect(host.chatQueue[0]?.sendState).toBe("waiting-reconnect");
        return;
      }
      await waitForFast(() => {
        expect(send).toHaveBeenCalledTimes(2);
        expect(host.chatQueue).toEqual([]);
      });
      expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    },
  );

  it("binds a background first attempt and its replay to the physical session", async () => {
    const sessionKey = "agent:main:background";
    const attempts: Record<string, unknown>[] = [];
    const host = makeChatHost({
      currentSessionId: "unrelated-visible-session",
      chatQueue: [{ id: "background", text: "Retained input", createdAt: 1, sessionKey }],
      requestHandlers: {
        "chat.history": {
          ...idleChatHistory(sessionKey),
          sessionId: "original-background-session",
        },
        "chat.send": (params: unknown) => {
          const payload = requireRecord(params, "background send");
          attempts.push(payload);
          if (attempts.length === 1) {
            host.connected = false;
            throw requestTimeout("chat.send");
          }
          throw new GatewayRequestError({ code: "INVALID_REQUEST", message: "Session changed" });
        },
      },
    });
    admitHostQueueItems(host);
    await resumeStoredChatOutboxes(host);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      sessionKey,
      sessionId: "original-background-session",
      expectedLeafEntryId: null,
    });
    expect(listStoredChatOutboxes(host)[0]?.queue[0]).toMatchObject({
      sessionId: "original-background-session",
      sendState: "waiting-reconnect",
    });
    host.currentSessionId = "replacement-visible-session";
    host.connected = true;
    host.connectionEpoch += 1;
    await resumeStoredChatOutboxes(host);
    expect(attempts).toEqual([attempts[0], attempts[0]]);
    expect(listStoredChatOutboxes(host)[0]?.queue[0]).toMatchObject({
      sendState: "failed",
      sendError: "Session changed",
    });
  });

  it.each(["started", "in_flight", "ok", "rejected"] as const)(
    "keeps a written frame pending and replays its original key after reconnect (%s)",
    async (outcome) => {
      const frames: RequestFrame[] = [];
      const issued = Promise.withResolvers<void>();
      const pending = new GatewayPendingRequests({
        createRequestId: () => "transport-request",
        createRequestError: (error) =>
          new GatewayRequestError({
            ...error,
            code: error.code ?? "UNAVAILABLE",
            message: error.message ?? "Request failed",
          }),
        nowMs: Date.now,
      });
      onTestFinished(() => pending.flush(new Error("test request owner disposed")));
      const wire = {
        send: (raw: string) => {
          const frame = JSON.parse(raw) as RequestFrame;
          frames.push(frame);
          if (frames.length === 1) {
            issued.resolve();
            return;
          }
          const runId = requireRecord(frame.params, "replayed frame").idempotencyKey;
          pending.handleResponse({
            type: "res",
            id: frame.id,
            ok: outcome !== "rejected",
            ...(outcome === "rejected"
              ? { error: { code: "INVALID_REQUEST", message: "Synthetic rejection" } }
              : { payload: { runId, status: outcome } }),
          });
        },
      };
      const host = makeChatHost({
        client: clientWithRequest((method, params, options) => {
          return method === "chat.send"
            ? pending.request(wire, method, params, options)
            : Promise.resolve(idleChatHistory());
        }),
        chatMessage: "Keep the original submission",
        currentSessionId: "original-physical-session",
      });
      const sending = handleSendChat(host);
      await issued.promise;
      const original = requireRecord(frames[0]!.params, "written frame");
      host.connected = false;
      markQueuedChatSendsWaitingForReconnect(host);
      pending.flush(new Error("gateway closed (1006): network lost"));
      await sending;
      expect(host.chatQueue[0]).toMatchObject({
        sendState: "waiting-reconnect",
        sendAttempts: 1,
        sendRunId: original.idempotencyKey,
      });
      expect(listStoredChatOutboxes(host)[0]?.queue[0]?.sendState).toBe("waiting-reconnect");
      host.chatMessage = "Newer draft";
      host.currentSessionId = "replacement-physical-session";
      host.connected = true;
      host.connectionEpoch += 1;
      await resumeStoredChatOutboxes(host);
      expect(frames[1]?.params).toEqual(frames[0]?.params);
      expect(frames[1]?.params).toMatchObject({ sessionId: "original-physical-session" });
      expect(host.chatMessage).toBe("Newer draft");
      if (outcome === "rejected") {
        expect(host.chatQueue[0]).toMatchObject({
          sendState: "failed",
          sendError: "Synthetic rejection",
        });
      } else {
        expectDrained(host);
      }
    },
  );

  it.each([
    ["backoff", false],
    ["backoff", true],
    ["reconnect", false],
    ["reconnect", true],
    ["suspension", false],
    ["suspension", true],
  ] as const)(
    "retries a retryable send rejection after %s (volatile=%s)",
    async (trigger, volatile) => {
      if (volatile) {
        failStorage();
      }
      const rejection =
        trigger === "suspension"
          ? gatewayRequestError("UNAVAILABLE", "chat.send unavailable during gateway suspension", {
              retryable: true,
              retryAfterMs: 100,
              details: { reason: "gateway-suspending" },
            })
          : unavailable("Gateway is temporarily busy");
      const send = vi.fn(started).mockRejectedValueOnce(rejection);
      const host = makeChatHost({
        requestHandlers: {
          "chat.history": idleChatHistory(),
          "chat.send": send,
        },
        chatMessage: "retry without disconnecting",
      });

      useFakeClock();
      await handleSendChat(host);

      expect(host).toMatchObject({
        connected: true,
        chatMessage: "",
        chatQueue: [expect.objectContaining({ sendAttempts: 0, sendState: "waiting-reconnect" })],
      });
      expect(send).toHaveBeenCalledTimes(1);
      if (trigger === "suspension") {
        expect(host.chatQueue[0]?.sendError).toBeUndefined();
        expect(host.chatError).toBeNull();
        host.gatewayWorkPaused = true;
        await vi.advanceTimersByTimeAsync(100);
        expect(send).toHaveBeenCalledTimes(1);
        host.gatewayWorkPaused = false;
        await resumeStoredChatOutboxes(host);
      } else if (trigger === "reconnect") {
        host.connectionEpoch += 1;
        await resumeStoredChatOutboxes(host);
      } else {
        await vi.advanceTimersByTimeAsync(100);
        await waitForFast(() => {
          expect(send).toHaveBeenCalledTimes(2);
          expect(listStoredChatOutboxes(host)).toStrictEqual([]);
        });
      }
      expect(send).toHaveBeenCalledTimes(2);
      expectDrained(host);
      expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    },
  );

  it.each(["response", "timeout"])(
    "retries reconnect history after a retryable %s without a socket close",
    async (failure) => {
      const history = vi
        .fn(() => idleChatHistory())
        .mockRejectedValueOnce(
          failure === "timeout" ? requestTimeout("chat.history") : unavailable(),
        );
      const send = vi.fn(started);
      const host = makeChatHost({
        chatQueue: [waitingInput("history-retry", "retry history", "history-retry-run")],
        requestHandlers: { "chat.history": history, "chat.send": send },
      });
      admitHostQueueItems(host);
      useFakeClock();
      await resumeStoredChatOutboxes(host);

      expect(history).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
      await Promise.all(Array.from({ length: 20 }, () => resumeStoredChatOutboxes(host)));
      expect(history).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(failure === "timeout" ? 500 : 100);
      await waitForFast(() => {
        expect(send).toHaveBeenCalledTimes(1);
        expect(history.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(listStoredChatOutboxes(host)).toStrictEqual([]);
      });
    },
  );

  it("does not apply a stale readiness rejection to an edited queued input", async () => {
    const historyStarted = Promise.withResolvers<void>();
    const firstHistory = Promise.withResolvers<ReturnType<typeof idleChatHistory>>();
    const send = vi.fn(started);
    const history = vi
      .fn(async () => idleChatHistory())
      .mockImplementationOnce(async () => {
        historyStarted.resolve();
        return firstHistory.promise;
      });
    const host = makeChatHost({
      chatQueue: [waitingInput("edited-during-readiness", "Original draft", "original-submission")],
      requestHandlers: {
        "chat.history": history,
        "chat.send": send,
      },
    });
    admitHostQueueItems(host);
    const draining = resumeStoredChatOutboxes(host);
    try {
      await historyStarted.promise;
      updateQueuedMessage(host, "edited-during-readiness", (item) => ({
        ...item,
        text: "Revised draft",
        sendRunId: "revised-submission",
      }));
      firstHistory.reject(
        gatewayRequestError("INVALID_REQUEST", "Rejection for the original draft"),
      );
      await draining;
      expect(send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "Revised draft", idempotencyKey: "revised-submission" }),
      );
      expect(host.lastError).toBeNull();
      expect(listStoredChatOutboxes(host)).toEqual([]);
    } finally {
      firstHistory.resolve(idleChatHistory());
      await draining;
    }
  });

  it.each(["sibling", "original", "both", "before refusal", "epoch", "navigation"] as const)(
    "rechecks guarded busy retry ownership after pane retirement (%s)",
    async (retired) => {
      useFakeClock();
      const offline = makeChatHost({
        connected: false,
        currentSessionId: "original",
        chatDisplayedLeafEntryId: "anchor",
        chatMessage: "Retry on an open pane",
        requestHandlers: {},
      });
      await handleSendChat(offline);
      const runId = offline.chatQueue[0]!.sendRunId;
      const delay = retired === "original" ? 1_200 : 500;
      const send = vi.fn(started).mockImplementationOnce(() => {
        if (retired === "before refusal") {
          detachOriginal();
        }
        throw gatewayRequestError("UNAVAILABLE", "Busy", {
          retryable: true,
          retryAfterMs: delay,
          details: { reason: "chat-session-busy" },
        });
      });
      const original = makeChatHost({
        currentSessionId: "original",
        requestHandlers: { "chat.send": send },
      });
      original.hello = {
        ...original.hello!,
        features: { capabilities: ["chat.send.requireIdle"] },
      };
      const detachOriginal = chatOutboxOwner(original).subscribe(original);
      onTestFinished(detachOriginal);
      await resumeStoredChatOutboxes(original);
      expect(send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ requireIdle: true, idempotencyKey: runId }),
      );
      await vi.advanceTimersByTimeAsync(200);
      const sibling = makeChatHost({
        client: original.client,
        currentSessionId: "original",
        hello: original.hello,
      });
      if (retired !== "before refusal") {
        const detachSibling = chatOutboxOwner(sibling).subscribe(sibling);
        onTestFinished(detachSibling);
        await resumeStoredChatOutboxes(sibling);
        if (retired === "original" || retired === "both") {
          detachOriginal();
        }
        if (retired === "sibling" || retired === "both") {
          detachSibling();
        } else if (retired === "epoch") {
          sibling.connectionEpoch += 1;
        } else if (retired === "navigation") {
          sibling.sessionKey = "agent:main:elsewhere";
        }
      }
      await vi.advanceTimersByTimeAsync(delay - 201);
      expect(send).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      if (retired === "both" || retired === "before refusal") {
        expect(send).toHaveBeenCalledOnce();
        expect(listStoredChatOutboxes(original)[0]?.queue[0]).toMatchObject({
          sendAttempts: 0,
          sendRunId: runId,
          sendState: "waiting-reconnect",
        });
        return;
      }
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
      const [active, inactive] = retired === "original" ? [sibling, original] : [original, sibling];
      expect(inactive.chatRunId).toBeNull();
      expect(active.chatRunId).toBe(runId);
      expectDrained(active);
    },
  );

  it.each(["sibling", "disconnected", "unmounted", "moved", "other client"])(
    "retains a single claimant across consecutive guarded busy delays (%s)",
    async (mode) => {
      useFakeClock();
      const busy = gatewayRequestError("UNAVAILABLE", "Busy", {
        retryable: true,
        retryAfterMs: 500,
        details: { reason: "chat-session-busy" },
      });
      const send = vi.fn(started).mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
      const original = makeChatHost({
        connected: false,
        currentSessionId: "original",
        chatDisplayedLeafEntryId: "anchor",
        chatMessage: "Keep custody",
        requestHandlers: { "chat.send": send },
      });
      await handleSendChat(original);
      const runId = original.chatQueue[0]!.sendRunId;
      original.hello = {
        ...original.hello!,
        features: { capabilities: ["chat.send.requireIdle"] },
      };
      original.connected = true;
      const retire = chatOutboxOwner(original).subscribe(original);
      onTestFinished(retire);
      await resumeStoredChatOutboxes(original);
      expect(send).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(200);
      const sibling = makeChatHost({
        currentSessionId: "original",
        client: original.client,
        hello: original.hello,
      });
      const detach = chatOutboxOwner(sibling).subscribe(sibling);
      onTestFinished(detach);
      await resumeStoredChatOutboxes(sibling);
      await vi.advanceTimersByTimeAsync(299);
      expect(send).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
      retire();
      if (mode === "disconnected") {
        sibling.connected = false;
      }
      if (mode === "unmounted") {
        detach();
      }
      if (mode === "moved") {
        sibling.sessionKey = "agent:main:elsewhere";
      }
      if (mode === "other client") {
        sibling.client = clientWithRequest(original.request);
      }
      await vi.advanceTimersByTimeAsync(999);
      expect(send).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(original.chatRunId).toBeNull();
      if (mode === "sibling") {
        expect(send).toHaveBeenCalledTimes(3);
        expect(send.mock.calls[2]).toEqual(send.mock.calls[0]);
        expect(sibling.chatRunId).toBe(runId);
        expectDrained(sibling);
      } else {
        expect(send).toHaveBeenCalledTimes(2);
        expect(listStoredChatOutboxes(original)[0]?.queue).toMatchObject([
          { sendRunId: runId, sendAttempts: 0 },
        ]);
      }
    },
  );

  it.each([false, true])(
    "does not reacquire a retired pane after the lazy recovery import (remount: %s)",
    async (remount) => {
      const send = vi.fn(started);
      const host = makeChatHost({
        connected: false,
        currentSessionId: "original",
        chatDisplayedLeafEntryId: "anchor",
        chatMessage: "Keep after disposal",
        requestHandlers: { "chat.send": send },
      });
      await handleSendChat(host);
      const key = host.chatQueue[0]!.sendRunId;
      host.connected = true;
      host.hello = { ...host.hello!, features: { capabilities: ["chat.send.requireIdle"] } };
      const stop = chatOutboxOwner(host).subscribe(host);
      const startedResume = resumeStoredChatOutboxes(host);
      stop();
      await startedResume;
      expect(send).not.toHaveBeenCalled();
      expect(listStoredChatOutboxes(host)[0]?.queue).toMatchObject([
        { sendRunId: key, sendAttempts: 0 },
      ]);
      if (remount) {
        onTestFinished(chatOutboxOwner(host).subscribe(host));
        await resumeStoredChatOutboxes(host);
        expect(send).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            idempotencyKey: key,
            requireIdle: true,
            sessionId: "original",
            expectedLeafEntryId: "anchor",
          }),
        );
        expectDrained(host);
      }
    },
  );

  it("transfers an active retry backoff to a sibling pane without bypassing it", async () => {
    const history = vi.fn().mockRejectedValue(unavailable());
    const owner = makeChatHost({
      connectionEpoch: 1,
      requestHandlers: {
        "chat.history": history,
      },
      chatQueue: [waitingInput("shared-retry", "wait for backoff", "shared-retry-run")],
    });
    admitHostQueueItems(owner);
    const sibling = makeChatHost({
      client: owner.client,
      connectionEpoch: 2,
      chatQueue: owner.chatQueue,
    });

    useFakeClock();
    await resumeStoredChatOutboxes(owner);
    owner.sessionKey = "agent:main:other";
    await resumeStoredChatOutboxes(sibling);
    expect(history).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    await waitForFast(() => expect(history).toHaveBeenCalledTimes(2));
  });
});
