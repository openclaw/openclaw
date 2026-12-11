// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { makeChatHost, requestCalls, requireRecord } from "./chat-host.test-support.ts";
import { admitHostQueueItems, idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { readColdStartHistory } from "./cold-start-history.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();

const key = "agent:main:early";
const sessionId = "session-early";

async function fixture(
  send: (params: Record<string, unknown>) => unknown,
  mode: "queue" | "steer" | "interrupt" = "queue",
  replyKey = key,
) {
  const pendingHistory = createDeferred<typeof history>();
  const history = {
    ...idleChatHistory(key),
    sessionId,
    sessionInfo: { ...idleChatHistory(key).sessionInfo, sessionId, activeLeafEntryId: "hydrated" },
  };
  const preview = {
    ...history,
    sessionKey: key,
    sessionInfo: { ...history.sessionInfo, key: replyKey, activeLeafEntryId: "leaf" },
    messages: [{ role: "user", content: "previous", __openclaw: { id: "last-message" } }],
  };
  const host = makeChatHost({
    sessionKey: key,
    chatMessage: "new input",
    chatLoading: true,
    chatFollowUpMode: mode,
    requestHandlers: {
      "chat.startup": () => pendingHistory.promise,
      "chat.history": () => pendingHistory.promise,
      "chat.send": (params: unknown) => send(requireRecord(params, "chat.send params")),
    },
  });
  vi.spyOn(host.client!, "hello", "get").mockReturnValue({
    ...host.hello!,
    auth: {
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      recoveryScope: host.client!.recoveryScope,
    },
  });
  const originalRequest = host.client!.request;
  const startup = vi
    .spyOn(host.client!, "request")
    .mockImplementationOnce(async <T>() => preview as T);
  await readColdStartHistory(host.client!, key)!(key, () => host.connected);
  startup.mockImplementation(originalRequest);
  return { host, history, pendingHistory };
}

const ack = (payload: Record<string, unknown>) => ({
  runId: payload.idempotencyKey,
  status: "started",
  messageSeq: 1,
});

it.each(["queue", "steer", "interrupt"] as const)(
  "submits the durable head before full history (%s)",
  async (mode) => {
    const { host } = await fixture(ack, mode);
    await handleSendChat(host);
    const [[, send]] = requestCalls(host.request, "chat.send");
    expect(send).toMatchObject({
      sessionId,
      expectedLeafEntryId: "leaf",
      earlyAdmission: { lastSeenMessageId: "last-message", followUpMode: mode },
    });
    expect(send).not.toHaveProperty("queueMode");
  },
);

it.each([false, true])(
  "waits for authoritative history without changing the submission key (definitive rejection: %s)",
  async (rejectEarly) => {
    let earlyKey: unknown;
    const { host, history, pendingHistory } = await fixture(
      (payload) => {
        if (payload.earlyAdmission) {
          earlyKey = payload.idempotencyKey;
          throw new GatewayRequestError({
            code: "INVALID_REQUEST",
            message: "Admission fence changed",
            details: { earlyAdmission: "not-admitted", reason: "stale" },
          });
        }
        return ack(payload);
      },
      "queue",
      rejectEarly ? key : "agent:main:other",
    );
    const sending = handleSendChat(host);
    await vi.waitFor(() => {
      expect(requestCalls(host.request, "chat.send")).toHaveLength(rejectEarly ? 1 : 0);
      expect(host.chatQueue).toHaveLength(1);
    });
    pendingHistory.resolve(history);
    await sending;
    const sends = requestCalls(host.request, "chat.send");
    expect(sends).toHaveLength(rejectEarly ? 2 : 1);
    expect(sends.at(-1)?.[1]).not.toHaveProperty("earlyAdmission");
    if (rejectEarly) {
      expect(sends.at(-1)?.[1]).toMatchObject({
        idempotencyKey: earlyKey,
        expectedLeafEntryId: "hydrated",
        sessionId,
      });
    }
  },
);

it("replays the exact early payload after ambiguous loss, without acquiring another receipt", async () => {
  const { host } = await fixture(() => {
    throw new Error("gateway closed");
  }, "interrupt");
  await handleSendChat(host);
  const first = requestCalls(host.request, "chat.send")[0]?.[1];
  expect(first).toHaveProperty("earlyAdmission");
  expect(host.chatQueue).toHaveLength(1);
  const replay = vi.fn((_method, payload) => ack(requireRecord(payload, "replay payload")));
  host.client = createTestGatewayClient(replay);
  host.connectionEpoch += 1;
  await resumeStoredChatOutboxes(host);
  expect(requestCalls(replay, "chat.send")[0]?.[1]).toEqual(first);
});

it("never lets a fresh steer use early admission ahead of a held durable row", async () => {
  const { host, history, pendingHistory } = await fixture(ack, "steer");
  host.chatQueue = [
    {
      id: "held-predecessor",
      sessionKey: key,
      text: "Held",
      createdAt: 1,
      sendState: "held",
    },
  ];
  admitHostQueueItems(host);
  const sending = handleSendChat(host);
  await vi.waitFor(() => {
    expect(host.chatQueue).toHaveLength(2);
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
  });
  pendingHistory.resolve(history);
  await sending;
  for (const [, payload] of requestCalls(host.request, "chat.send")) {
    expect(payload).not.toHaveProperty("earlyAdmission");
  }
});
