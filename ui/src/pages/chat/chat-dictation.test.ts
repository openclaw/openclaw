// @vitest-environment node
import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import * as dialogs from "../../components/confirm-dialog.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { trackDictationTurn } from "./chat-dictation-recovery.ts";
import { createDictationAudio } from "./chat-dictation.test-support.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { reconcilePendingInputPage } from "./chat-pending-inputs.ts";
import { resumeStoredChatOutboxes, retryQueuedChatMessage } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { selectChatInputDisplay } from "./history-merge.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { reconcileChatRunFromSessionRow, reconcileChatRunLifecycle } from "./run-lifecycle.ts";

useChatSendBrowserFixture();

it.each(["error", "final", "volatile"] as const)(
  "settles a background dictation on %s before returning to the chat",
  async (scenario) => {
    const state = scenario === "volatile" ? "error" : scenario;
    const dictationAudio = createDictationAudio();
    const send = vi
      .fn()
      .mockResolvedValueOnce({ status: "started", runId: "accepted" })
      .mockResolvedValue({ status: "started" });
    const sessionKey = `agent:main:dictation-${state}`;
    const host = makeChatHost({
      sessionKey,
      chatMessage: "Original words",
      requestHandlers: { "chat.dictationSupport": { supported: true }, "chat.send": send },
    });
    await handleSendChat(host, undefined, { dictationAudio });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ dictationAudio: { wavBase64: "clip" } }),
    );
    const owner = chatOutboxOwner(host);
    host.sessionKey = "agent:main:b";
    host.chatRunId = null;
    host.chatMessage = "B draft";
    host.chatError = "B notice";
    owner.syncHost(host);
    if (scenario === "volatile") {
      vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
        throw new DOMException("Storage full", "QuotaExceededError");
      });
    }
    const terminal = { sessionKey, runId: "accepted", state };
    handleChatGatewayEvent(host, terminal);
    handleChatGatewayEvent(host, terminal);
    expect(host.chatMessage).toBe("B draft");
    expect(host.chatError).toBe("B notice");
    expect(host.chatQueue).toEqual([]);
    host.sessionKey = sessionKey;
    host.chatMessage = "";
    host.chatError = null;
    owner.syncHost(host);
    reconcileChatRunLifecycle(host, { runId: terminal.runId, outcome: "interrupted" });
    expect(host.chatMessage).toBe("");
    expect(host.chatError).toBeNull();
    await resumeStoredChatOutboxes(host);
    expect(send).toHaveBeenCalledTimes(1);
    if (state === "final") {
      expect(host.chatQueue).toEqual([]);
      return;
    }
    expect(host.chatQueue).toMatchObject([
      {
        text: "Original words",
        sendState: "failed",
        sendError: expect.stringContaining("again as text"),
      },
    ]);
    const row = expectDefined(host.chatQueue[0], "failed row");
    expect(row).not.toHaveProperty("dictationAudio");
    reconcileOriginalMessage(host, terminal.runId);
    expect(send).toHaveBeenCalledTimes(1);
    await retryQueuedChatMessage(host, row.id, { source: "user" });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toMatchObject({ message: "Original words" });
    expect(send.mock.calls[1]?.[0]).not.toHaveProperty("dictationAudio");
  },
);

it.each(["account", "reset"])(
  "discards stale background text after an account change or reset: %s",
  (change) => {
    const sessionKey = `agent:main:dictation-${change}`;
    const host = makeChatHost({ sessionKey, currentSessionId: "original", requestHandlers: {} });
    trackDictationTurn(host, "run", sessionKey, undefined, "Old text");
    host.sessionKey = "agent:main:elsewhere";
    if (change === "account") {
      Object.defineProperty(host.client, "recoveryScope", { value: "another-account" });
    } else {
      host.sessionsResult = sessionsResult([
        { key: sessionKey, kind: "direct", updatedAt: 1, sessionId: "replacement" },
      ]);
    }
    handleChatGatewayEvent(host, { sessionKey, runId: "run", state: "error" });
    host.sessionKey = sessionKey;
    chatOutboxOwner(host).syncHost(host);
    expect(host.chatMessage).toBe("");
    expect(host.chatQueue).toEqual([]);
  },
);

it("ignores another agent's terminal and preserves a newer draft on failure", () => {
  const sessionKey = "agent:main:dictation-edit";
  const host = makeChatHost({
    sessionKey,
    chatMessage: "New draft",
    chatRunId: "run",
    requestHandlers: {},
  });
  trackDictationTurn(host, "run", sessionKey, undefined, "Previous text");
  handleChatGatewayEvent(host, { sessionKey, agentId: "different", runId: "run", state: "final" });
  handleChatGatewayEvent(host, { sessionKey, agentId: "main", runId: "run", state: "aborted" });
  expect(host.chatMessage).toBe("New draft");
  expect(host.chatQueue).toMatchObject([{ text: "Previous text", sendState: "failed" }]);
  const owner = chatOutboxOwner(host);
  const row = expectDefined(host.chatQueue[0], "failed row");
  const { scope } = expectDefined(owner.locate(host, row.id), "recovery scope");
  const pending = owner.admissions.beginRequest(host, scope, "other-send");
  try {
    owner.remove(host, row.id, { discard: true });
    expect(host.chatQueue).toEqual([]);
    expect(pending.signal.aborted).toBe(false);
  } finally {
    pending.release();
  }
});

function reconcileOriginalMessage(host: ReturnType<typeof makeChatHost>, runId: string) {
  const row = expectDefined(host.chatQueue[0], "failed row");
  host.chatMessages = [
    {
      role: "user",
      content: row.text,
      __openclaw: { id: "original", seq: 1, idempotencyKey: `${runId}:user` },
    },
  ];
  const page = reconcilePendingInputPage(host, undefined);
  expect(selectChatInputDisplay(host.chatMessages, host.chatQueue, page.items).queue).toEqual([
    row,
  ]);
}

it("keeps text beside a newer draft when history confirms a send with a lost acknowledgement", async () => {
  const send = vi.fn().mockResolvedValue({ status: "started" });
  const host = makeChatHost({
    chatMessage: "Original words",
    requestHandlers: { "chat.dictationSupport": { supported: true }, "chat.send": send },
  });
  send.mockImplementationOnce(async () => {
    host.chatMessage = "Newer draft";
    throw new GatewayProtocolRequestTimeoutError({
      method: "chat.send",
      timeoutMs: 30000,
      requestSent: true,
    });
  });
  await handleSendChat(host, undefined, { dictationAudio: createDictationAudio() });
  const original = send.mock.calls[0]?.[0];
  expect(original).toMatchObject({
    dictationAudio: { wavBase64: "clip" },
    idempotencyKey: expect.any(String),
  });
  reconcileOriginalMessage(host, original.idempotencyKey);
  await resumeStoredChatOutboxes(host);
  expect(send).toHaveBeenCalledTimes(1);
  expect(host.chatMessage).toBe("Newer draft");
  const row = expectDefined(host.chatQueue[0], "failed row");
  expect(row).toMatchObject({ text: "Original words", sendState: "failed" });
  await retryQueuedChatMessage(host, row.id, { source: "user" });
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]?.[0]).toMatchObject({ message: "Original words" });
  expect(send.mock.calls[1]?.[0]).not.toHaveProperty("dictationAudio");
  expect(host.chatMessage).toBe("Newer draft");
});

it.each(["final", "error"] as const)(
  "does not infer delivery from an idle snapshot before %s",
  (state) => {
    const sessionKey = "agent:main:idle";
    const runId = "finishing";
    const host = makeChatHost({
      sessionKey,
      chatRunId: runId,
      chatMessage: "",
      requestHandlers: {},
    });
    trackDictationTurn(host, runId, sessionKey, undefined, "Original words");
    reconcileChatRunFromSessionRow(host, {
      key: sessionKey,
      kind: "direct",
      updatedAt: 1,
      hasActiveRun: false,
    });
    expect(host.chatMessage).toBe("");
    expect(host.chatError).toBeFalsy();
    handleChatGatewayEvent(host, { sessionKey, runId, state });
    expect(host.chatMessage).toBe(state === "error" ? "Original words" : "");
    expect(host.chatQueue).toEqual([]);
  },
);

it.each([
  ["dictation_too_large", "didn’t fit"],
  ["dictation_context_too_large", "too large even without audio"],
])("keeps a late size rejection distinct from an uncertain delivery: %s", async (kind, reason) => {
  const send = vi.fn().mockResolvedValue({ status: "started", runId: "large" });
  const host = makeChatHost({
    chatMessage: "Original words",
    requestHandlers: { "chat.dictationSupport": { supported: true }, "chat.send": send },
  });
  await handleSendChat(host, undefined, { dictationAudio: createDictationAudio() });
  handleChatGatewayEvent(host, {
    state: "error",
    sessionKey: host.sessionKey,
    runId: "large",
    errorDetail: { providerRuntimeFailureKind: kind },
  });
  expect(host.chatMessage).toBe("Original words");
  expect(host.chatError).toContain(reason);
  await resumeStoredChatOutboxes(host);
  expect(send).toHaveBeenCalledTimes(1);
  await handleSendChat(host);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]?.[0]).not.toHaveProperty("dictationAudio");
});

it("does not accept an oversized text send after leaving its chat", async () => {
  const choice = createDeferred<boolean>();
  const dialog = vi.spyOn(dialogs, "showConfirmDialog").mockReturnValue(choice.promise);
  const send = vi.fn();
  const host = makeChatHost({
    chatMessage: "Original words",
    requestHandlers: {
      "chat.dictationSupport": { supported: true, maxRequestBytes: 4 },
      "chat.send": send,
    },
  });
  const sessionKey = host.sessionKey;
  const sending = handleSendChat(host, undefined, { dictationAudio: createDictationAudio() });
  await vi.waitFor(() => expect(dialog).toHaveBeenCalledOnce());
  expect(host.chatSending).toBeFalsy();
  expect(send).not.toHaveBeenCalled();
  const owner = chatOutboxOwner(host);
  host.sessionKey = "agent:main:another";
  host.chatMessage = "Another draft";
  owner.syncHost(host);
  choice.resolve(true);
  await sending;
  expect(host.chatMessage).toBe("Another draft");
  expect(host.chatQueue).toEqual([]);
  host.sessionKey = sessionKey;
  host.chatMessage = "";
  owner.syncHost(host);
  await resumeStoredChatOutboxes(host);
  expect(host.chatQueue).toMatchObject([{ text: "Original words", sendState: "failed" }]);
  expect(send).not.toHaveBeenCalled();
  owner.remove(host, expectDefined(host.chatQueue[0], "original draft").id, { discard: true });
});
