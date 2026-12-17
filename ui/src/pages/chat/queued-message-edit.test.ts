/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { AgentsListResult } from "../../api/types.ts";
import { makeBootRoster } from "../../app/bootstrap.test-support.ts";
import type { ChatAttachment, ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { listStoredChatOutboxes as listOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { captureChatOutboxAdmission as captureAdmission } from "../../lib/chat/outbox-store.ts";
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
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { applyChatAgentsList, loadChatHistory } from "./chat-history.ts";
import { createBrowserAnnotationAttachment, makeChatHost } from "./chat-host.test-support.ts";
import { admitQueuedMessageForSession as admitForSession } from "./chat-outbox-admission.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { markQueuedChatSendsWaitingForReconnect } from "./chat-queue-reconnect.ts";
import { updateQueuedMessage } from "./chat-queue.ts";
import {
  moveQueuedChatMessage as moveQueued,
  resumeStoredChatOutboxes,
  retryQueuedChatMessage as retryQueued,
  steerQueuedChatMessage as steerQueued,
} from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { chatOfflineQueueStorageError } from "./chat-send-support.ts";
import { installOutboxBrowserStorage } from "./outbox-browser.test-support.ts";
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

it("keeps an edited row ahead of a tied arrival after the main alias merges", async () => {
  const agentsList = makeBootRoster();
  const { host } = queueHost([{}, { createdAt: 1_002 }], { agentsList });
  const hello = host.hello;
  host.agentsList = null;
  host.hello = null;
  expect(
    admitForSession(host as never, captureAdmission(host, "main"), {
      id: "before-defaults",
      text: "alias message",
      createdAt: 1_000,
      sendState: "waiting-reconnect",
    }),
  ).toBe(true);
  host.agentsList = agentsList;
  host.hello = hello;
  expect(storedOrder(host)).toEqual(["message 1", "alias message", "message 2"]);

  startEdit(host, "queued-1", "message 1, corrected");
  await submitQueuedEdit(host);

  expect(storedOrder(host)).toEqual(["message 1, corrected", "alias message", "message 2"]);
  expect(host.chatQueuedEdit).toBeNull();
});

it("keeps an edited tied arrival at its stored position", async () => {
  const agentsList = makeBootRoster();
  const { host } = queueHost([{}], { agentsList });
  const hello = host.hello;
  host.agentsList = null;
  host.hello = null;
  expect(
    admitForSession(host as never, captureAdmission(host, "main"), {
      id: "before-defaults",
      text: "alias message",
      createdAt: 1_000,
      sendState: "waiting-reconnect",
    }),
  ).toBe(true);
  host.agentsList = agentsList;
  host.hello = hello;
  expect(storedOrder(host)).toEqual(["message 1", "alias message"]);

  startEdit(host, "before-defaults", "alias corrected");
  await submitQueuedEdit(host);

  expect(storedOrder(host)).toEqual(["message 1", "alias corrected"]);
  expect(host.chatQueuedEdit).toBeNull();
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

it("retains the source after a failed replacement write", async () => {
  const { host } = queueHost([{}, {}, {}]);
  startEdit(host, "queued-2", "message 2, corrected");
  const storage = globalThis.sessionStorage;
  const write = storage.setItem.bind(storage);
  vi.spyOn(storage, "setItem").mockImplementation((key: string, value: string) => {
    if (value.length > (storage.getItem(key)?.length ?? 0)) {
      throw new DOMException("exceeded the quota", "QuotaExceededError");
    }
    write(key, value);
  });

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
