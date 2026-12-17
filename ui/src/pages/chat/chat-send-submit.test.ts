// @vitest-environment node
import { setImmediate as afterMicrotasks } from "node:timers/promises";
import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { setDictationAudioEnabled } from "../../app/settings.ts";
import * as dialogs from "../../components/confirm-dialog.ts";
import { i18n } from "../../i18n/index.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { normalizeStoredQueueItem } from "../../lib/chat/outbox-store-codec.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { publishMcpAppContext } from "../../lib/mcp-app-context.ts";
import * as toast from "../../lib/toast.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import { getChatAttachmentDataUrl } from "./attachment-payload-store.ts";
import {
  createDeliveryAttachmentBatch,
  createStagedAttachment,
  reloadChatDocumentStorage,
} from "./chat-delivery-attachments.test-support.ts";
import { trackDictationTurn } from "./chat-dictation-recovery.ts";
import { createDictationAudio } from "./chat-dictation.test-support.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { loadChatHistory } from "./chat-history.ts";
import {
  createBrowserAnnotationAttachment,
  createImmediateCommandHost,
  expectRequestCounts,
  findChatSendPayload,
  makeChatHost,
} from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { createChatPaneRunRecoveryActions } from "./chat-pane-run-recovery.ts";
import { markQueuedChatSendsWaitingForReconnect } from "./chat-queue-reconnect.ts";
import {
  moveQueuedChatMessage,
  retryQueuedChatMessage,
  resumeStoredChatOutboxes,
} from "./chat-send-actions.ts";
import type { ChatHost, ChatSendSubmitOptions } from "./chat-send-contract.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { createChatWorkContextAttachment } from "./components/chat-work-context-attachment.ts";
import { getChatSessionProjection } from "./history-merge.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { prepareOutboxPayload } from "./outbox-payloads.ts";
import {
  beginQueuedMessageEdit,
  cancelQueuedMessageEdit,
  updateQueuedMessageEdit,
} from "./queued-message-edit.ts";
import { reconcileChatRunLifecycle } from "./run-lifecycle.ts";

const attachmentDataUrl = "data:application/pdf;base64,JVBERi0xLjQK";

useChatSendBrowserFixture();

function publishAppContext(host: ChatHost) {
  publishMcpAppContext(expectDefined(host.client, "recovery client"), {
    viewId: "app-view",
    sessionKey: host.sessionKey,
    title: "Changed app context",
    state: {
      updateId: "changed-app",
      content: [{ type: "resource_link", name: "Changed app", uri: "https://example.test/app" }],
    },
  });
}

it.each(["app", "work", "resume"])(
  "sends dictated text once with %s context instead of audio",
  async (kind) => {
    const dictationAudio = createDictationAudio();
    const workContext = { page: "workboard", title: "Welcome email" };
    const host = makeChatHost({
      chatMessage: "Keep these words",
      currentSessionId: "session-a",
      getWorkContext: () => (kind === "work" ? workContext : undefined),
      requestHandlers: {
        "chat.dictationSupport": { supported: true },
        "chat.send": { status: "started" },
      },
    });
    if (kind === "app") {
      publishAppContext(host);
    }
    if (kind === "resume") {
      host.reconnectResumeSessionId = "session-a";
    }
    await handleSendChat(host, undefined, {
      dictationAudio,
    });
    expectRequestCounts(host.request, { "chat.send": 1, "chat.dictationSupport": 0 });
    const payload = findChatSendPayload(host);
    expect(payload.message).toBe("Keep these words");
    expect(payload).not.toHaveProperty("dictationAudio");
    if (kind === "resume") {
      expect(payload).toMatchObject({ sessionId: "session-a", __controlUiReconnectResume: true });
      expect(host.reconnectResumeSessionId).toBeNull();
    } else if (kind === "app") {
      expect(payload.appContext).toEqual([
        { title: "Changed app", uri: "https://example.test/app" },
      ]);
    } else {
      expect(payload.workContext).toMatchObject(workContext);
    }
  },
);

async function holdDictationPreflight(onHandoff?: (host: ChatHost) => void) {
  const dictationAudio = createDictationAudio();
  const support = createDeferred<{ supported: boolean; maxRequestBytes?: number }>();
  const send = vi.fn().mockResolvedValue({ status: "started" });
  const sessionKey = "agent:main:dictation-preflight";
  const sessionId = "idle-session";
  const row = { key: sessionKey, sessionId, kind: "direct", updatedAt: 1, hasActiveRun: false };
  const host = makeChatHost({
    sessionKey,
    currentSessionId: sessionId,
    chatMessage: "Keep these words",
    requestHandlers: {
      "chat.dictationSupport": support.promise,
      "chat.history": { sessionId, messages: [], sessionInfo: row },
      "chat.send": send,
    },
  });
  const submitting = handleSendChat(host, undefined, {
    dictationAudio,
    onOutboxAdmitted: () => {
      if (onHandoff) {
        queueMicrotask(() => onHandoff(host));
      }
    },
  });
  await vi.waitFor(() => expectRequestCounts(host.request, { "chat.dictationSupport": 1 }));
  await resumeStoredChatOutboxes(host, {
    type: "event",
    event: "sessions.changed",
    payload: { sessionKey, ...row },
  });
  expect(send).not.toHaveBeenCalled();
  const item = expectDefined(host.chatQueue[0], "pending transcript");
  async function release(supported: boolean, maxRequestBytes?: number) {
    support.resolve({ supported, maxRequestBytes });
    await submitting;
    expect(chatOutboxOwner(host).admissions.has({ sessionKey, agentId: item.agentId })).toBe(false);
  }
  return { host, item, send, dictationAudio, release };
}

it.each(["supported", "unsupported", "quota"])(
  "holds the transcript through session updates during dictation preflight: %s",
  async (mode) => {
    const { host, send, release } = await holdDictationPreflight();
    if (mode === "quota") {
      vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
        throw new DOMException("quota exceeded", "QuotaExceededError");
      });
    }
    await release(mode === "supported");
    expect(send).toHaveBeenCalledTimes(1);
    expect(findChatSendPayload(host).dictationAudio).toEqual(
      mode === "supported" ? { wavBase64: "clip" } : undefined,
    );
    await resumeStoredChatOutboxes(host);
    expect(send).toHaveBeenCalledTimes(1);
  },
);

it.each(["error", "ok"])(
  "resumes a waiting text successor after a terminal dictation acknowledgement: %s",
  async (status) => {
    const { host, item, send, release } = await holdDictationPreflight();
    send.mockResolvedValueOnce({ status }).mockResolvedValue({ status: "ok" });
    host.chatMessage = "Next message";
    await handleSendChat(host);
    expect(send).not.toHaveBeenCalled();
    await release(true);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls.map(([p]) => [p.message, Boolean(p.dictationAudio)])).toEqual([
      [item.text, true],
      ["Next message", false],
    ]);
    expect(host.chatMessage).toBe(status === "error" ? item.text : "");
  },
);

it("resumes the original chat's text successor after leaving during dictation preflight", async () => {
  const { host, send, release } = await holdDictationPreflight();
  const sessionKey = host.sessionKey;
  send.mockResolvedValue({ status: "ok" });
  host.chatMessage = "Follow-up";
  await handleSendChat(host);
  expect(send).not.toHaveBeenCalled();
  host.sessionKey = "agent:main:elsewhere";
  host.currentSessionId = "other";
  host.chatMessage = "Different draft";
  chatOutboxOwner(host).syncHost(host);
  await release(true);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0]?.[0]).toMatchObject({ sessionKey, message: "Follow-up" });
  expect(send.mock.calls[0]?.[0]).not.toHaveProperty("dictationAudio");
  expect(host.chatMessage).toBe("Different draft");
});

function movePeerAhead(host: ChatHost) {
  const item = expectDefined(host.chatQueue[0], "pending recording");
  const owner = chatOutboxOwner(host);
  const scope = { sessionKey: host.sessionKey, agentId: item.agentId };
  owner.keep(
    host,
    scope,
    {
      ...item,
      id: "peer",
      sendRunId: "other",
      text: "Other",
      createdAt: item.createdAt + 10,
      orderKey: undefined,
    },
    true,
  );
  expect(moveQueuedChatMessage(host, "peer", item.id)).toBe("moved");
  const position = owner.locate(host, item.id)?.item.orderKey;
  expect(position).not.toBe(item.orderKey);
  return position;
}

it.each(["support", "handoff"])(
  "drains connected dictation in the new order after moving during %s",
  async (phase) => {
    const { host, item, send, release } = await holdDictationPreflight(
      phase === "handoff" ? movePeerAhead : undefined,
    );
    if (phase === "support") {
      movePeerAhead(host);
    }
    send.mockResolvedValue({ status: "ok" });
    await release(true);
    await resumeStoredChatOutboxes(host);
    expect(host.chatMessage).toBe("");
    expect(host.chatError).toBeNull();
    expect(send.mock.calls.map(([payload]) => payload.message)).toEqual(["Other", item.text]);
    expect(send.mock.calls.every(([payload]) => !payload.dictationAudio)).toBe(true);
    expect(host.chatQueue).toEqual([]);
  },
);

it("keeps a reordered recording interrupted until a deliberate retry", async () => {
  const { host, item, send, release } = await holdDictationPreflight();
  const owner = chatOutboxOwner(host);
  const position = movePeerAhead(host);
  host.chatMessage = "Newer draft";
  host.connected = false;
  host.connectionEpoch++;
  markQueuedChatSendsWaitingForReconnect(host);
  await release(true);
  expect(owner.locate(host, item.id)?.item).toMatchObject({
    orderKey: position,
    sendState: "failed",
  });
  owner.remove(host, "peer", { discard: true });
  host.connected = true;
  await resumeStoredChatOutboxes(host);
  expect(send).not.toHaveBeenCalled();
  expect(host.chatMessage).toBe("Newer draft");
  await retryQueuedChatMessage(host, item.id, { source: "user" });
  expect(send).toHaveBeenCalledTimes(1);
  expect(findChatSendPayload(host)).not.toHaveProperty("dictationAudio");
});

it.each(["blank", "new draft", "other session"])(
  "recovers interrupted dictation without sending into a stale composer: %s",
  async (mode) => {
    const { host, item, send, release } = await holdDictationPreflight();
    if (mode === "other session") {
      host.sessionKey = "agent:main:other";
    } else {
      host.connected = false;
      host.connectionEpoch += 1;
      markQueuedChatSendsWaitingForReconnect(host);
    }
    if (mode !== "blank") {
      host.chatMessage = "A newer draft";
    }
    await release(true);
    host.connected = true;
    await resumeStoredChatOutboxes(host);
    expect(send).not.toHaveBeenCalled();
    const retained = chatOutboxOwner(host).locate(host, item.id)?.item;
    if (mode === "blank") {
      expect(host.chatMessage).toBe(item.text);
      expect(retained).toBeUndefined();
    } else {
      expect(host.chatMessage).toBe("A newer draft");
      expect(retained).toMatchObject({
        sessionKey: item.sessionKey,
        text: item.text,
        sendState: "failed",
      });
    }
  },
);

it.each(["support", "handoff"])(
  "never sends a recording into a replacement session during %s",
  async (phase) => {
    const replace = (host: ChatHost) => {
      host.currentSessionId = "replacement";
      host.chatDisplayedLeafEntryId = null;
      host.chatMessage = "Replacement draft";
    };
    const { host, send, release } = await holdDictationPreflight(
      phase === "handoff" ? replace : undefined,
    );
    if (phase === "support") {
      replace(host);
    }
    await release(true);
    await resumeStoredChatOutboxes(host);
    expect(send).not.toHaveBeenCalled();
    expect(host.chatMessage).toBe("Replacement draft");
    expect(host.chatQueue).toEqual([]);
  },
);

it.each([false, true])(
  "does not drain an interrupted audio handoff after reconnect (new draft %s)",
  async (newDraft) => {
    const { host, item, send, release } = await holdDictationPreflight((pane) => {
      pane.connected = false;
      pane.connectionEpoch++;
      markQueuedChatSendsWaitingForReconnect(pane);
      if (newDraft) {
        pane.chatMessage = "A newer draft";
      }
    });
    await release(true);
    host.connected = true;
    await resumeStoredChatOutboxes(host);
    expect(send).not.toHaveBeenCalled();
    expect(host.chatMessage).toBe(newDraft ? "A newer draft" : item.text);
    const retained = chatOutboxOwner(host).locate(host, item.id)?.item;
    if (newDraft) {
      expect(retained).toMatchObject({ text: item.text, sendState: "failed" });
    } else {
      expect(retained).toBeUndefined();
    }
  },
);

async function expectRetiredDictation({
  host,
  send,
  dictationAudio,
}: Awaited<ReturnType<typeof holdDictationPreflight>>) {
  expect(send).toHaveBeenCalledTimes(1);
  expect(dictationAudio.available).toBe(false);
  expect(host.chatQueue).toEqual([]);
  expect(listStoredChatOutboxes(host)).toEqual([]);
  expect(host.chatError).toBeNull();
  await resumeStoredChatOutboxes(host);
  expect(send).toHaveBeenCalledTimes(1);
}

it.each([false, true])(
  "keeps the same edit rules when the editor opens during delivery setup (changed %s)",
  async (changed) => {
    const opened = createDeferred();
    const pending = await holdDictationPreflight((pane) => {
      const row = expectDefined(pane.chatQueue[0], "queued dictation");
      expect(beginQueuedMessageEdit(pane, row.id)).toBe("started");
      if (changed) {
        expect(updateQueuedMessageEdit(pane, row.text)).toBe(true);
      }
      opened.resolve();
    });
    const { host, send, release } = pending;
    const settled = release(true);
    await opened.promise;
    await afterMicrotasks();
    expect(send).not.toHaveBeenCalled();
    expect(cancelQueuedMessageEdit(host)).toBe(true);
    await settled;
    await resumeStoredChatOutboxes(host);
    await expectRetiredDictation(pending);
    expect(findChatSendPayload(host).dictationAudio).toEqual(
      changed ? undefined : { wavBase64: "clip" },
    );
  },
);

describe.each(["cancel", "submit"])("queued editor %s", (action) => {
  describe.each(["before", "after"])("support resolves %s editor closes", (order) => {
    it.each(["changed", "identical", "untouched", "unsupported"])(
      "sends the selected transcript once: %s",
      async (mode) => {
        const pending = await holdDictationPreflight();
        const { host, item, send, dictationAudio, release } = pending;
        expect(beginQueuedMessageEdit(host, item.id)).toBe("started");
        if (mode === "changed" || mode === "identical") {
          expect(updateQueuedMessageEdit(host, mode === "identical" ? item.text : "Changed")).toBe(
            true,
          );
          expect(dictationAudio.available).toBe(false);
        }
        const supported = mode !== "unsupported";
        const settled = order === "before" ? release(supported) : undefined;
        await afterMicrotasks();
        await resumeStoredChatOutboxes(host);
        expect(send).not.toHaveBeenCalled();
        const edited = action === "submit" && mode === "changed";
        if (action === "cancel") {
          expect(cancelQueuedMessageEdit(host)).toBe(true);
        } else {
          await handleSendChat(host, edited ? "Changed" : item.text, {
            resumeQueuedMessageEditId: item.id,
          });
        }
        await (settled ?? release(supported));
        await resumeStoredChatOutboxes(host);
        await expectRetiredDictation(pending);
        const payload = findChatSendPayload(host);
        expect(payload.message).toBe(edited ? "Changed" : item.text);
        expect(payload.dictationAudio).toEqual(
          mode === "untouched" ? { wavBase64: "clip" } : undefined,
        );
      },
    );
  });
});

it.each(["save edit", "save after reconnect", "keep draft", "send text"])(
  "respects a queued editor already open when a size limit arrives: %s",
  async (action) => {
    const choice = vi.spyOn(dialogs, "showConfirmDialog").mockResolvedValue(action === "send text");
    onTestFinished(() => choice.mockRestore());
    const pending = await holdDictationPreflight();
    const { host, item, send, release } = pending;
    expect(beginQueuedMessageEdit(host, item.id)).toBe("started");
    const settled = release(true, 4);
    await afterMicrotasks();
    expect(choice).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(pending.dictationAudio.available).toBe(false);
    if (action === "save after reconnect") {
      host.connected = false;
      host.connectionEpoch++;
      markQueuedChatSendsWaitingForReconnect(host);
      await settled;
      host.connected = true;
      await resumeStoredChatOutboxes(host);
      expect(send).not.toHaveBeenCalled();
    }
    const save = action === "save edit" || action === "save after reconnect";
    if (save) {
      expect(updateQueuedMessageEdit(host, "Use these words")).toBe(true);
      await handleSendChat(host, "Use these words", { resumeQueuedMessageEditId: item.id });
    } else {
      expect(cancelQueuedMessageEdit(host)).toBe(true);
    }
    await settled;
    await resumeStoredChatOutboxes(host);
    expect(choice).toHaveBeenCalledTimes(save ? 0 : 1);
    expect(host.chatQueuedEdit).toBeNull();
    if (action === "keep draft") {
      expect(send).not.toHaveBeenCalled();
      expect(host.chatMessage).toBe(item.text);
      expect(host.chatQueue).toEqual([]);
      return;
    }
    await expectRetiredDictation(pending);
    const payload = findChatSendPayload(host);
    expect(payload.message).toBe(save ? "Use these words" : item.text);
    expect(payload).not.toHaveProperty("dictationAudio");
  },
);

it.each(["pending", "supported", "unsupported", "edited", "revoked"])(
  "requires explicit text retry after reconnect and edit cancellation: %s",
  async (mode) => {
    const pending = await holdDictationPreflight();
    const { host, item, send, dictationAudio, release } = pending;
    expect(beginQueuedMessageEdit(host, item.id)).toBe("started");
    if (mode === "edited") {
      expect(updateQueuedMessageEdit(host, "Changed")).toBe(true);
    }
    const settled = mode === "pending" ? undefined : release(mode !== "unsupported");
    await afterMicrotasks();
    if (mode === "revoked") {
      setDictationAudioEnabled(false);
      await afterMicrotasks();
    }
    host.connected = false;
    host.connectionEpoch++;
    markQueuedChatSendsWaitingForReconnect(host);
    expect(dictationAudio.available).toBe(false);
    const draft = mode === "pending" ? "" : "A newer draft";
    host.chatMessage = draft;
    await (settled ?? release(true));
    host.connected = true;
    await resumeStoredChatOutboxes(host);
    expect(send).not.toHaveBeenCalled();
    expect(cancelQueuedMessageEdit(host)).toBe(true);
    await resumeStoredChatOutboxes(host);
    expect(send).not.toHaveBeenCalled();
    expect(host.chatQueue).toMatchObject([
      {
        id: item.id,
        text: item.text,
        sendState: "failed",
        sendError: expect.stringContaining("again as text"),
      },
    ]);
    await retryQueuedChatMessage(host, item.id, { source: "user" });
    expect(host.chatMessage).toBe(draft);
    await expectRetiredDictation(pending);
    expect(findChatSendPayload(host).message).toBe(item.text);
    expect(findChatSendPayload(host)).not.toHaveProperty("dictationAudio");
  },
);

it("leaves a queued dictation edit alone and sends only the saved text", async () => {
  const pending = await holdDictationPreflight();
  const { host, item, send, release } = pending;
  expect(beginQueuedMessageEdit(host, item.id)).toBe("started");
  expect(updateQueuedMessageEdit(host, "Edited transcript")).toBe(true);
  await release(true);
  await resumeStoredChatOutboxes(host);
  expect(send).not.toHaveBeenCalled();
  await handleSendChat(host, "Edited transcript", { resumeQueuedMessageEditId: item.id });
  await expectRetiredDictation(pending);
  expect(findChatSendPayload(host).message).toBe("Edited transcript");
  expect(findChatSendPayload(host)).not.toHaveProperty("dictationAudio");
});

it("recovers each outstanding dictation independently after returning to its chat", () => {
  const host = makeChatHost({ chatMessage: "", sessionKey: "agent:main:a" });
  const first = trackDictationTurn(host, "client-a", host.sessionKey, undefined, "Draft A");
  host.sessionKey = "agent:main:b";
  const second = trackDictationTurn(host, "client-b", host.sessionKey, undefined, "Draft B");
  second("accepted-b");
  first("accepted-a");
  for (const id of ["a", "b"]) {
    host.sessionKey = `agent:main:${id}`;
    host.chatMessage = "";
    reconcileChatRunLifecycle(host, { runId: `client-${id}`, outcome: "interrupted" });
    expect(host.chatMessage).toBe("");
    reconcileChatRunLifecycle(host, { runId: `accepted-${id}`, outcome: "interrupted" });
    expect(host.chatMessage).toBe(`Draft ${id.toUpperCase()}`);
    expect(host.chatError).toContain("again as text");
  }
});

it.each(["rejected", "uncertain", "provider"])(
  "keeps %s dictation out of the outbox and retries only as text",
  async (failure) => {
    const dictationAudio = createDictationAudio();
    const send = vi.fn().mockResolvedValue({ status: "started" });
    if (failure === "uncertain") {
      send.mockRejectedValueOnce(
        new GatewayProtocolRequestTimeoutError({
          method: "chat.send",
          timeoutMs: 30000,
          requestSent: true,
        }),
      );
    } else if (failure === "rejected") {
      send.mockResolvedValueOnce({ status: "error" });
    }
    const host = makeChatHost({
      chatMessage: "Keep these words",
      requestHandlers: { "chat.dictationSupport": { supported: true }, "chat.send": send },
    });
    await handleSendChat(host, undefined, {
      dictationAudio,
    });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ dictationAudio: { wavBase64: "clip" } }),
    );
    if (failure === "provider") {
      handleChatGatewayEvent(host, {
        sessionKey: host.sessionKey,
        runId: String(findChatSendPayload(host).idempotencyKey),
        state: "error",
        errorMessage: "Provider rejected audio",
      });
    }
    expect(host.chatMessage).toBe("Keep these words");
    expect(host.chatError).toContain("again as text");
    expect(listStoredChatOutboxes(host)).toEqual([]);
    await handleSendChat(host);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).not.toHaveProperty("dictationAudio");
  },
);

describe("attachment frame admission", () => {
  const sizeLimitError =
    "The attachments exceed the size limit (brief.pdf). Use smaller files or send fewer at once if each fits on its own.";
  const frameLimitedHello = (maxPayload: number) => ({
    ...sessionMutationGatewayHello(),
    policy: { maxPayload, attachments: { maxBytes: 100, maxImageBytes: 100 } },
  });
  const queuedAttachmentBatch = (host: ChatHost) =>
    expectDefined(listStoredChatOutboxes(host)[0]?.queue[0], "stored attachment batch");

  it.each([
    { message: "@Alex review these", chatRunId: null },
    { message: "/approve approval-1 allow-once", chatRunId: "active-run" },
  ])(
    "retains the complete oversized $message draft before transmission",
    async ({ message, chatRunId }) => {
      const { attachments, dataUrls } = createDeliveryAttachmentBatch();
      const mentions = message.startsWith("@")
        ? [{ profileId: "profile-alex", start: 0, end: 5 }]
        : [];
      const replyTarget = { messageId: "reply-source", text: "Earlier question" };
      const showToast = vi.spyOn(toast, "showToast").mockReturnValue(true);
      const host = makeChatHost({
        hello: frameLimitedHello(256 * 1024 + 92),
        chatMessage: message,
        chatRunId,
        chatMentions: mentions,
        chatReplyTarget: replyTarget,
        chatAttachments: attachments,
        requestHandlers: { "chat.send": { status: "started" } },
      });

      expect(await handleSendChat(host)).toBeUndefined();

      expectRequestCounts(host.request, { "chat.send": 0 });
      expect(host.chatMessage).toBe(message);
      expect(host.chatMentions).toEqual(mentions);
      expect(host.chatReplyTarget).toEqual(replyTarget);
      expect(host.chatAttachments).toEqual(attachments);
      expect(host.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(dataUrls);
      expect(host.chatQueue).toEqual([]);
      expect(listStoredChatOutboxes(host)).toEqual([]);
      expect(showToast).toHaveBeenCalledExactlyOnceWith({
        severity: "error",
        message: sizeLimitError,
      });
    },
  );

  it("fails a restored batch under the current frame limit without consuming its payload or retrying", async () => {
    const { attachments, dataUrls } = createDeliveryAttachmentBatch();
    const source = makeChatHost({
      connected: false,
      hello: frameLimitedHello(25 * 1024 * 1024),
      chatMessage: "Review these after reconnect",
      chatAttachments: attachments,
      requestHandlers: {
        "chat.history": {
          messages: [],
          sessionInfo: { key: "agent:main", hasActiveRun: false, status: "done" },
        },
        "chat.send": { status: "started" },
      },
    });
    await handleSendChat(source);
    const original = queuedAttachmentBatch(source);
    expect(original.attachmentPayload).toBeDefined();
    reloadChatDocumentStorage(attachments);
    const restored = makeChatHost({
      client: source.client,
      chatMessage: "Keep this newer draft",
      hello: frameLimitedHello(256 * 1024 + 92),
    });
    const expectedRow = {
      id: original.id,
      sendState: "failed",
      sendError: sizeLimitError,
      sendAttempts: 0,
      attachmentPayload: original.attachmentPayload,
    };

    await resumeStoredChatOutboxes(restored);

    expectRequestCounts(source.request, { "chat.send": 0 });
    expect(listStoredChatOutboxes(restored)[0]?.queue[0]).toMatchObject(expectedRow);
    expect(restored.chatError).toBe(sizeLimitError);

    await retryQueuedChatMessage(restored, original.id, { source: "user" });

    expectRequestCounts(source.request, { "chat.send": 0 });
    const failed = queuedAttachmentBatch(restored);
    expect(failed).toMatchObject(expectedRow);
    const hydrated = await prepareOutboxPayload(restored, failed);
    expect(
      hydrated.status === "ready" ? hydrated.update.attachments?.map(getChatAttachmentDataUrl) : [],
    ).toEqual(dataUrls);
    expect(restored.chatMessage).toBe("Keep this newer draft");
  });
});

describe("structured Goal admission", () => {
  const intent = { kind: "session-goal-start", version: 1, issuedAtMs: 1_788_000_000_000 } as const;

  it.each([undefined, { id: " goal-a ", updatedAt: -1.5 }])(
    "durably restores an attachment-backed Goal intent with precondition %j",
    async (expectedCompletedGoal) => {
      const captured = { ...intent, ...(expectedCompletedGoal ? { expectedCompletedGoal } : {}) };
      const send = vi
        .fn()
        .mockRejectedValueOnce(
          new GatewayProtocolRequestTimeoutError({
            method: "chat.send",
            timeoutMs: 30_000,
            requestSent: true,
          }),
        )
        .mockResolvedValue({ status: "started" });
      const attachment = createStagedAttachment("guarded-goal-file");
      const source = makeChatHost({
        chatMessage: "Keep this guarded objective",
        chatAttachments: [attachment],
        currentSessionId: "incarnation-a",
        requestHandlers: { "chat.send": send },
      });
      await handleSendChat(source, undefined, { intent: captured });
      expect(send).toHaveBeenCalledTimes(1);
      const stored = expectDefined(listStoredChatOutboxes(source)[0]?.queue[0], "durable Goal row");
      expect(stored).toMatchObject({ intent: captured, sendState: "waiting-reconnect" });
      expect(stored?.attachmentPayload).toBeDefined();
      reloadChatDocumentStorage([attachment]);
      const restored = makeChatHost({ client: source.client, currentSessionId: "incarnation-a" });
      await resumeStoredChatOutboxes(restored);
      await retryQueuedChatMessage(restored, stored.id, { source: "user" });
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1]?.[0]).toMatchObject({
        intent: captured,
        message: "Keep this guarded objective",
        idempotencyKey: send.mock.calls[0]?.[0].idempotencyKey,
        attachments: [expect.objectContaining({ fileName: "brief.pdf" })],
      });
      expect(listStoredChatOutboxes(restored)).toEqual([]);
    },
  );

  it.each([
    { unexpected: true },
    { expectedCompletedGoal: null },
    { expectedCompletedGoal: [] },
    { expectedCompletedGoal: { id: "g" } },
    { expectedCompletedGoal: { updatedAt: 1 } },
    { expectedCompletedGoal: { id: "", updatedAt: 1 } },
    { expectedCompletedGoal: { id: 1, updatedAt: 1 } },
    { expectedCompletedGoal: { id: "g", updatedAt: "1" } },
    { expectedCompletedGoal: { id: "g", updatedAt: Infinity } },
    { expectedCompletedGoal: { id: "g", updatedAt: 1, status: "complete" } },
  ])("rejects malformed stored Goal metadata %j without dropping its intent", (metadata) => {
    expect(
      normalizeStoredQueueItem({
        id: "bad",
        text: "Guarded objective",
        createdAt: 1,
        intent: { ...intent, ...metadata },
      }),
    ).toBeNull();
  });

  it("keeps an idle Goal behind an older queued message", async () => {
    const host = makeChatHost({
      chatRunId: "active-run",
      chatMessage: "Start this objective after the queued work",
      requestHandlers: {
        "chat.history": {
          messages: [],
          sessionInfo: { key: "agent:main", hasActiveRun: false, status: "done" },
        },
        "chat.send": { status: "started", runId: "queued-run" },
      },
    });
    await handleSendChat(host, "older queued input", { followUpMode: "queue" });
    host.chatRunId = null;

    await handleSendChat(host, undefined, { intent });

    const sends = host.request.mock.calls.filter(([method]) => method === "chat.send");
    expect(sends).toHaveLength(1);
    expect(sends[0]?.[1]).toMatchObject({ message: "older queued input" });
    expect(sends[0]?.[1]).not.toHaveProperty("intent");
    expect(host.chatQueue).toContainEqual(
      expect.objectContaining({
        text: "Start this objective after the queued work",
        intent,
        sendAttempts: 0,
      }),
    );
  });

  it.each(["/stop", "  /goal clear\nkeep   this literal  "])(
    "sends %j as an objective without command interpretation",
    async (objective) => {
      const host = makeChatHost({
        chatMessage: objective,
        chatGoalDraftMode:
          objective === "/stop" ? { action: "start" } : { action: "start", fromCommand: true },
        chatAttachments: [createStagedAttachment("goal-document")],
        chatReplyTarget: {
          messageId: "message-a",
          sourceMessageId: "entry-a",
          text: "Earlier question",
        },
        getWorkContext: () => ({
          page: "chat",
          title: "Ambient context must not become a Goal objective",
        }),
        currentSessionId: "incarnation-a",
        chatDisplayedLeafEntryId: "leaf-a",
        requestHandlers: { "chat.send": { status: "started" } },
      });
      await handleSendChat(host, undefined, { intent });
      expect(findChatSendPayload(host)).toMatchObject({
        message: objective,
        replyToId: "entry-a",
        attachments: [expect.objectContaining({ mimeType: "application/pdf" })],
        intent,
        sessionId: "incarnation-a",
        expectedLeafEntryId: "leaf-a",
      });
      expect(host.request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(1);
      expect(host.request.mock.calls.some(([method]) => method === "chat.abort")).toBe(false);
      expect(host.chatMessage).toBe("");
    },
  );

  it.each(["busy", "offline", "annotation"])(
    "preserves the complete draft when %s prevents Goal admission",
    async (reason) => {
      const attachment =
        reason === "annotation"
          ? createBrowserAnnotationAttachment(
              "goal-annotation",
              "Do not append this to the objective",
            )
          : createStagedAttachment(`goal-${reason}`);
      const host = makeChatHost({
        chatMessage: "Keep this objective",
        chatAttachments: [attachment],
        connected: reason !== "offline",
        chatRunId: reason === "busy" ? "existing-run" : null,
        requestHandlers: {},
      });
      await handleSendChat(host, undefined, { intent });
      expect(host.chatMessage).toBe("Keep this objective");
      expect(host.chatAttachments).toEqual([attachment]);
      expect(host.request).not.toHaveBeenCalled();
      expect(host.lastError).toBeTruthy();
    },
  );

  it("restores a rejected objective and retains the original run identity on a stored Retry", async () => {
    let reject = true;
    const goalMode = { action: "start" as const, sessionId: "incarnation-a" };
    const host = makeChatHost({
      chatMessage: "Start this exactly once",
      chatGoalDraftMode: goalMode,
      currentSessionId: "incarnation-a",
      chatDisplayedLeafEntryId: "leaf-a",
      requestHandlers: {
        "chat.send": () => {
          if (reject) {
            throw new GatewayRequestError({
              code: "INVALID_REQUEST",
              message: "Goal admission rejected",
            });
          }
          return { status: "started" };
        },
      },
    });
    await handleSendChat(host, undefined, { intent });
    expect(host.chatMessage).toBe("Start this exactly once");
    expect(host.chatGoalDraftMode).toBe(goalMode);

    reject = false;
    host.chatGoalDraftMode = null;
    host.chatMessage = "A separate conversation draft";
    const original = findChatSendPayload(host);
    const queued = {
      id: "goal-retry",
      text: "Start this exactly once",
      createdAt: Date.now(),
      intent,
      sessionId: "incarnation-a",
      expectedLeafEntryId: "leaf-a",
      sendRunId: String(original.idempotencyKey),
      sendState: "failed" as const,
      sessionKey: host.sessionKey,
    };
    const { admitQueuedMessageForSession } =
      await import("./chat-outbox-admission.test-support.ts");
    expect(
      admitQueuedMessageForSession(host, captureChatOutboxAdmission(host, host.sessionKey), queued),
    ).toBe(true);
    host.currentSessionId = "incarnation-b";
    host.chatDisplayedLeafEntryId = "leaf-b";
    await retryQueuedChatMessage(host, queued.id, { source: "user" });
    const requests = host.request.mock.calls.filter(([method]) => method === "chat.send");
    expect(requests).toHaveLength(2);
    expect(requests[1]?.[1]).toEqual(original);
    expect(host.chatMessage).toBe("A separate conversation draft");
  });
});

describe("composer recovery", () => {
  it.each(["attachment", "reply", "goal"])(
    "does not mix a failed model-wait draft with a newer %s-only draft",
    async (edit) => {
      const switchUpdate = createDeferred<boolean>();
      const newerAttachment =
        edit === "attachment" ? createStagedAttachment("newer-picker-attachment") : null;
      const newerReply = edit === "reply" ? { messageId: "newer-quote", text: "New quote" } : null;
      const newerGoal = edit === "goal" ? { action: "start" as const } : null;
      const host = makeChatHost({
        requestHandlers: {},
        chatMessage: "keep this send separate",
        pendingSettingsPatches: { "agent:main": switchUpdate.promise },
      });

      const send = handleSendChat(host);
      await Promise.resolve();
      expect(host.chatMessage).toBe("");
      expect(host.chatQueue[0]?.sendState).toBe("waiting-model");
      host.chatAttachments = newerAttachment ? [newerAttachment] : [];
      host.chatReplyTarget = newerReply;
      host.chatGoalDraftMode = newerGoal;

      switchUpdate.resolve(false);
      await send;

      expect(host.request).not.toHaveBeenCalled();
      expect(host.chatMessage).toBe("");
      expect(host.chatAttachments).toEqual(newerAttachment ? [newerAttachment] : []);
      expect(host.chatReplyTarget).toBe(newerReply);
      expect(host.chatGoalDraftMode).toBe(newerGoal);
      expect(host.chatQueue[0]).toMatchObject({
        sendError:
          "Couldn’t update session settings. The update was interrupted. Review the settings before trying again.",
        sendState: "failed",
        text: "keep this send separate",
      });
      if (newerAttachment) {
        expect(getChatAttachmentDataUrl(newerAttachment)).toBe(attachmentDataUrl);
      }
    },
  );
});

describe("reply submission", () => {
  it.each([
    {
      message: "continue",
      target: { messageId: "reply-source-1", text: "quoted body", senderLabel: "A *B* [C]" },
      text: "> **A \\*B\\* \\[C\\]:** quoted body\n\ncontinue",
      replyToId: undefined,
      status: "started",
    },
    {
      message: "continue",
      target: {
        messageId: "id:transcript-abc",
        text: "quoted body",
        senderLabel: "Molty",
        sourceMessageId: "transcript-abc",
      },
      text: "continue",
      replyToId: "transcript-abc",
      status: "started",
    },
    {
      message: "retry this",
      target: { messageId: "reply-source-2", text: "quoted body", senderLabel: "User" },
      text: "> **User:** quoted body\n\nretry this",
      replyToId: undefined,
      status: "error",
    },
  ])(
    "transfers $target.messageId to its $status submission",
    async ({ message, target, text, replyToId, status }) => {
      const sent = createDeferred<unknown>();
      const host = makeChatHost({
        requestHandlers: { "chat.send": () => sent.promise },
        chatMessage: message,
        chatReplyTarget: target,
      });
      const send = handleSendChat(host);
      await Promise.resolve();
      expect(host.chatReplyTarget).toBeNull();
      expect(host.chatQueue[0]?.text).toBe(text);
      expect(host.chatQueue[0]?.replyToId).toBe(replyToId);
      sent.resolve({ runId: host.chatQueue[0]?.sendRunId, status });
      await send;
      expect(host.chatReplyTarget).toBeNull();
      expect(host.chatMessage).toBe("");
      if (replyToId) {
        expect(findChatSendPayload(host)).toMatchObject({ message: text, replyToId });
      }
      if (status === "error") {
        expect(host.chatQueue[0]).toMatchObject({ sendState: "failed", text });
      }
    },
  );
});

describe("failure recovery submission", () => {
  it.each([
    { locale: "en", messageId: "quoted-message", text: "Quoted reply without a transcript ID" },
    {
      locale: "es",
      messageId: "stored-message",
      sourceMessageId: "stored-source",
      text: "A different selected reply",
    },
  ] as const)(
    "keeps the retry payload independent of $locale and $messageId",
    async ({ locale, ...reply }) => {
      onTestFinished(() => i18n.setLocale("en"));
      await i18n.setLocale(locale);
      expect(i18n.getLocale()).toBe(locale);
      const context = {
        page: "chat",
        title: "Changed ambient work",
        sessionKey: "agent:main:work",
      };
      const host = makeChatHost({
        chatMessage: "Keep this unrelated draft",
        chatReplyTarget: reply,
        getWorkContext: () => context,
        requestHandlers: { "chat.send": { status: "started" } },
      });
      publishAppContext(host);
      const submit = vi.fn(async (message?: string, options?: ChatSendSubmitOptions) => {
        await handleSendChat(host, message, options);
      });
      const actions = createChatPaneRunRecoveryActions(
        Object.assign(host, { handleSendChat: submit }),
        {
          canSend: true,
          isCurrent: () => true,
          latestFailedRunId: () => "failed-run",
          readConfirmedModel: () => ({ modelProvider: "fixture", model: "model" }),
        },
      );

      actions.onRetryRun?.("failed-run");
      expect(submit).toHaveBeenCalledOnce();
      await submit.mock.results[0]?.value;

      const request = findChatSendPayload(host);
      expect(request.message).toBe(
        "Continue from where you stopped. Check which actions already completed before retrying anything.",
      );
      expect(request.idempotencyKey).toBe("retry:failed-run");
      expect(request).not.toHaveProperty("replyToId");
      expect(request).not.toHaveProperty("workContext");
      expect(request).not.toHaveProperty("appContext");
      expect(host.chatMessage).toBe("Keep this unrelated draft");
      expect(host.chatReplyTarget).toEqual(reply);
    },
  );
  it("retains app context for ordinary sends", async () => {
    const ordinary = makeChatHost({
      chatMessage: "Send the ordinary draft",
      requestHandlers: { "chat.send": { status: "started" } },
    });
    publishAppContext(ordinary);
    await handleSendChat(ordinary);
    expect(findChatSendPayload(ordinary).appContext).toEqual([
      { title: "Changed app", uri: "https://example.test/app" },
    ]);
  });
});

describe("Home work context admission", () => {
  it.each([
    ["a Goal", "Draft the welcome email", true],
    ["!status", "!status", false],
    ["an unknown command", "/review-this", false],
  ])(
    "keeps an attached plugin reference after %s, which carries no context",
    async (_, text, goal) => {
      const reference = createChatWorkContextAttachment({
        page: "workboard",
        title: "Welcome email",
      });
      const host = makeChatHost({
        chatMessage: text,
        chatAttachments: [reference],
        requestHandlers: { "chat.send": { status: "started" } },
      });
      await handleSendChat(
        host,
        undefined,
        goal ? { intent: { kind: "session-goal-start", version: 1, issuedAtMs: 1 } } : undefined,
      );
      expect(findChatSendPayload(host)).not.toHaveProperty("workContext");
      expect(host.chatAttachments).toEqual([reference]);
    },
  );

  it("sends an attached plugin reference once as work context, never as a file", async () => {
    const card = { page: "workboard", title: "Welcome email", detail: { cardId: "card-1" } };
    const host = makeChatHost({
      chatMessage: "Draft a reply",
      chatAttachments: [createChatWorkContextAttachment(card)],
      getWorkContext: () => undefined,
      requestHandlers: { "chat.send": { status: "started" } },
    });
    await handleSendChat(host);
    expect(findChatSendPayload(host)).toMatchObject({
      message: "Draft a reply",
      workContext: card,
    });
    expect(findChatSendPayload(host).attachments).toBeUndefined();
    expect(host.chatAttachments).toEqual([]);
    host.chatMessage = "And another";
    await handleSendChat(host);
    const sends = host.request.mock.calls.filter(([method]) => method === "chat.send");
    expect(sends).toHaveLength(2);
    expect(sends[1]?.[1]).not.toHaveProperty("workContext");
  });

  it.each([
    "queued",
    "included",
    "excluded",
    "/new",
    "/stop",
    "/review-this",
    "!status",
    "stop",
    "",
  ])("captures ambient context only for ordinary input (%j)", async (mode) => {
    const ordinary = ["queued", "included", "excluded", "stop"].includes(mode);
    const context = { page: "chat", title: "Original work", sessionKey: "agent:main:parser" };
    const getWorkContext = vi.fn(() => (mode === "excluded" ? undefined : context));
    const message = ordinary && mode !== "stop" ? "Explain this task" : mode;
    const host = makeChatHost({
      connected: mode !== "queued",
      chatMessage: message,
      getWorkContext,
      createChatSession: vi.fn(async () => true),
      requestHandlers: { "chat.send": { status: "started" } },
    });
    await handleSendChat(host);
    if (mode === "queued") {
      context.title = "Later work";
      expect(host.chatQueue).toHaveLength(1);
      expect(host.chatQueue[0]).toMatchObject({
        text: message,
        workContext: { page: "chat", title: "Original work" },
      });
    } else if (ordinary) {
      expect(findChatSendPayload(host).message).toBe(message);
      expect(findChatSendPayload(host).workContext).toEqual(
        mode === "included" || mode === "stop" ? context : undefined,
      );
      expect(host.chatLocalInputHistoryBySession[host.sessionKey]?.[0]?.text).toBe(message);
    } else {
      expect(getWorkContext).not.toHaveBeenCalled();
      if (mode === "/review-this") {
        expect(findChatSendPayload(host).message).toBe(message);
      }
    }
  });
});

describe("handleSendChat immediate local commands", () => {
  it.each(["widget", "typed"])("sends %s stop as text during an active run", async (source) => {
    const host = makeChatHost({
      chatMessage: "stop",
      chatRunId: "active-source-run",
      requestHandlers: { "chat.send": { status: "started" } },
    });
    if (source === "widget") {
      await handleSendChat(host, "stop", { widgetPrompt: true });
      expect(findChatSendPayload(host).widgetPrompt).toBe(true);
      expect(host.chatQueue).toEqual([]);
    } else {
      await handleSendChat(host);
    }
    expect(findChatSendPayload(host).message).toBe("stop");
    expect(host.request.mock.calls.some(([method]) => method.endsWith(".abort"))).toBe(false);
  });

  it.each(["completed", "failed"] as const)(
    "runs /fork immediately and retains staged files when %s",
    async (result) => {
      const attachment = createStagedAttachment("fork-attachment");
      const forkChatSession = vi.fn(async () => result);
      const host = makeChatHost({
        chatMessage: "/fork Release plan",
        chatRunId: "active-source-run",
        chatAttachments: [attachment],
        forkChatSession,
        requestHandlers: {},
      });
      await handleSendChat(host);
      expect(forkChatSession).toHaveBeenCalledExactlyOnceWith("Release plan");
      expect(host.chatMessage).toBe(result === "completed" ? "" : "/fork Release plan");
      expect(host.chatAttachments).toHaveLength(1);
      expect(host.chatAttachments[0]).toMatchObject(attachment);
      expect(getChatAttachmentDataUrl(host.chatAttachments[0]!)).toBe(attachmentDataUrl);
      expect(host.chatQueue).toEqual([]);
      expect(host.request).not.toHaveBeenCalled();
    },
  );

  it.each(["draft", "session"])("preserves a newer %s while /fork settles", async (change) => {
    const pending = createDeferred<"failed">();
    const admitted = createDeferred();
    const forkChatSession = vi.fn(() => {
      admitted.resolve();
      return pending.promise;
    });
    const host = makeChatHost({ chatMessage: "/fork", forkChatSession, requestHandlers: {} });
    const sending = handleSendChat(host);
    await admitted.promise;
    expect(forkChatSession).toHaveBeenCalledExactlyOnceWith(undefined);
    if (change === "session") {
      host.sessionKey = "agent:main:new-selection";
    }
    const attachment = createStagedAttachment("new-fork-draft-attachment");
    host.chatMessage = "A newer draft";
    host.chatAttachments = [attachment];
    pending.resolve("failed");
    await sending;
    expect(host.chatMessage).toBe("A newer draft");
    expect(host.chatAttachments).toEqual([attachment]);
    expect(host.request).not.toHaveBeenCalled();
  });

  it("shows export read failures without clearing the draft or staged attachments", async () => {
    const attachment = createStagedAttachment("failed-export-att");
    const host = makeChatHost({
      chatMessage: "/export",
      chatAttachments: [attachment],
      exportCurrentChat: async () => {
        throw new Error("History unavailable; retry export.");
      },
      requestHandlers: {},
    });
    await handleSendChat(host);
    expect(host.chatError).toContain("History unavailable; retry export.");
    expect(host.chatMessage).toBe("/export");
    expect(host.chatAttachments).toEqual([attachment]);
    expect(host.request).not.toHaveBeenCalled();
  });

  it.each(["draft", "session"])("keeps a newer %s intact when export finishes", async (change) => {
    const exported = createDeferred<"downloaded">();
    const attachment = createStagedAttachment("pending-export-att");
    const exportCurrentChat = vi.fn(() => exported.promise);
    const host = makeChatHost({
      chatMessage: "/export",
      chatAttachments: [attachment],
      exportCurrentChat,
      requestHandlers: {},
    });
    const sending = handleSendChat(host);
    await vi.waitFor(() => expect(exportCurrentChat).toHaveBeenCalledOnce());
    const nextDraft = change === "draft" ? "Keep this new draft" : "/export";
    if (change === "session") {
      host.sessionKey = "agent:main:other";
    }
    host.chatMessage = nextDraft;
    exported.resolve("downloaded");
    await sending;

    expect(host.chatMessage).toBe(nextDraft);
    expect(host.chatAttachments).toEqual([attachment]);
    expect(getChatAttachmentDataUrl(attachment)).toBe(attachmentDataUrl);
    expect(host.request).not.toHaveBeenCalled();
  });

  it.each([
    { command: "/export", result: "downloaded" },
    { command: "/export-session", result: "empty" },
  ] as const)(
    "corrects a rejected $command path and handles a $result export",
    async ({ command, result }) => {
      const draft = `${command} reports/conversation.html`;
      const attachment = createStagedAttachment("export-att");
      const exportCurrentChat = vi.fn(() => result);
      const afterCommit = vi.fn(() => () => undefined);
      const host = makeChatHost({
        chatMessage: draft,
        chatAttachments: [attachment],
        exportCurrentChat,
        renderLifecycle: { afterCommit },
        requestHandlers: {},
      });
      await handleSendChat(host);
      expect(exportCurrentChat).not.toHaveBeenCalled();
      expect(host.request).not.toHaveBeenCalled();
      expect(host.chatError).toBe(
        "The Control UI downloads Markdown through your browser. Run /export without a file path.",
      );
      expect(host.chatMessage).toBe(draft);
      expect(host.chatAttachments).toEqual([attachment]);
      expect(getChatAttachmentDataUrl(attachment)).toBe(attachmentDataUrl);
      expect(host.chatQueue).toEqual([]);

      host.chatMessage = command;
      await handleSendChat(host);
      expect(exportCurrentChat).toHaveBeenCalledOnce();
      expect(host.request).not.toHaveBeenCalled();
      expect(host.chatError).toBeNull();
      expect(host.lastError).toBeNull();
      expect(host.chatMessages).toEqual(
        result === "empty"
          ? [
              expect.objectContaining({
                role: "system",
                content: "No messages to export yet.",
              }),
            ]
          : [],
      );
      expect(afterCommit).toHaveBeenCalledTimes(result === "empty" ? 1 : 0);
      expect(host.chatMessage).toBe("");
      expect(host.chatAttachments).toEqual([attachment]);
      expect(getChatAttachmentDataUrl(attachment)).toBe(attachmentDataUrl);
      expect(host.chatQueue).toStrictEqual([]);
    },
  );

  it.each([true, false])(
    "settles staged attachments when session creation succeeds: %s",
    async (created) => {
      const attachment = createStagedAttachment("new-session-att");
      let attachmentsAtCreation: ChatAttachment[] | undefined;
      const replyTarget = { messageId: "quoted-before-new", text: "Keep this quote" };
      const host = createImmediateCommandHost("/new", attachment, { chatReplyTarget: replyTarget });
      host.createChatSession = vi.fn(async () => {
        if (created) {
          attachmentsAtCreation = [...host.chatAttachments];
          host.sessionKey = "agent:main:new";
        }
        return created;
      });
      await handleSendChat(host);
      expect(host.createChatSession).toHaveBeenCalledOnce();
      if (created) {
        expect(attachmentsAtCreation).toStrictEqual([]);
        expect(host.chatAttachments).toStrictEqual([]);
      } else {
        expect(host.chatMessage).toBe("/new");
        expect(host.chatReplyTarget).toEqual(replyTarget);
        expect(host.chatAttachments).toHaveLength(1);
        expect(host.chatAttachments[0]).toMatchObject(attachment);
        expect(getChatAttachmentDataUrl(host.chatAttachments[0]!)).toBe(attachmentDataUrl);
      }
    },
  );
});

describe("handleSendChat session ownership", () => {
  it.each(
    [false, true].flatMap((pendingHistory) =>
      [false, true].map((structured) => ({ pendingHistory, structured })),
    ),
  )(
    "retires the previous run error after local retry (pending history: $pendingHistory, structured: $structured)",
    async ({ pendingHistory, structured }) => {
      const failed: ChatHistoryResult = {
        messages: [],
        sessionInfo: {
          key: "main",
          kind: "direct",
          updatedAt: 1,
          status: "failed",
          hasActiveRun: false,
          lastRunId: "run-first",
          lastRunError: "Earlier preparation failed. Retry after repairing the workspace.",
        },
      };
      const refresh = createDeferred<ChatHistoryResult>();
      const history = vi.fn().mockResolvedValueOnce(failed).mockReturnValue(refresh.promise);
      const host = makeChatHost({
        sessionKey: "main",
        chatMessage: "Try again",
        requestHandlers: {
          "chat.history": history,
          "chat.send": { status: "started" },
        },
      });
      await loadChatHistory(host);
      expect(host.chatRunError?.summary).toContain(failed.sessionInfo!.lastRunError);
      const diagnostic = getChatSessionProjection(host).runs["run-first"];
      const loading = pendingHistory ? loadChatHistory(host) : undefined;
      try {
        const sending = handleSendChat(
          host,
          undefined,
          structured
            ? { intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() } }
            : undefined,
        );
        if (!structured) {
          expect(host.chatRunError).toBeNull();
        }
        if (pendingHistory) {
          expectRequestCounts(host.request, { "chat.send": 0 });
          refresh.resolve(failed);
          await loading;
        }
        await sending;
        const runId = String(findChatSendPayload(host).idempotencyKey);
        expect(host.chatRunId).toBe(runId);
        handleChatGatewayEvent(host, {
          sessionKey: "main",
          runId,
          state: "final",
          message: { role: "assistant", content: "Recovery completed." },
        });

        expect(host.chatMessages.at(-1)).toMatchObject({ content: "Recovery completed." });
        expect(host.chatRunStatus).toMatchObject({ phase: "done", runId });
        expect(host.chatRunId).toBeNull();
        expect(host.lastError).toBeNull();
        expect(getChatSessionProjection(host).runs["run-first"]).toEqual(diagnostic);
        expect(host.chatRunError).toBeNull();
      } finally {
        reconcileChatRunLifecycle(host, { clearRunStatus: true });
      }
    },
  );

  it.each([
    { source: "live", previous: false, status: "failed" },
    { source: "history", previous: false, status: "failed" },
    { source: "history", previous: true, status: "done" },
    { source: "history", previous: true, status: "failed" },
  ] as const)(
    "keeps a $source $status receipt scoped before ACK (previous run: $previous)",
    async ({ source, previous, status }) => {
      const ack = createDeferred<{ status: "started" }>();
      const error = previous ? "Old failure" : "This run failed before its ACK arrived";
      const historyResult = (runId: string): ChatHistoryResult => ({
        messages: [],
        sessionInfo: {
          key: "main",
          kind: "direct",
          updatedAt: 1,
          status,
          hasActiveRun: false,
          lastRunId: runId,
          ...(status === "failed" ? { lastRunError: error } : {}),
        },
      });
      const host = makeChatHost({
        sessionKey: "main",
        chatMessage: "A new turn",
        requestHandlers: {
          "chat.send": () => ack.promise,
          ...(previous ? { "chat.history": historyResult("old-run") } : {}),
        },
      });
      const sending = handleSendChat(host);
      try {
        await vi.waitFor(() => expect(findChatSendPayload(host)).toBeDefined());
        const runId = String(findChatSendPayload(host).idempotencyKey);
        if (source === "live") {
          handleChatGatewayEvent(host, {
            sessionKey: "main",
            runId,
            state: "error",
            errorMessage: error,
          });
        } else if (previous) {
          await loadChatHistory(host);
        } else {
          host.request.mockImplementationOnce(async () => historyResult(runId));
          await loadChatHistory(host, { deferBranches: true });
        }
        if (previous) {
          expect(host.chatRunId).toBeNull();
          expect(host.chatRunError).toBeNull();
          expect(getChatSessionProjection(host).runs["old-run"]).toBeUndefined();
        } else {
          const diagnostic = host.chatRunError;
          expect(diagnostic?.summary).toContain(error);
          ack.resolve({ status: "started" });
          await sending;
          expect(host.chatRunId).toBeNull();
          expect(host.chatRunError).toEqual(diagnostic);
        }
      } finally {
        ack.resolve({ status: "started" });
        await sending;
        reconcileChatRunLifecycle(host, { clearRunStatus: true });
      }
    },
  );

  it.each(["resolved", "rejected"])(
    "holds an offline queue through cold recovery and a %s history read",
    async (readinessResult) => {
      const history = createDeferred<unknown>();
      let interruptReadiness = readinessResult === "rejected";
      let pending = false;
      const host = makeChatHost({
        connected: false,
        chatMessage: "offline later turn",
        requestHandlers: {
          "chat.history": (params: { limit?: number }) =>
            history.promise.then((result) => {
              if (params.limit === 1 && interruptReadiness) {
                throw new Error("History interrupted during recovery");
              }
              return result;
            }),
          "chat.send": { status: "started" },
        },
        hasPendingInitialTurn: () => pending,
      });
      const readiness = vi.spyOn(host.client!, "recoveryScopeReady", "get").mockReturnValue(false);
      await handleSendChat(host);
      expect(host.chatMessage).toBe("");
      expect(host.chatQueue).toMatchObject([{ text: "offline later turn", sendAttempts: 0 }]);
      const originalId = host.chatQueue[0]!.sendRunId;
      host.connected = true;
      readiness.mockReturnValue(true);
      const drain = resumeStoredChatOutboxes(host);
      const loading = loadChatHistory(host);
      await vi.waitFor(() =>
        expect(host.request).toHaveBeenCalledWith(
          "chat.history",
          { sessionKey: host.sessionKey, limit: 1 },
          { timeoutMs: 30_000 },
        ),
      );
      readiness.mockReturnValue(false);
      history.resolve({
        messages: [],
        sessionInfo: {
          key: host.sessionKey,
          hasActiveRun: false,
          status: "failed",
          lastRunId: "previous-run",
          lastRunError: "Earlier preparation failed",
        },
      });
      await drain;
      await loading;
      expect(host.chatRunError?.summary).toContain("Earlier preparation failed");
      expectRequestCounts(host.request, { "chat.send": 0 });
      expect(host.chatQueue).toMatchObject([
        { text: "offline later turn", sendAttempts: 0, sendRunId: originalId },
      ]);
      interruptReadiness = false;
      pending = true;
      readiness.mockReturnValue(true);
      await resumeStoredChatOutboxes(host);
      expectRequestCounts(host.request, { "chat.send": 0 });
      pending = false;
      await resumeStoredChatOutboxes(host);
      expect(host.chatRunError).toBeNull();
      expect(findChatSendPayload(host)).toMatchObject({
        message: "offline later turn",
        idempotencyKey: originalId,
      });
    },
  );

  it("never drains an offline text submission under a different authenticated account", async () => {
    const host = makeChatHost({
      connected: false,
      chatMessage: "Alice offline input",
      requestHandlers: { "chat.send": { status: "started" } },
    });
    await handleSendChat(host);
    expect(host.chatQueue).toHaveLength(1);
    const scope = vi.spyOn(host.client!, "recoveryScope", "get").mockReturnValue("bob-account");
    host.connected = true;
    await resumeStoredChatOutboxes(host);
    expectRequestCounts(host.request, { "chat.send": 0 });
    expect(listStoredChatOutboxes(host)).toEqual([]);
    scope.mockRestore();
    expect(listStoredChatOutboxes(host)[0]?.queue[0]?.text).toBe("Alice offline input");
  });
});
