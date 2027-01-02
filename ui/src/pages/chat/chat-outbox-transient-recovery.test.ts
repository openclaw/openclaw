/* @vitest-environment jsdom */

import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { GatewayPendingRequests } from "../../../../packages/gateway-client/src/pending-request.js";
import type { RequestFrame } from "../../../../packages/gateway-protocol/src/schema/frames.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { useFakeClock } from "../../test-helpers/fake-clock.ts";
import { createTestGatewayClient as clientWithRequest } from "../../test-helpers/gateway-client.ts";
import {
  retryableGatewayError as unavailable,
  gatewayRequestError,
  suspendingGatewayError,
} from "../../test-helpers/gateway-errors.test-support.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost, requestCalls, requireRecord } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import "./chat-outbox-readiness.ts";
import { admitHostQueueItems, idleChatHistory, row } from "./chat-outbox-recovery.test-support.ts";
import { markQueuedChatSendsWaitingForReconnect } from "./chat-queue-reconnect.ts";
import { updateQueuedMessage } from "./chat-queue.ts";
import { resumeStoredChatOutboxes, retryQueuedChatMessage } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
useChatSendBrowserFixture();

function requestTimeout(method: string) {
  return new GatewayProtocolRequestTimeoutError({ method, timeoutMs: 30_000, requestSent: true });
}
function pendingAdmission() {
  const message = "Chat input is being admitted; retry the same request.";
  return gatewayRequestError("UNAVAILABLE", message, { retryable: true });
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

  it.each([
    ["timeout", "durable"],
    ["timeout", "volatile"],
    ["timeout", "changed connection"],
    ["admission", "durable"],
    ["admission", "volatile"],
    ["admission", "changed connection"],
    ["admission", "reset"],
    ["admission", "same ID reset"],
    ["admission", "loaded"],
  ] as const)(
    "retries an uncertain send only for its current owner (%s, %s)",
    async (cause, mode) => {
      const volatile = mode === "volatile" || mode === "changed connection";
      useFakeClock();
      if (volatile) {
        failStorage();
      }
      const send = vi
        .fn((params: unknown) => {
          if (mode === "same ID reset") {
            throw gatewayRequestError("INVALID_REQUEST", "active-leaf-changed", {
              details: { reason: "active-leaf-changed" },
            });
          }
          return { runId: started(params).runId, status: "ok" };
        })
        .mockRejectedValueOnce(
          cause === "timeout" ? requestTimeout("chat.send") : pendingAdmission(),
        );
      const sessionKey = "agent:main";
      const sessionId = "physical-session";
      const history = (lifecycleRevision: string) => ({
        messages: [],
        sessionInfo: row(sessionKey, { sessionId, lifecycleRevision }),
      });
      const host = makeChatHost({
        sessionKey,
        currentSessionId: sessionId,
        chatDisplayedLeafEntryId: cause === "admission" ? "original" : null,
        chatMessage: "Retain this input",
        requestHandlers: {
          "chat.startup": history("first"),
          "chat.history": history("next"),
          "chat.send": send,
        },
      });
      if (mode === "same ID reset" || mode === "loaded") {
        await loadChatHistory(host, { startup: true, deferBranches: true });
        host.chatDisplayedLeafEntryId = "original";
      }
      await handleSendChat(host);
      if (cause === "admission") {
        expect(send.mock.calls[0]?.[0]).toMatchObject({ expectedLeafEntryId: "original" });
        expect(host.chatQueue[0]?.admissionPending).toBe(true);
        host.chatDisplayedLeafEntryId = "replacement";
      }
      expect(host.chatError).toBeNull();
      expect(host.chatQueue[0]?.sendError).toBeUndefined();
      expect(host.chatQueue[0]).toMatchObject({ sendState: "waiting-reconnect", sendAttempts: 1 });
      if (volatile) {
        expect(listStoredChatOutboxes(host)).toEqual([]);
      }
      if (mode === "changed connection") {
        host.connectionEpoch += 1;
      } else if (mode === "same ID reset") {
        await loadChatHistory(host, { deferBranches: true });
      } else if (mode === "reset") {
        host.currentSessionId = "replacement-session";
      }
      await vi.advanceTimersByTimeAsync(499);
      expect(send).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      if (mode === "same ID reset" || mode === "reset") {
        expect(send).toHaveBeenCalledTimes(mode === "reset" ? 1 : 2);
        if (mode === "same ID reset") {
          expect(send.mock.calls[1]?.[0]).toMatchObject({
            expectedSessionId: sessionId,
            expectedLeafEntryId: "original",
            idempotencyKey: requireRecord(send.mock.calls[0]?.[0], "first send").idempotencyKey,
          });
        }
        expect(host.chatQueue[0]).toMatchObject(
          mode === "reset"
            ? { sendState: "held" }
            : { sendState: "held", expectedLeafEntryId: "original" },
        );
        return;
      }
      if (mode === "changed connection") {
        expect(send).toHaveBeenCalledTimes(1);
        expect(host.chatQueue[0]?.sendState).toBe("waiting-reconnect");
        return;
      }
      await waitForFast(() => {
        expect(send).toHaveBeenCalledTimes(2);
        expect(host.chatQueue).toEqual([]);
      });
      expect(send.mock.calls[1]?.[0]).toEqual({
        ...requireRecord(send.mock.calls[0]?.[0], "first send"),
        ...(cause === "admission" ? { expectedSessionId: sessionId } : {}),
      });
    },
  );

  it.each(["goal", "ordinary message"])(
    "resends a %s the Gateway is still admitting without a queue mode",
    async (kind) => {
      useFakeClock();
      const sessionKey = "agent:main";
      const sessionInfo = row(sessionKey, { sessionId: "physical-session" });
      const send = vi.fn(started).mockRejectedValueOnce(pendingAdmission());
      const host = makeChatHost({
        sessionKey,
        currentSessionId: "physical-session",
        chatDisplayedLeafEntryId: "original",
        chatMessage: "Review the budget",
        requestHandlers: { "chat.history": { messages: [], sessionInfo }, "chat.send": send },
      });
      await handleSendChat(
        host,
        undefined,
        kind === "goal"
          ? { intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() } }
          : {},
      );
      expect(host.chatQueue[0]?.admissionPending).toBe(true);
      await vi.advanceTimersByTimeAsync(500);
      await waitForFast(() => expect(send).toHaveBeenCalledTimes(2));
      const [first, second] = send.mock.calls.map(([params]) => requireRecord(params, "send"));
      expect(second?.idempotencyKey).toBe(first?.idempotencyKey);
      expect(second?.intent).toEqual(first?.intent);
      expect(second).not.toHaveProperty("queueMode");
    },
  );

  it.each(["switches chats", "learns the session"])(
    "resends an unsaved first message once when the reader %s meanwhile",
    async (change) => {
      useFakeClock();
      failStorage();
      const send = vi
        .fn((params: unknown) => ({ runId: started(params).runId, status: "ok" }))
        .mockRejectedValueOnce(pendingAdmission());
      const host = makeChatHost({
        sessionKey: "agent:main:fresh",
        currentSessionId: null,
        chatDisplayedLeafEntryId: null,
        chatMessage: "Retain this input",
        requestHandlers: { "chat.history": { messages: [] }, "chat.send": send },
      });
      await handleSendChat(host);
      const subscription = Promise.withResolvers<boolean>();
      const requests = chatHistoryRequests(host);
      requests.subscriptionReady = subscription.promise;
      await vi.advanceTimersByTimeAsync(500);
      expect(send).toHaveBeenCalledTimes(1);
      Object.assign(
        host,
        change === "switches chats"
          ? { sessionKey: "agent:main:other", currentSessionId: "other-session" }
          : { currentSessionId: "fresh-session" },
      );
      requests.subscriptionReady = undefined;
      subscription.resolve(true);
      await waitForFast(() => expect(send).toHaveBeenCalledTimes(2));
      const [first, second] = send.mock.calls.map(([params]) => requireRecord(params, "send"));
      expect(first).toMatchObject({ sessionKey: "agent:main:fresh", expectedLeafEntryId: null });
      expect(first).not.toHaveProperty("expectedSessionId");
      expect(second).toEqual({
        ...first,
        ...(change === "learns the session"
          ? { sessionId: "fresh-session", expectedSessionId: "fresh-session" }
          : {}),
      });
      await waitForFast(() => expect(chatOutboxOwner(host).allItems(host)).toEqual([]));
    },
  );

  it("sends a goal waiting in another chat with the position it was written at", async () => {
    const sessionKey = "agent:main:background";
    const sessionId = "background-session";
    const history = idleChatHistory(sessionKey);
    const send = vi.fn((params: unknown) => ({ runId: started(params).runId, status: "ok" }));
    const host = makeChatHost({
      currentSessionId: "unrelated-visible-session",
      chatQueue: [
        {
          id: "goal",
          text: "Review the budget",
          createdAt: 1,
          sessionKey,
          sessionId,
          expectedLeafEntryId: "original",
          intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() },
        },
      ],
      requestHandlers: {
        "chat.history": {
          ...history,
          sessionInfo: { ...history.sessionInfo, sessionId, activeLeafEntryId: "after-clear" },
        },
        "chat.send": send,
      },
    });
    admitHostQueueItems(host);
    await resumeStoredChatOutboxes(host);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      sessionId,
      expectedSessionId: sessionId,
      expectedLeafEntryId: "original",
    });
  });

  it("sends the next message after a goal with a lost answer is refused", async () => {
    const sessionId = "session";
    const history = idleChatHistory();
    const loaded = {
      ...history,
      sessionId,
      sessionInfo: { ...history.sessionInfo, sessionId, activeLeafEntryId: "leaf" },
    };
    const sent: unknown[] = [];
    const host = makeChatHost({
      currentSessionId: sessionId,
      chatQueue: [
        {
          id: "goal",
          text: "Review the budget",
          createdAt: 1,
          sendRunId: "goal-run",
          sessionId,
          expectedLeafEntryId: "leaf",
          intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() },
        },
        { id: "next", text: "next", createdAt: 2 },
      ],
      requestHandlers: {
        "chat.startup": loaded,
        "chat.history": loaded,
        "chat.send": (params: unknown) => {
          const { message } = requireRecord(params, "send payload");
          sent.push(message);
          if (message === "next") {
            return { runId: started(params).runId, status: "ok" };
          }
          if (sent.length === 1) {
            host.connected = false;
            throw new Error("gateway closed (1006): ");
          }
          throw gatewayRequestError("INVALID_REQUEST", "Refused");
        },
      },
    });
    admitHostQueueItems(host);
    await resumeStoredChatOutboxes(host);
    host.connected = true;
    host.connectionEpoch += 1;
    await resumeStoredChatOutboxes(host);
    await resumeStoredChatOutboxes(host);
    expect(sent).toEqual(["Review the budget", "Review the budget", "next"]);
    expect(listStoredChatOutboxes(host)[0]?.queue).toMatchObject([
      { id: "goal", sendState: "failed", sendRunId: "goal-run" },
    ]);
  });

  it("sends the next message waiting in another chat after the first is refused", async () => {
    const sessionKey = "agent:main:background";
    const history = idleChatHistory(sessionKey);
    const send = vi.fn((params: unknown) => {
      if (requireRecord(params, "send payload").message === "first") {
        throw gatewayRequestError("INVALID_REQUEST", "Refused");
      }
      return { runId: started(params).runId, status: "ok" };
    });
    const host = makeChatHost({
      currentSessionId: "unrelated-visible-session",
      chatQueue: ["first", "second"].map((text, createdAt) => ({
        id: text,
        text,
        createdAt,
        sessionKey,
      })),
      requestHandlers: {
        "chat.history": {
          ...history,
          sessionInfo: {
            ...history.sessionInfo,
            sessionId: "background-session",
            activeLeafEntryId: "leaf",
          },
        },
        "chat.send": send,
      },
    });
    admitHostQueueItems(host);
    await resumeStoredChatOutboxes(host);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toMatchObject({ message: "second" });
    const [refused, ...rest] = listStoredChatOutboxes(host)[0]?.queue ?? [];
    expect(rest).toEqual([]);
    expect(refused).toMatchObject({ text: "first", sendState: "failed" });
    expect(refused).not.toHaveProperty("offlineTarget");
    expect(refused).not.toHaveProperty("queueMode");
  });

  const cases = ["timeout", "admission", "reset", "replacement", "bound"];
  it.each(cases)("pins background replay after %s", async (cause) => {
    const sessionKey = "agent:main:background";
    const attempts: Record<string, unknown>[] = [];
    const sessionId = "original-background-session";
    const history = idleChatHistory(sessionKey);
    const revision = cause === "timeout" ? undefined : "first";
    const host = makeChatHost({
      currentSessionId: "unrelated-visible-session",
      chatQueue: [
        {
          id: "background",
          text: "Retained input",
          createdAt: 1,
          sessionKey,
          ...(cause === "bound" ? { sessionId } : {}),
        },
      ],
      requestHandlers: {
        "chat.history": () => ({
          ...history,
          sessionInfo: {
            ...history.sessionInfo,
            sessionId: attempts.length && cause === "replacement" ? "other" : sessionId,
            lifecycleRevision: attempts.length && cause === "reset" ? "next" : revision,
            activeLeafEntryId: "before",
          },
        }),
        "chat.send": (params: unknown) => {
          const payload = requireRecord(params, "background send");
          attempts.push(payload);
          if (attempts.length === 1) {
            host.connected = false;
            throw cause === "timeout" ? requestTimeout("chat.send") : pendingAdmission();
          }
          if (["reset", "replacement", "bound"].includes(cause)) {
            throw gatewayRequestError("INVALID_REQUEST", "active-leaf-changed", {
              details: { reason: "active-leaf-changed" },
            });
          }
          if (cause === "admission") {
            throw gatewayRequestError("INVALID_REQUEST", "Conflict", {
              details: { reason: "chat-request-conflict" },
            });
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
      sessionId,
      expectedSessionId: sessionId,
      expectedLeafEntryId: "before",
    });
    expect(listStoredChatOutboxes(host)[0]?.queue[0]).toMatchObject({
      sessionId: "original-background-session",
      sendState: "waiting-reconnect",
    });
    host.currentSessionId = "replacement-visible-session";
    host.connected = true;
    host.connectionEpoch += 1;
    await resumeStoredChatOutboxes(host);
    if (["reset", "replacement", "bound"].includes(cause)) {
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toMatchObject({
        expectedSessionId: sessionId,
        expectedLeafEntryId: "before",
        idempotencyKey: attempts[0]?.idempotencyKey,
      });
      expect(listStoredChatOutboxes(host)[0]?.queue[0]?.sendState).toBe("held");
      return;
    }
    expect(attempts).toEqual([attempts[0], attempts[0]]);
    if (cause === "admission") {
      expect(attempts[0]?.expectedSessionId).toBe(sessionId);
      expect(listStoredChatOutboxes(host)[0]?.queue[0]).toMatchObject({
        sendState: "held",
        sendRunId: attempts[0]?.idempotencyKey,
      });
      return;
    }
    expect(listStoredChatOutboxes(host)[0]?.queue[0]).toMatchObject({
      sendState: "held",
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

  it.each([
    ["chat.send", "durable"],
    ["chat.history", "durable"],
    ["chat.send", "volatile"],
  ] as const)(
    "retries a %s refusal on request (%s), holds it at the limit, then sends in order",
    async (method, storage) => {
      const inputs = storage === "durable" ? ["first input", "second input"] : ["first input"];
      if (storage === "volatile") {
        failStorage();
      }
      const rejection = unavailable("Chat history is rebuilding. Try again shortly.");
      let rebuilding = true;
      let expectedWaits = 12;
      const attempt = vi.fn();
      const reject = () => {
        if (expectedWaits-- > 0) {
          throw suspendingGatewayError();
        }
        attempt();
        throw rejection;
      };
      const accepted: unknown[] = [];
      const host = makeChatHost({
        requestHandlers: {
          "chat.history": () => {
            if (rebuilding && method === "chat.history") {
              reject();
            }
            return idleChatHistory();
          },
          "chat.send": (params: unknown) => {
            if (rebuilding) {
              reject();
            }
            accepted.push(requireRecord(params, "accepted send").message);
            return { runId: started(params).runId, status: "ok" };
          },
        },
      });
      useFakeClock();
      for (const input of inputs) {
        host.chatMessage = input;
        await handleSendChat(host);
      }

      await vi.advanceTimersByTimeAsync(300_000);
      const before = attempt.mock.calls.length;
      expect(before).toBeGreaterThan(0);
      await retryQueuedChatMessage(host, host.chatQueue[0]!.id, { source: "user" });
      expect(attempt).toHaveBeenCalledTimes(before + 1);

      await vi.advanceTimersByTimeAsync(5_000_000);
      expect(host.chatQueue.map((item) => item.text)).toEqual(inputs);
      expect(host.chatQueue[0]).toMatchObject({
        sendState: "held",
        sendError: rejection.message,
      });
      await vi.advanceTimersByTimeAsync(5_000_000);
      expect(attempt).toHaveBeenCalledTimes(before + 121);

      rebuilding = false;
      await retryQueuedChatMessage(host, host.chatQueue[0]!.id, { source: "user" });
      await waitForFast(() => expectDrained(host));
      expect(accepted).toEqual(inputs);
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
    "rechecks retry ownership after pane retirement (%s)",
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
        });
      });
      const original = makeChatHost({
        currentSessionId: "original",
        requestHandlers: { "chat.send": send },
      });
      const detachOriginal = chatOutboxOwner(original).subscribe(original);
      onTestFinished(detachOriginal);
      await resumeStoredChatOutboxes(original);
      expect(send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ idempotencyKey: runId }),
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
    "retains a single claimant across consecutive retry delays (%s)",
    async (mode) => {
      useFakeClock();
      const busy = gatewayRequestError("UNAVAILABLE", "Busy", {
        retryable: true,
        retryAfterMs: 500,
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
