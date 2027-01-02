/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { AgentsListResult } from "../../api/types.ts";
import { makeBootRoster } from "../../app/bootstrap.test-support.ts";
import type { ChatAttachment, ChatQueueItem } from "../../lib/chat/chat-types.ts";
import * as payloadRead from "../../lib/chat/outbox-payload-read.runtime.ts";
import { listStoredChatOutboxes as listOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { outboxStorageScope } from "../../lib/chat/outbox-store-scope.ts";
import {
  captureChatOutboxAdmission as captureAdmission,
  storageTargetForComposer,
  storedChatOutboxScopeKey,
  writeStoredOutboxStore,
} from "../../lib/chat/outbox-store.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import {
  getChatAttachmentDataUrl as attachmentDataUrl,
  registerChatAttachmentPayload,
  releaseChatAttachmentPayloads,
} from "./attachment-payload-store.ts";
import {
  createComposerContainer,
  createComposerProps,
  renderComposerInto,
  resetComposerFixture,
} from "./chat-composer.test-support.ts";
import {
  createStagedAttachment,
  reloadChatDocumentStorage,
} from "./chat-delivery-attachments.test-support.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { applyChatAgentsList, loadChatHistory } from "./chat-history.ts";
import {
  createBrowserAnnotationAttachment,
  findChatSendPayload,
  makeChatHost,
  requestCalls,
} from "./chat-host.test-support.ts";
import { admitQueuedMessageForSession as admitForSession } from "./chat-outbox-admission.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { holdProviderReviewQueuedInputs } from "./chat-provider-review.ts";
import { parkedChatQueueRows, setChatQueuePaused } from "./chat-queue-pause.ts";
import { markQueuedChatSendsWaitingForReconnect } from "./chat-queue-reconnect.ts";
import {
  removeDeliveredQueuedChatSendForRun,
  removeQueuedMessage,
  updateQueuedMessage,
} from "./chat-queue.ts";
import {
  moveQueuedChatMessage as moveQueued,
  resumeStoredChatOutboxes,
  retryQueuedChatMessage as retryQueued,
  steerQueuedChatMessage as steerQueued,
} from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { chatOfflineQueueStorageError } from "./chat-send-support.ts";
import { installOutboxBrowserStorage } from "./outbox-browser.test-support.ts";
import { prepareOutboxPayload } from "./outbox-payloads.ts";
import {
  activeQueuedMessageEdit as activeEdit,
  beginQueuedMessageEdit as beginEdit,
  cancelQueuedMessageEdit as cancelEdit,
  isQueuedMessageBeingEdited as isEditing,
  QUEUED_MESSAGE_REORDER_CONFLICT_ERROR,
  updateQueuedMessageEdit as updateEdit,
} from "./queued-message-edit.ts";

const SESSION_KEY = "agent:main:main";
const offline = { sessionKey: SESSION_KEY, connected: false, requestHandlers: {} };
type Host = ReturnType<typeof makeChatHost>;
type HostOptions = Parameters<typeof makeChatHost>[0];
type ProjectionHost = Parameters<ReturnType<typeof chatOutboxOwner>["subscribe"]>[0];
const outboxSubscriptions: Array<() => void> = [];
const stagedAttachments: ChatAttachment[] = [];

beforeEach(() => {
  installOutboxBrowserStorage();
  vi.stubGlobal("sessionStorage", createStorageMock());
});

afterEach(() => {
  for (const unsubscribe of outboxSubscriptions.splice(0)) {
    unsubscribe();
  }
  releaseChatAttachmentPayloads(stagedAttachments.splice(0));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function trackOutboxProjection(host: ProjectionHost) {
  outboxSubscriptions.push(chatOutboxOwner(host).subscribe(host));
}

function queueHost(items: readonly Partial<ChatQueueItem>[], overrides: HostOptions = {}) {
  const host = makeChatHost({ ...offline, ...overrides });
  trackOutboxProjection(host as never);
  items.forEach((item, index) => {
    expect(
      admitForSession(host as never, captureAdmission(host, host.sessionKey, item.agentId), {
        id: `queued-${index + 1}`,
        text: `message ${index + 1}`,
        createdAt: 1_000 + index,
        sendState: "waiting-reconnect",
        sessionKey: host.sessionKey,
        ...item,
      }),
    ).toBe(true);
  });
  return { host };
}

function sendFixture(items: readonly Partial<ChatQueueItem>[], overrides: HostOptions = {}) {
  const sendRequest = vi.fn(() => ({ status: "started" as const }));
  const { host } = queueHost(items, {
    connected: true,
    ...overrides,
    requestHandlers: { "chat.send": sendRequest, ...overrides.requestHandlers },
  });
  return { host, sendRequest };
}
function peerFor(host: Host) {
  const peer = makeChatHost({ ...offline, client: host.client });
  trackOutboxProjection(peer as never);
  return peer;
}
function storedOrder(host: unknown): string[] {
  return listOutboxes(host as never).flatMap(({ queue }) => queue.map((item) => item.text));
}

function startEdit(host: Host, id: string, text: string) {
  beginEdit(host, id);
  updateEdit(host, text);
}
function historyRefreshFixture() {
  const history = createDeferred<{ messages: unknown[] }>();
  const historyRequest = vi.fn(() => history.promise);
  const { host, sendRequest } = sendFixture([{}], {
    chatLoading: true,
    currentSessionId: "queued-edit-session",
    requestHandlers: { "chat.history": historyRequest },
  });
  startEdit(host, "queued-1", "message 1, corrected");
  return { history, historyRequest, sendRequest, host };
}
async function submitQueuedEdit(host: Host): Promise<void> {
  const edit = host.chatQueuedEdit!;
  await handleSendChat(host as never, edit.draftText, {
    attachmentsOverride: [...edit.attachments],
    resumeQueuedMessageEditId: edit.id,
  });
}

it("saves a queued edit during startup and sends the correction once", async () => {
  let pending = true;
  const { host, sendRequest } = sendFixture([{ sendState: "waiting-idle" }], {
    hasPendingInitialTurn: () => pending,
    hasPendingStoredInitialTurn: () => pending,
    requestHandlers: { "chat.history": idleChatHistory(SESSION_KEY) },
  });
  startEdit(host, "queued-1", "corrected follow-up");
  await submitQueuedEdit(host);

  expect(host.chatQueuedEdit).toBeNull();
  expect(storedOrder(host)).toEqual(["corrected follow-up"]);
  expect(sendRequest).not.toHaveBeenCalled();

  pending = false;
  await resumeStoredChatOutboxes(host);
  expect(sendRequest).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ message: "corrected follow-up" }),
  );
});

it("saves an unsent queued edit after the connection drops", async () => {
  const { host } = queueHost([
    { sendState: "waiting-idle", sendRunId: "queued-run", sendAttempts: 0 },
  ]);
  startEdit(host, "queued-1", "corrected while reconnecting");

  markQueuedChatSendsWaitingForReconnect(host);
  await submitQueuedEdit(host);

  expect(storedOrder(host)).toEqual(["corrected while reconnecting"]);
  expect(host).toMatchObject({ chatQueuedEdit: null, chatError: null });
});

it.each(["anchor", null, undefined])(
  "delivers an offline correction once after reload (leaf %s)",
  async (leaf) => {
    const { host } = queueHost([], {
      currentSessionId: "original",
      chatDisplayedLeafEntryId: leaf,
    });
    await handleSendChat(host, "original text");
    startEdit(host, host.chatQueue[0]!.id, "corrected");
    host.chatDisplayedLeafEntryId = "other-branch";
    await submitQueuedEdit(host);

    reloadChatDocumentStorage([]);
    const history = idleChatHistory(SESSION_KEY);
    history.sessionInfo.sessionId = "original";
    const restored = makeChatHost({
      sessionKey: SESSION_KEY,
      currentSessionId: "original",
      chatDisplayedLeafEntryId: leaf,
      requestHandlers: {
        "chat.history": history,
        "chat.send": { status: "started" },
      },
    });
    trackOutboxProjection(restored);
    const correction = restored.chatQueue[0]!;
    expect(storedOrder(restored)).toEqual(["corrected"]);
    await resumeStoredChatOutboxes(restored);
    await resumeStoredChatOutboxes(restored);
    expect(requestCalls(restored.request, "chat.send")).toHaveLength(1);
    const sent = findChatSendPayload(restored);
    expect(sent).toMatchObject({
      message: "corrected",
      idempotencyKey: correction.sendRunId,
      sessionId: "original",
      expectedSessionId: "original",
    });
    expect(sent.expectedLeafEntryId).toBe(leaf);
    expect(sent.queueMode).toBe("followup");
    expect(storedOrder(restored)).toEqual([]);
  },
);

it("keeps an online correction on its offline target until reviewed", async () => {
  const history = idleChatHistory(SESSION_KEY);
  history.sessionInfo.sessionId = "replacement";
  const { host, sendRequest } = sendFixture([], {
    connected: false,
    currentSessionId: "original",
    chatDisplayedLeafEntryId: "anchor",
    requestHandlers: {
      "chat.history": history,
    },
  });
  await handleSendChat(host, "original text");
  await handleSendChat(host, "later");
  startEdit(host, host.chatQueue[0]!.id, "corrected");
  host.currentSessionId = "replacement";
  host.chatDisplayedLeafEntryId = "other-branch";
  host.connected = true;
  sendRequest.mockRejectedValueOnce(
    new GatewayRequestError({ code: "INVALID_REQUEST", message: "Review the target" }),
  );
  await submitQueuedEdit(host);
  await resumeStoredChatOutboxes(host);
  expect(sendRequest).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      message: "corrected",
      sessionId: "original",
      expectedSessionId: "original",
      expectedLeafEntryId: "anchor",
      queueMode: "followup",
    }),
  );
  expect(storedOrder(host)).toEqual(["corrected", "later"]);
  const rejected = host.chatQueue[0]!;
  expect(rejected).toMatchObject({
    sendState: "failed",
    sessionId: "original",
    expectedLeafEntryId: "anchor",
  });
  await retryQueued(host, rejected.id, { source: "user" });
  expect(sendRequest).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({
      message: "corrected",
      expectedSessionId: "replacement",
      expectedLeafEntryId: "other-branch",
      idempotencyKey: expect.not.stringMatching(rejected.sendRunId!),
    }),
  );
});

it("does not bind an unbound queue row to the conversation displayed during Edit", async () => {
  const { host } = queueHost([], { currentSessionId: null });
  await handleSendChat(host, "original text");
  startEdit(host, host.chatQueue[0]!.id, "corrected");
  host.currentSessionId = "replacement";
  host.chatDisplayedLeafEntryId = "other-branch";
  await submitQueuedEdit(host);
  const [correction] = listOutboxes(host)[0]!.queue;
  expect(correction?.text).toBe("corrected");
  expect(correction).not.toHaveProperty("offlineTarget");
  expect(correction).not.toHaveProperty("sessionId");
  expect(correction).not.toHaveProperty("expectedLeafEntryId");
});

it.each(["corrected prompt", "/review-this"])("keeps order and context: %s", async (draft) => {
  const workContext = { page: "chat", title: "Original work" };
  const { host } = queueHost([{}, { workContext }, {}], {
    getWorkContext: () => ({ page: "chat", title: "Later work" }),
  });
  startEdit(host, "queued-2", draft);
  await submitQueuedEdit(host);
  expect(storedOrder(host)).toEqual(["message 1", draft, "message 3"]);
  expect(host.chatQueue[1]?.workContext).toEqual(
    draft === "corrected prompt" ? workContext : undefined,
  );
  expect(isEditing(host, "queued-2")).toBe(false);
});

it("keeps explicit queued edits ordered under interrupt defaults", async () => {
  const { host, sendRequest } = sendFixture(
    Array.from({ length: 3 }, () => ({ sendState: "waiting-idle" as const })),
    {
      chatRunId: "run-active",
      chatFollowUpMode: "interrupt",
      requestHandlers: {
        "chat.history": { messages: [], sessionInfo: { key: SESSION_KEY, hasActiveRun: false } },
      },
    },
  );
  moveQueued(host, "queued-3", "queued-2");
  host.chatMessage = "independent composer draft";
  expect(beginEdit(host, "queued-2")).toBe("started");
  updateEdit(host, "message 2, corrected");

  await submitQueuedEdit(host);

  expect(sendRequest).not.toHaveBeenCalled();
  expect(storedOrder(host)).toEqual(["message 1", "message 3", "message 2, corrected"]);
  expect(host).toMatchObject({ chatQueuedEdit: null, chatMessage: "independent composer draft" });
});

it("rejects inline /compact without losing the source row", async () => {
  const command = "/compact";
  const { host, sendRequest } = sendFixture([{}], { chatRunId: "run-active" });
  startEdit(host, "queued-1", command);

  await submitQueuedEdit(host);

  expect(storedOrder(host)).toEqual(["message 1"]);
  expect(host.chatQueuedEdit?.draftText).toBe(command);
  expect(sendRequest).not.toHaveBeenCalled();
  expect(host.chatError).toContain("Queued-row edits cannot run commands");
});

it.each(["move", "remove"])("retains edits after peer %s and navigation", async (mutation) => {
  const { host } = queueHost([{}, {}]);
  startEdit(host, "queued-1", "message 1, corrected");
  const captured = host.chatQueuedEdit?.source;
  host.sessionKey = "agent:main:elsewhere";
  expect(isEditing(host as never, "queued-1")).toBe(false);
  const peer = makeChatHost({ ...offline, client: host.client });
  if (mutation === "remove") {
    chatOutboxOwner(peer).remove(peer as never, "queued-1");
  } else {
    expect(
      updateQueuedMessage(peer as never, "queued-1", (item) => ({
        ...item,
        orderKey: (item.orderKey ?? item.createdAt) + 10,
      })),
    ).not.toBeNull();
  }
  const expectedOrder = mutation === "remove" ? ["message 2"] : ["message 2", "message 1"];

  host.sessionKey = SESSION_KEY;
  await submitQueuedEdit(host);

  expect(host.chatQueuedEdit?.source).toBe(captured);
  expect(storedOrder(host)).toEqual(expectedOrder);
  expect(host.chatQueuedEdit?.draftText).toBe("message 1, corrected");
  expect(host.chatError).toContain("The queued message changed.");
  expect(cancelEdit(host as never)).toBe(true);
  expect(storedOrder(host)).toEqual(expectedOrder);
});

it.each(["message 1, corrected", "/review-this queued correction"])(
  "sends a queued edit once after reconnect history settles without another submit: %s",
  async (draft) => {
    const history = createDeferred<ChatHistoryResult>();
    const result: ChatHistoryResult = {
      messages: [],
      sessionInfo: {
        key: SESSION_KEY,
        sessionId: "queued-edit-session",
        kind: "direct",
        hasActiveRun: false,
      },
    };
    const historyRequest = vi.fn(() => history.promise);
    const { host, sendRequest } = sendFixture([{}], {
      currentSessionId: "queued-edit-session",
      requestHandlers: { "chat.startup": historyRequest },
    });
    startEdit(host, "queued-1", draft);
    const loading = loadChatHistory(host, { startup: true, deferBranches: true });
    const sending = submitQueuedEdit(host);
    try {
      await vi.waitFor(() => expect(historyRequest).toHaveBeenCalledOnce());
      expect(sendRequest).not.toHaveBeenCalled();
      expect(storedOrder(host)).toEqual(["message 1"]);
      expect(host.chatQueuedEdit?.draftText).toBe(draft);
      history.resolve(result);
      await Promise.all([loading, sending]);
      expect(sendRequest).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sessionKey: SESSION_KEY, message: draft }),
      );
      expect(host.chatQueuedEdit).toBeNull();
      expect(historyRequest).toHaveBeenCalledOnce();
    } finally {
      history.resolve(result);
      await Promise.all([loading, sending]);
    }
  },
);

it.each(["cancelled", "changed"])("aborts edits %s during refresh", async (change) => {
  const { history, historyRequest, sendRequest, host } = historyRefreshFixture();
  const send = submitQueuedEdit(host);
  await vi.waitFor(() => expect(historyRequest).toHaveBeenCalledOnce());
  if (change === "cancelled") {
    expect(cancelEdit(host as never)).toBe(true);
  } else {
    updateEdit(host as never, "message 1, changed while loading");
  }
  history.resolve({ messages: [] });
  await send;
  expect(storedOrder(host)).toEqual(["message 1"]);
  if (change === "changed") {
    expect(host.chatQueuedEdit?.draftText).toBe("message 1, changed while loading");
  }
  expect(sendRequest).not.toHaveBeenCalled();
});

it("keeps the screenshot and reply without restoring the deleted page description", async () => {
  const { browserAnnotation } = createBrowserAnnotationAttachment("att-kept", "Page description");
  const kept = registerChatAttachmentPayload({
    attachment: { id: "att-kept", mimeType: "image/png", browserAnnotation },
    dataUrl: "data:image/png;base64,cG5n",
    file: new File(["png"], "att-kept.png", { type: "image/png" }),
  });
  stagedAttachments.push(kept);
  const { host } = queueHost([
    {},
    { text: "Page description\n\nOriginal", attachments: [kept], replyToId: "reply-source" },
    {},
  ]);
  startEdit(host, "queued-2", "message 2, corrected");
  await submitQueuedEdit(host);

  expect(storedOrder(host)).toEqual(["message 1", "message 2, corrected", "message 3"]);
  expect(isEditing(host as never, "queued-2")).toBe(false);
  const replacement = listOutboxes(host as never)[0]?.queue[1];
  expect(replacement?.attachments?.map((attachment) => attachment.id)).toEqual(["att-kept"]);
  expect(replacement?.replyToId).toBe("reply-source");
  expect(attachmentDataUrl(kept)).not.toBeNull();
});

it("preserves a paused Interrupt draft and its attachment after reload without sending", async () => {
  const review = {
    id: "provider-review",
    runId: "active-run",
    canContinue: true,
    explanation: "Review the request.",
  };
  const row = {
    key: SESSION_KEY,
    kind: "direct" as const,
    sessionId: "original-session",
    updatedAt: 1,
    providerReview: review,
  };
  const { host, sendRequest } = sendFixture([{ id: "before", text: "Before", createdAt: 1_000 }], {
    currentSessionId: row.sessionId,
    chatDisplayedLeafEntryId: "original-leaf",
  });
  host.sessionsResult = sessionsResult([row], 1);
  const attachment = createStagedAttachment("saved-attachment");
  const draft: ChatQueueItem = {
    id: "paused-draft",
    text: "Original draft",
    createdAt: 2_000,
    orderKey: 2_000,
    sessionKey: SESSION_KEY,
    routingSessionKey: SESSION_KEY,
    agentId: "main",
    sessionId: row.sessionId,
    expectedLeafEntryId: "original-leaf",
    replyToId: "original-reply",
    sendRunId: "original-delivery",
    sendAttempts: 0,
    sendState: "held",
    queueMode: "interrupt",
    offlineTarget: "captured",
    storageScope: outboxStorageScope(host, true),
    attachments: [attachment],
  };
  const prepared = await prepareOutboxPayload(host, draft);
  if (prepared.status !== "ready" || !prepared.update.attachmentPayload) {
    throw new Error("Expected a durable attachment payload");
  }
  const reference = prepared.update.attachmentPayload;
  expect(
    admitForSession(host, captureAdmission(host, SESSION_KEY, "main"), {
      ...draft,
      ...prepared.update,
    }),
  ).toBe(true);
  expect(
    admitForSession(host, captureAdmission(host, SESSION_KEY, "main"), {
      id: "after",
      text: "After",
      createdAt: 3_000,
      sessionKey: SESSION_KEY,
      sendState: "held",
    }),
  ).toBe(true);

  startEdit(host, draft.id, "Edited during review");
  expect(host.chatQueuedEdit?.id).toBe(draft.id);
  await submitQueuedEdit(host);
  expect(host).toMatchObject({ chatQueuedEdit: null, chatError: null });
  const saved = listOutboxes(host)[0]?.queue;
  expect(saved?.map((item) => item.id)).toEqual(["before", draft.id, "after"]);
  expect(saved?.[1]).toMatchObject({
    ...draft,
    text: "Edited during review",
    attachmentPayload: reference,
    attachments: [{ id: attachment.id, fileName: "brief.pdf", mimeType: "application/pdf" }],
  });
  expect(sendRequest).not.toHaveBeenCalled();
  expect(requestCalls(host.request, "chat.history")).toHaveLength(0);

  reloadChatDocumentStorage([attachment]);
  const { host: restored, sendRequest: restoredSend } = sendFixture([], {
    currentSessionId: row.sessionId,
    chatDisplayedLeafEntryId: "original-leaf",
  });
  restored.sessionsResult = sessionsResult([row], 1);
  expect(listOutboxes(restored)[0]?.queue).toEqual(saved);
  const payload = await payloadRead.readOutboxPayload(
    {
      tabId: reference.tabId,
      gatewayOwner: storageTargetForComposer(restored).gatewayOwner,
      recoveryScope: "test-recovery-scope",
      queueId: draft.id,
    },
    reference,
  );
  if (payload.status !== "ready") {
    throw new Error("Expected the saved attachment after reload");
  }
  expect(await payload.value[0]!.blob.text()).toBe("%PDF-1.4\n");
  await resumeStoredChatOutboxes(restored);
  await vi.waitFor(() => {
    const restoredAttachment = restored.chatQueue.find((item) => item.id === draft.id)
      ?.attachments?.[0];
    expect(restoredAttachment && attachmentDataUrl(restoredAttachment)).toBe(
      "data:application/pdf;base64,JVBERi0xLjQK",
    );
  });
  expect(beginEdit(restored, draft.id)).toBe("started");
  expect(restored.chatQueuedEdit?.draftText).toBe("Edited during review");
  const release = createDeferred();
  const pendingRead = vi
    .spyOn(payloadRead, "readOutboxPayload")
    .mockImplementationOnce(async () => {
      await release.promise;
      return { status: "failed", reason: "missing" };
    });
  try {
    peerFor(restored);
    await vi.waitFor(() => expect(pendingRead).toHaveBeenCalledOnce());
    release.resolve();
    await vi.waitFor(() =>
      expect(listOutboxes(restored)[0]?.queue[1]?.attachmentStorageError).toBe("missing"),
    );
    updateEdit(restored, "A further correction");
    await submitQueuedEdit(restored);
    expect(restored.chatQueuedEdit?.draftText).toBe("A further correction");
    expect(restored.chatError).toContain("The queued message changed.");
    expect(listOutboxes(restored)[0]?.queue[1]).toMatchObject({
      text: "Edited during review",
      attachmentPayload: reference,
      attachmentStorageError: "missing",
    });
    reloadChatDocumentStorage([]);
    expect(listOutboxes(restored)[0]?.queue[1]?.attachmentStorageError).toBe("missing");
  } finally {
    release.resolve();
  }
  expect(restoredSend).not.toHaveBeenCalled();
  expect(requestCalls(restored.request, "chat.history")).toHaveLength(0);
});

it.each(["attempt", "destination", "text"] as const)(
  "keeps a paused Interrupt edit when a concurrent %s changes its source",
  async (changed) => {
    const { host, sendRequest } = sendFixture([
      {
        id: "captured",
        text: "Original draft",
        sessionKey: SESSION_KEY,
        routingSessionKey: SESSION_KEY,
        agentId: "main",
        sessionId: "original-session",
        expectedLeafEntryId: "original-leaf",
        sendRunId: "original-delivery",
        sendAttempts: 0,
        sendState: "held",
        queueMode: "interrupt",
        offlineTarget: "captured",
      },
    ]);
    host.sessionsResult = sessionsResult(
      [
        {
          key: SESSION_KEY,
          kind: "direct",
          sessionId: "original-session",
          updatedAt: 1,
          providerReview: { id: "review", runId: "run", canContinue: true, explanation: "Paused" },
        },
      ],
      1,
    );
    startEdit(host, "captured", "My unsaved correction");
    const peer = peerFor(host);
    const update =
      changed === "attempt"
        ? { sendAttempts: 1, sendRequestStartedAtMs: 42, sendState: "sending" as const }
        : changed === "destination"
          ? { expectedLeafEntryId: "other-leaf" }
          : { text: "Newer saved text" };
    expect(
      updateQueuedMessage(peer, "captured", (item) => ({ ...item, ...update })),
    ).not.toBeNull();
    await submitQueuedEdit(host);
    expect(host.chatQueuedEdit?.draftText).toBe("My unsaved correction");
    expect(host.chatError).toContain("The queued message changed. Your edit is still here.");
    const saved = listOutboxes(host)[0]?.queue[0];
    expect(saved).toMatchObject({
      id: "captured",
      text: changed === "text" ? "Newer saved text" : "Original draft",
      sendAttempts: changed === "attempt" ? 1 : 0,
      expectedLeafEntryId: changed === "destination" ? "other-leaf" : "original-leaf",
    });
    expect(sendRequest).not.toHaveBeenCalled();
    expect(requestCalls(host.request, "chat.history")).toHaveLength(0);
  },
);

function refuseStorageGrowth() {
  const storage = globalThis.sessionStorage;
  const write = storage.setItem.bind(storage);
  return vi.spyOn(storage, "setItem").mockImplementation((key: string, value: string) => {
    if (value.length > (storage.getItem(key)?.length ?? 0)) {
      throw new DOMException("exceeded the quota", "QuotaExceededError");
    }
    write(key, value);
  });
}

const v4Interrupt = {
  id: "saved-interrupt",
  text: "Check the final figures and send the approved report to the project group before the deadline.",
  createdAt: 1,
  sessionKey: SESSION_KEY,
  routingSessionKey: SESSION_KEY,
  agentId: "main",
  sessionId: "original-session",
  expectedLeafEntryId: "original-leaf",
  sendRunId: "saved-delivery",
  queueMode: "interrupt",
  offlineTarget: "captured",
  sendAttempts: 0,
  sendState: "held",
} as const;

it.each([false, true])(
  "checks blank Interrupt edits before saving (attachment: %s)",
  async (attached) => {
    const attachment = {
      id: "note",
      mimeType: "text/plain",
      dataUrl: "data:text/plain;base64,SGk=",
    };
    const input = { ...v4Interrupt, attachments: attached ? [attachment] : undefined };
    const { host, sendRequest } = sendFixture([input], { currentSessionId: input.sessionId });
    startEdit(host, input.id, "   ");
    expect(activeEdit(host)?.draftText).toBe("   ");
    const write = vi.spyOn(sessionStorage, "setItem");
    await submitQueuedEdit(host);
    expect(host.chatError).toBeFalsy();
    expect(sendRequest).not.toHaveBeenCalled();
    if (attached) {
      expect(activeEdit(host)).toBeNull();
      expect(listOutboxes(host)[0]?.queue).toMatchObject([
        { id: input.id, text: "   ", attachments: [attachment], sendState: "held" },
      ]);
    } else {
      expect(write).not.toHaveBeenCalled();
      expect(activeEdit(host)?.draftText).toBe("   ");
      expect(storedOrder(host)).toEqual([input.text]);
    }
  },
);

it.each(["save", "quota cleared", "discard", "receipt", "changed state"] as const)(
  "compares the saved Interrupt version under quota: %s",
  async (action) => {
    const { host, sendRequest } = sendFixture([], { currentSessionId: v4Interrupt.sessionId });
    const target = storageTargetForComposer(host);
    const { id, sessionKey, sendRunId } = v4Interrupt;
    const sendAttempts = Number(action === "receipt");
    const store = (sendState: ChatQueueItem["sendState"]) => {
      const item = {
        ...v4Interrupt,
        sendState,
        sendAttempts,
        storageScope: outboxStorageScope(host),
      };
      writeStoredOutboxStore(sessionStorage, target, {
        version: 4,
        gatewayOwner: target.gatewayOwner,
        recovery: {},
        sessions: { [storedChatOutboxScopeKey(item)]: { updatedAt: 1, queue: [item] } },
      });
    };
    store(sendAttempts ? "waiting-reconnect" : "waiting-idle");
    const original = sessionStorage.getItem(target.key);
    const quota = refuseStorageGrowth();
    expect(listOutboxes(host)[0]?.queue).toMatchObject([{ id, sendState: "held", sendAttempts }]);
    expect(quota).toHaveBeenCalled();
    expect(sessionStorage.getItem(target.key)).toBe(original);
    if (action === "receipt") {
      expect(removeDeliveredQueuedChatSendForRun(host, sendRunId, v4Interrupt)).toBe("retired");
    } else if (action === "discard") {
      expect(removeQueuedMessage(host, id, { discard: true })).toBe("removed");
    } else {
      startEdit(host, id, "Short edit");
      if (action === "changed state") {
        store("held");
      } else if (action === "quota cleared") {
        quota.mockRestore();
      }
      await submitQueuedEdit(host);
    }
    if (action === "changed state") {
      expect(activeEdit(host)?.draftText).toBe("Short edit");
      expect(host.chatError).toContain("The queued message changed.");
      expect(storedOrder(host)).toEqual([v4Interrupt.text]);
    } else if (action === "save" || action === "quota cleared") {
      expect(activeEdit(host)).toBeNull();
      expect(host.chatError).toBeFalsy();
      if (action === "quota cleared") {
        expect(listOutboxes(host)[0]?.queue[0]?.storageScope).toBe(outboxStorageScope(host, true));
      }
      expect(listOutboxes(host)[0]?.queue).toMatchObject([
        { id, sessionKey, sendRunId, text: "Short edit", sendState: "held", sendAttempts },
      ]);
    } else {
      expect(listOutboxes(host)).toEqual([]);
    }
    expect(sendRequest).not.toHaveBeenCalled();
  },
);

it.each(["compose scope", "participation"])(
  "preserves an open Interrupt edit after losing %s",
  async (loss) => {
    const { host, sendRequest } = sendFixture([v4Interrupt], {
      currentSessionId: v4Interrupt.sessionId,
    });
    startEdit(host, v4Interrupt.id, "Unsaved correction");
    expect(activeEdit(host)?.draftText).toBe("Unsaved correction");
    if (loss === "compose scope") {
      host.hello = sessionMutationGatewayHello(["operator.read"]);
    } else {
      host.sessionsResult = sessionsResult(
        [
          {
            key: SESSION_KEY,
            kind: "direct",
            updatedAt: 2,
            sessionId: v4Interrupt.sessionId,
            sharingRole: "viewer",
            visibility: "suggest",
          },
        ],
        2,
      );
    }
    await submitQueuedEdit(host);
    expect(activeEdit(host)?.draftText).toBe("Unsaved correction");
    expect(storedOrder(host)).toEqual([v4Interrupt.text]);
    expect(sendRequest).not.toHaveBeenCalled();
  },
);

it("retains the source after a failed replacement write", async () => {
  const { host } = queueHost([{}, {}, {}]);
  startEdit(host, "queued-2", "message 2, corrected");
  refuseStorageGrowth();

  await submitQueuedEdit(host);

  expect(storedOrder(host)).toEqual(["message 1", "message 2", "message 3"]);
  expect(isEditing(host as never, "queued-2")).toBe(true);
  expect(host.chatQueuedEdit?.draftText).toBe("message 2, corrected");
  expect(host.chatError).toContain("Couldn’t save your edit.");
  vi.restoreAllMocks();
  await submitQueuedEdit(host);
  expect(storedOrder(host)).toEqual(["message 1", "message 2, corrected", "message 3"]);
  expect(host).toMatchObject({ chatQueuedEdit: null, chatError: null });
});

it("fences peer actions while editing", async () => {
  const original = { id: "queued-1", text: "message 1", createdAt: 1_000 };
  const { host } = queueHost([original]);
  const sendRequest = vi.fn(() => ({ status: "started" as const }));
  const peer = makeChatHost({
    chatQueue: [original],
    chatRunId: "run-active",
    connected: true,
    requestHandlers: { "chat.send": sendRequest },
    sessionKey: SESSION_KEY,
  });
  trackOutboxProjection(peer as never);

  beginEdit(host as never, original.id);

  expect(isEditing(peer as never, original.id)).toBe(true);
  expect(beginEdit(peer, original.id)).toBe("conflict");
  expect(moveQueued(peer as never, original.id, original.id)).toBe("rejected");
  await retryQueued(peer as never, original.id, { source: "user" });
  await steerQueued(peer as never, original.id);
  expect(sendRequest).not.toHaveBeenCalled();
  expect(storedOrder(peer)).toEqual(["message 1"]);
});

it("clears reorder conflicts after editing ends", () => {
  const { host } = queueHost([{}, {}, {}]);
  const peer = peerFor(host);

  beginEdit(host as never, "queued-2");

  expect(moveQueued(peer as never, "queued-3", "queued-1")).toBe("rejected");
  expect(peer.chatError).toBe(QUEUED_MESSAGE_REORDER_CONFLICT_ERROR);
  expect(storedOrder(peer)).toEqual(["message 1", "message 2", "message 3"]);
  expect(cancelEdit(host as never)).toBe(true);
  expect(moveQueued(peer as never, "queued-3", "queued-1")).toBe("moved");
  expect(storedOrder(peer)).toEqual(["message 3", "message 1", "message 2"]);
  expect(peer).toMatchObject({ chatError: null, lastError: null });
});

it("preserves unrelated errors after a queue move", () => {
  const { host } = queueHost([{}, {}]);
  host.lastError = "History could not be refreshed";
  host.chatError = chatOfflineQueueStorageError();

  expect(moveQueued(host as never, "queued-2", "queued-1")).toBe("moved");

  expect(storedOrder(host)).toEqual(["message 2", "message 1"]);
  expect(host).toMatchObject({
    lastError: "History could not be refreshed",
    chatError: chatOfflineQueueStorageError(),
  });
});

it("allows reordering on one side of an edit barrier", () => {
  const { host } = queueHost([{}, {}, {}, {}]);
  const peer = peerFor(host);

  beginEdit(host as never, "queued-2");

  expect(moveQueued(peer as never, "queued-4", "queued-3")).toBe("moved");
  expect(storedOrder(peer)).toEqual(["message 1", "message 2", "message 4", "message 3"]);
});

it("does not collapse same-payload row and composer sends", async () => {
  const ack = createDeferred<{ status: "started" }>();
  const sendRequest = vi.fn(() => ack.promise);
  const requestHandlers = { "chat.send": sendRequest };
  const { host } = queueHost([{}], { connected: true, requestHandlers });
  startEdit(host, "queued-1", "same payload");

  const rowSend = submitQueuedEdit(host);
  await vi.waitFor(() => expect(sendRequest).toHaveBeenCalledOnce());
  host.chatMessage = "same payload";
  const composerSend = handleSendChat(host as never);
  await vi.waitFor(() => expect(host.chatMessage).toBe(""));
  expect(host.chatQueue.map((item) => item.text)).toContain("same payload");

  ack.resolve({ status: "started" });
  await Promise.all([rowSend, composerSend]);
});

it("preserves the prior global agent's queued row", async () => {
  const selected = { assistantAgentId: "lily", sessionKey: "global" };
  const { host } = queueHost([{ agentId: "lily" }], selected);
  expect(beginEdit(host as never, "queued-1")).toBe("started");

  host.assistantAgentId = "nova";
  expect(isEditing(host as never, "queued-1")).toBe(false);

  host.chatMessage = "message 1, corrected";
  await handleSendChat(host as never);

  const byAgent = Object.fromEntries(
    listOutboxes(host).map(({ agentId, sessionKey, queue }) => [
      agentId ?? sessionKey,
      queue.map((item) => item.text),
    ]),
  );
  expect(byAgent).toEqual({ lily: ["message 1"], nova: ["message 1, corrected"] });
});

it("refuses to edit an attempted pending row", () => {
  const { host } = queueHost([{ sendState: "waiting-reconnect", sendAttempts: 1 }]);
  expect(beginEdit(host as never, "queued-1")).toBe("unavailable");
});

it("rejects a stale transcript Edit after Retry returns the message to the queue", () => {
  const { host } = queueHost([{ sendState: "failed", sendAttempts: 0, sendSubmittedAtMs: 1 }]);
  expect(
    updateQueuedMessage(host, "queued-1", (item) => ({ ...item, sendState: "waiting-idle" })),
  ).not.toBeNull();
  expect(beginEdit(host, "queued-1", "transcript")).toBe("unavailable");
  expect(beginEdit(host, "queued-1")).toBe("started");
});

it("preserves both drafts when a queued edit loses write access during history refresh", async () => {
  const { host, history, historyRequest, sendRequest } = historyRefreshFixture();
  host.chatMessage = "Newer draft";
  const sending = submitQueuedEdit(host);
  try {
    await vi.waitFor(() => expect(historyRequest).toHaveBeenCalledOnce());
    host.hello = sessionMutationGatewayHello(["operator.read"]);
  } finally {
    history.resolve({ messages: [] });
    await sending;
  }
  expect(sendRequest).not.toHaveBeenCalled();
  expect(storedOrder(host)).toEqual(["message 1"]);
  expect(activeEdit(host)?.draftText).toBe("message 1, corrected");
  expect(host.chatMessage).toBe("Newer draft");
  host.hello = sessionMutationGatewayHello(["operator.write"]);
  await resumeStoredChatOutboxes(host);
  expect(sendRequest).not.toHaveBeenCalled();
  await submitQueuedEdit(host);
  expect(sendRequest).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ message: "message 1, corrected" }),
  );
  expect(storedOrder(host)).toEqual([]);
  expect(activeEdit(host)).toBeNull();
  expect(host.chatMessage).toBe("Newer draft");
});

it("requires a new Send after provider review interrupts a queued edit submission", async () => {
  const { host, history, historyRequest, sendRequest } = historyRefreshFixture();
  const sending = submitQueuedEdit(host);
  try {
    await vi.waitFor(() => expect(historyRequest).toHaveBeenCalledOnce());
    expect(holdProviderReviewQueuedInputs(host)).toBe(true);
  } finally {
    history.resolve({ messages: [] });
    await sending;
  }
  expect(sendRequest).not.toHaveBeenCalled();
  expect(activeEdit(host)?.draftText).toBe("message 1, corrected");
  expect(host.chatQueue).toMatchObject([{ text: "message 1", sendState: "held" }]);
});

it.each(["send", "cancel", "peer change"] as const)(
  "keeps an ordinary queued edit through a provider hold: %s",
  async (action) => {
    const { host, sendRequest } = sendFixture(
      [
        { sendState: "waiting-idle", sendAttempts: 0, sendRunId: "original" },
        { sendState: "waiting-idle", sendAttempts: 0, sendRunId: "sibling" },
      ],
      { requestHandlers: { "chat.history": idleChatHistory(SESSION_KEY) } },
    );
    const peer = peerFor(host);
    host.chatMessage = "Newer draft";
    startEdit(host, "queued-1", "Correction");
    if (action === "peer change") {
      expect(
        updateQueuedMessage(peer, "queued-1", (item) => ({ ...item, text: "Peer version" })),
      ).not.toBeNull();
    }
    expect(holdProviderReviewQueuedInputs(peer)).toBe(true);
    const held = [
      {
        text: action === "peer change" ? "Peer version" : "message 1",
        sendState: "held",
        sendRunId: "original",
      },
      { text: "message 2", sendState: "held", sendRunId: "sibling" },
    ];
    expect(listOutboxes(host)[0]?.queue).toMatchObject(held);
    await resumeStoredChatOutboxes(host);
    expect(sendRequest).not.toHaveBeenCalled();
    expect(activeEdit(host)?.draftText).toBe("Correction");

    if (action === "cancel") {
      expect(cancelEdit(host)).toBe(true);
    } else {
      await submitQueuedEdit(host);
    }
    await resumeStoredChatOutboxes(host);
    expect(host.chatMessage).toBe("Newer draft");
    if (action === "send") {
      expect(sendRequest).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "Correction" }),
      );
      expect(listOutboxes(host)[0]?.queue).toMatchObject([held[1]]);
    } else {
      expect(sendRequest).not.toHaveBeenCalled();
      expect(listOutboxes(host)[0]?.queue).toMatchObject(held);
    }
    if (action === "peer change") {
      expect(host.chatError).toContain("The queued message changed.");
      expect(activeEdit(host)?.draftText).toBe("Correction");
    } else {
      expect(activeEdit(host)).toBeNull();
    }
  },
);

it("sends only the explicit correction after provider review", async () => {
  const { host, sendRequest } = sendFixture([
    { sendState: "failed", sendAttempts: 0, sendSubmittedAtMs: 1 },
    { sendState: "waiting-idle", sendAttempts: 0 },
  ]);
  expect(beginEdit(host, "queued-1", "transcript")).toBe("started");
  updateEdit(host, "Corrected message");
  expect(holdProviderReviewQueuedInputs(host)).toBe(true);
  await resumeStoredChatOutboxes(host);
  expect(sendRequest).not.toHaveBeenCalled();
  expect(activeEdit(host)?.draftText).toBe("Corrected message");
  await submitQueuedEdit(host);
  expect(sendRequest).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ message: "Corrected message" }),
  );
  expect(host.chatQueue).toMatchObject([{ id: "queued-2", sendState: "held" }]);
});

it("keeps captured edit custody when main defaults change", async () => {
  const agentsList = makeBootRoster() satisfies AgentsListResult;
  const { host, sendRequest } = sendFixture([{}], { agentsList });
  expect(beginEdit(host, "queued-1")).toBe("started");
  expect(updateEdit(host, "Unsaved original correction")).toBe(true);
  const captured = host.chatQueuedEdit!;
  const originalOutboxes = listOutboxes(host);
  applyChatAgentsList(host, { ...agentsList, mainKey: "current" }, host.client!);
  host.sessionKey = "agent:main:current";
  chatOutboxOwner(host).syncHost(host);
  expect(host.chatQueue).toEqual([]);
  const active = activeEdit(host);
  expect(active).toBeNull();
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  const container = createComposerContainer();
  try {
    renderComposerInto(
      container,
      createComposerProps({
        queue: host.chatQueue,
        sessionKey: host.sessionKey,
        queuedEdit: {
          editingId: active?.id ?? null,
          editingText: active?.draftText,
          source: active?.source,
          onCancel: () => cancelEdit(host),
        },
      }),
    );
    await submitQueuedEdit(host);
    expect(container.querySelector(".chat-queue__edit-input")).toBeNull();
    expect(sendRequest).not.toHaveBeenCalled();
    expect(listOutboxes(host)).toEqual(originalOutboxes);
    expect(host.chatQueuedEdit).toBe(captured);
    expect.soft(cancelEdit(host)).toBe(false);
    expect.soft(host.chatQueuedEdit).toBe(captured);
    applyChatAgentsList(host, agentsList, host.client!);
    host.sessionKey = SESSION_KEY;
    chatOutboxOwner(host).syncHost(host);
    expect(activeEdit(host)?.draftText).toBe("Unsaved original correction");
    expect(cancelEdit(host)).toBe(true);
    expect(listOutboxes(host)).toEqual(originalOutboxes);
  } finally {
    await resetComposerFixture();
  }
});

describe("opaque queued action ownership", () => {
  const firstOpaqueThread = "agent:main:main:thread:$Ab";
  const secondOpaqueThread = "agent:main:main:thread:$ab";

  async function pressEmptyComposerEnter(host: Host): Promise<void> {
    chatOutboxOwner(host).syncHost(host);
    const container = createComposerContainer();
    const pending: Promise<void>[] = [];
    try {
      renderComposerInto(
        container,
        createComposerProps({
          sessionKey: host.sessionKey,
          connected: host.connected,
          queue: host.chatQueue,
          draft: "",
          canAbort: true,
          onAbort: vi.fn(),
          sendShortcut: "enter",
          onQueueSteer: (id) => {
            pending.push(steerQueued(host, id));
          },
        }),
      );
      await vi.dynamicImportSettled();
      const input = container.querySelector<HTMLTextAreaElement>("textarea");
      expect(input).not.toBeNull();
      input!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      await Promise.all(pending);
    } finally {
      onTestFinished(() => resetComposerFixture());
    }
  }

  it("hides a known foreign destination without removing its stored queue entry", () => {
    const { host } = queueHost(
      [{ routingSessionKey: firstOpaqueThread, sendState: "waiting-idle" }],
      { sessionKey: firstOpaqueThread },
    );
    const original = structuredClone(listOutboxes(host)[0]!.queue);
    expect(host.chatQueue).toHaveLength(1);
    host.sessionKey = secondOpaqueThread;
    chatOutboxOwner(host).syncHost(host);
    expect(host.chatQueue).toEqual([]);
    expect(listOutboxes(host)[0]!.queue).toEqual(original);
  });

  it("keeps legacy and invalid held entries inspectable in their stored bucket", () => {
    const { host } = queueHost([{ sendState: "waiting-idle" }, { sendState: "waiting-idle" }], {
      sessionKey: firstOpaqueThread,
    });
    const target = storageTargetForComposer(host);
    const raw = JSON.parse(sessionStorage.getItem(target.key)!) as {
      sessions: Record<string, { queue: ChatQueueItem[] }>;
    };
    const stored = raw.sessions[`${firstOpaqueThread.toLowerCase()}\u0000agent:main`]!.queue[1]!;
    stored.routingSessionKey = "agent:other:main:thread:$Ab";
    const restoredStorage = createStorageMock();
    restoredStorage.setItem(target.key, JSON.stringify(raw));
    vi.stubGlobal("sessionStorage", restoredStorage);
    chatOutboxOwner(host).syncHost(host);
    expect(listOutboxes(host)[0]!.queue[1]).toMatchObject({
      sendState: "held",
      sendError: expect.any(String),
    });
    host.sessionKey = secondOpaqueThread;
    chatOutboxOwner(host).syncHost(host);
    expect(host.chatQueue.map((item) => item.id)).toEqual(["queued-1", "queued-2"]);
  });

  it("rejects starting a recorded queue edit from its case-distinct sibling", () => {
    const { host } = queueHost(
      [{ routingSessionKey: firstOpaqueThread, sendState: "waiting-idle" }],
      { sessionKey: firstOpaqueThread },
    );
    const original = structuredClone(listOutboxes(host)[0]!.queue);
    host.sessionKey = secondOpaqueThread;
    expect(beginEdit(host, "queued-1")).toBe("unavailable");
    expect(host.chatQueuedEdit).toBeFalsy();
    expect(listOutboxes(host)[0]!.queue).toEqual(original);
  });

  it("keeps the recorded queue source when navigation retires an active edit", async () => {
    const { host } = queueHost(
      [{ routingSessionKey: firstOpaqueThread, sendState: "waiting-idle" }],
      { sessionKey: firstOpaqueThread },
    );
    expect(beginEdit(host, "queued-1")).toBe("started");
    expect(updateEdit(host, "Edited in the first thread")).toBe(true);
    const original = structuredClone(listOutboxes(host)[0]!.queue);
    host.sessionKey = secondOpaqueThread;
    await submitQueuedEdit(host);
    expect(listOutboxes(host)[0]!.queue).toEqual(original);
    expect(activeEdit(host)).toBeNull();
  });

  it("keeps a recorded queue entry unchanged when its sibling steers it", async () => {
    const { host, sendRequest } = sendFixture(
      [{ routingSessionKey: firstOpaqueThread, sendState: "waiting-idle" }],
      { sessionKey: firstOpaqueThread },
    );
    const original = structuredClone(listOutboxes(host)[0]!.queue);
    host.sessionKey = secondOpaqueThread;
    host.chatRunId = "second-thread-active";
    await steerQueued(host, "queued-1");
    expect(sendRequest).not.toHaveBeenCalled();
    expect(listOutboxes(host)[0]!.queue).toEqual(original);
  });

  it("keeps a foreign recorded queue entry out of the empty-composer steer shortcut", async () => {
    const { host, sendRequest } = sendFixture(
      [{ routingSessionKey: firstOpaqueThread, sendState: "waiting-idle" }],
      { sessionKey: firstOpaqueThread },
    );
    const original = structuredClone(listOutboxes(host)[0]!.queue);
    host.sessionKey = secondOpaqueThread;
    host.chatRunId = "second-thread-active";
    await pressEmptyComposerEnter(host);
    expect(sendRequest).not.toHaveBeenCalled();
    expect(listOutboxes(host)[0]!.queue).toEqual(original);
  });

  it("keeps an own-thread edit bound to its recorded destination", async () => {
    const { host } = queueHost(
      [{ routingSessionKey: firstOpaqueThread, sendState: "waiting-idle" }],
      { sessionKey: firstOpaqueThread },
    );
    startEdit(host, "queued-1", "Own-thread correction");
    await submitQueuedEdit(host);
    expect(listOutboxes(host)[0]!.queue).toEqual([
      expect.objectContaining({
        text: "Own-thread correction",
        routingSessionKey: firstOpaqueThread,
      }),
    ]);
  });

  it.each(["row", "empty composer"])(
    "still steers the recorded destination from its own thread (%s)",
    async (action) => {
      const { host, sendRequest } = sendFixture(
        [{ routingSessionKey: firstOpaqueThread, sendState: "waiting-idle" }],
        {
          sessionKey: firstOpaqueThread,
          chatRunId: "first-thread-active",
          requestHandlers: {
            "chat.history": idleChatHistory(firstOpaqueThread),
            "chat.startup": idleChatHistory(firstOpaqueThread),
          },
        },
      );
      if (action === "row") {
        await steerQueued(host, "queued-1");
      } else {
        await pressEmptyComposerEnter(host);
      }
      expect(sendRequest).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sessionKey: firstOpaqueThread, message: "message 1" }),
      );
    },
  );

  it("preserves absent destination provenance when editing a legacy queue entry", async () => {
    const { host } = queueHost([{ sendState: "waiting-idle" }], { sessionKey: firstOpaqueThread });
    expect(listOutboxes(host)[0]!.queue[0]!.routingSessionKey).toBeUndefined();
    startEdit(host, "queued-1", "Legacy correction");
    await submitQueuedEdit(host);
    expect(listOutboxes(host)[0]!.queue).toEqual([
      expect.objectContaining({ text: "Legacy correction" }),
    ]);
    expect(listOutboxes(host)[0]!.queue[0]!.routingSessionKey).toBeUndefined();
  });

  it("retires a legacy inline edit when the live pane changes to its case-distinct sibling", () => {
    const { host } = queueHost([{ sendState: "waiting-idle" }], { sessionKey: firstOpaqueThread });
    expect(beginEdit(host, "queued-1")).toBe("started");
    expect(activeEdit(host)).not.toBeNull();
    host.sessionKey = secondOpaqueThread;
    expect(activeEdit(host)).toBeNull();
  });

  it("keeps sibling parked rows when another opaque pane pauses and resumes", () => {
    const { host } = queueHost(
      [
        { routingSessionKey: firstOpaqueThread, sendState: "waiting-idle" },
        { routingSessionKey: secondOpaqueThread, sendState: "waiting-idle" },
      ],
      { sessionKey: firstOpaqueThread },
    );
    onTestFinished(() => {
      for (const key of [firstOpaqueThread, secondOpaqueThread]) {
        host.sessionKey = key;
        chatOutboxOwner(host).syncHost(host);
        setChatQueuePaused(host, false);
      }
    });
    setChatQueuePaused(host, true);
    expect(parkedChatQueueRows(host)).toEqual(new Set(["queued-1"]));
    host.sessionKey = secondOpaqueThread;
    chatOutboxOwner(host).syncHost(host);
    setChatQueuePaused(host, true);
    expect(parkedChatQueueRows(host)).toEqual(new Set(["queued-1", "queued-2"]));
    setChatQueuePaused(host, false);
    expect(parkedChatQueueRows(host)).toEqual(new Set(["queued-1"]));
    expect(removeQueuedMessage(host, "queued-1", { discard: true })).toBe("removed");
    setChatQueuePaused(host, true);
    expect(parkedChatQueueRows(host)).toEqual(new Set(["queued-2"]));
    setChatQueuePaused(host, false);
    expect(parkedChatQueueRows(host)).toBeUndefined();
    host.sessionKey = firstOpaqueThread;
    chatOutboxOwner(host).syncHost(host);
    setChatQueuePaused(host, false);
    expect(parkedChatQueueRows(host)).toBeUndefined();
  });

  it("parks an unenrolled pane queue without changing its custody", () => {
    const host = makeChatHost({
      ...offline,
      sessionKey: firstOpaqueThread,
      chatQueue: [
        {
          id: "unenrolled",
          text: "Keep locally",
          createdAt: 1,
          routingSessionKey: firstOpaqueThread,
        },
      ],
    });
    const original = structuredClone(host.chatQueue);
    onTestFinished(() => void setChatQueuePaused(host, false));
    setChatQueuePaused(host, true);
    expect(parkedChatQueueRows(host)).toEqual(new Set(["unenrolled"]));
    expect(host.chatQueue).toEqual(original);
    setChatQueuePaused(host, false);
    expect(parkedChatQueueRows(host)).toBeUndefined();
  });
});
