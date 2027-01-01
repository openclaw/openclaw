/* @vitest-environment jsdom */

import { beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { mountSolid } from "../../test-helpers/solid-render.tsx";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { buildPendingInputQueueItems } from "./chat-pending-input-presentation.ts";
import { makeChatPageHost, sessionId, sessionKey } from "./chat-pending-inputs.test-support.ts";
import { applyChatPendingInputs, getChatPendingInputs } from "./chat-pending-inputs.ts";
import { clearChatQueue, moveQueuedChatMessage } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { renderChatQueueSolid } from "./components/chat-composer-queue.tsx";
import { installOutboxBrowserStorage } from "./outbox-browser.test-support.ts";
import { activeQueuedMessageEdit } from "./queued-message-edit.ts";

beforeEach(() => {
  installOutboxBrowserStorage();
  vi.stubGlobal("sessionStorage", createStorageMock());
});

const waiting = (name: string, order: number, extra: object = {}, meta: object = {}) => ({
  id: name,
  runId: `run-${name}`,
  acceptedAt: order + 1,
  order,
  state: "queued" as const,
  queued: true as const,
  message: { role: "user", content: `Message ${name}`, timestamp: order + 1, ...meta },
  ...extra,
});

function queueHost(
  withdraw: () => unknown,
  page: Partial<Parameters<typeof applyChatPendingInputs>[1]> = {},
  patch: () => unknown = () => ({}),
) {
  const items = ["a", "b", "c"].map((name, index) => waiting(name, index));
  const host = makeChatPageHost({
    sessionKey,
    currentSessionId: sessionId,
    chatRunId: "run-in-progress",
    requestHandlers: {
      "chat.abort": withdraw,
      "chat.send": (params: { idempotencyKey: string }) => ({
        runId: params.idempotencyKey,
        status: "started",
      }),
      "chat.history": { sessionId, messages: [], pendingInputs: { items, total: 3 } },
      "sessions.patch": patch,
    },
  });
  applyChatPendingInputs(host, { items, total: 3, queuedCount: 3, ...page });
  const sent = (method: string) =>
    host.request.mock.calls.filter(([name]) => name === method).map(([, params]) => params);
  const edit = (name: string, text: string) => {
    host.editQueuedChatMessage(`pending-input:${name}`);
    host.updateQueuedChatMessageEdit(text);
    host.submitQueuedChatMessageEdit();
  };
  return { host, sent, edit };
}

it("sends an edit only after the original was withdrawn, and keeps its place", async () => {
  const withdrawn = createDeferred<unknown>();
  const { host, sent, edit } = queueHost(() => withdrawn.promise);
  edit("b", "Message b, edited");
  host.submitQueuedChatMessageEdit();
  expect(sent("chat.abort")).toEqual([
    expect.objectContaining({ runId: "run-b", discardPendingInput: true }),
  ]);
  expect(sent("chat.send")).toEqual([]);
  withdrawn.resolve({ ok: true, aborted: true });
  await vi.waitFor(() => expect(sent("sessions.patch")).toHaveLength(1));
  expect(sent("chat.send")).toEqual([
    expect.objectContaining({ message: "Message b, edited", queueMode: "followup" }),
  ]);
  const [message] = sent("chat.send") as [{ idempotencyKey: string }];
  expect(sent("sessions.patch")).toEqual([
    expect.objectContaining({ queueOrder: ["run-a", message.idempotencyKey, "run-c"] }),
  ]);
  expect(activeQueuedMessageEdit(host)).toBeNull();
  expect(host.chatQueue.filter((item) => item.sendState === "failed")).toEqual([]);
});

const unsent = expect.objectContaining({
  text: "Message b, edited",
  sendState: "failed",
  sendError: expect.stringContaining("wasn’t sent"),
});

it.each([
  ["the original already started", () => ({ ok: true, aborted: false })],
  ["the connection dropped", () => Promise.reject(new Error("connection closed"))],
])("keeps the new text and sends nothing when %s", async (_case, withdraw) => {
  const { host, sent, edit } = queueHost(withdraw);
  edit("b", "Message b, edited");
  expect(host.chatQueue).toEqual([unsent]);
  await vi.waitFor(() => expect(getChatPendingInputs(host)?.cancelling?.size).toBe(0));
  expect(sent("chat.send")).toEqual([]);
  expect(host.chatQueue).toEqual([unsent]);
});

it("keeps the reply target and context of the original, not what is open now", async () => {
  const workContext = { page: "sessions", title: "Original page" };
  const appContext = [{ title: "Original app" }];
  const { host, sent, edit } = queueHost(() => ({ ok: true, aborted: true }), {
    items: [
      waiting(
        "b",
        1,
        {},
        {
          __openclaw: {
            replyToId: "answer-1",
            workContext: { snapshot: workContext, text: "Message b" },
            appContext,
          },
        },
      ),
    ],
    queuedCount: 1,
  });
  host.getWorkContext = () => ({ page: "sessions", title: "Page open now" });
  edit("b", "Message b, edited");
  const original = { replyToId: "answer-1", workContext, appContext };
  expect(host.chatQueue).toEqual([expect.objectContaining(original)]);
  await vi.waitFor(() => expect(sent("chat.send")).toHaveLength(1));
  expect(sent("chat.send")).toEqual([
    expect.objectContaining({ message: "Message b, edited", ...original }),
  ]);
});

it("keeps the editor open while disconnected", () => {
  const { host, edit } = queueHost(() => ({ ok: true, aborted: true }));
  host.connected = false;
  edit("b", "Message b, edited");
  expect(host.chatQueue).toEqual([]);
  expect(activeQueuedMessageEdit(host)?.draftText).toBe("Message b, edited");
});

it("ties a message queued offline to the conversation it was written in", async () => {
  const { host } = queueHost(() => ({}));
  host.connected = false;
  host.chatFollowUpMode = "queue";
  host.chatMessage = "Written offline";
  await handleSendChat(host);
  expect(host.chatQueue).toEqual([
    expect.objectContaining({ text: "Written offline", sessionId, offlineTarget: "captured" }),
  ]);
  expect(host.chatQueue[0]).not.toHaveProperty("queueMode");
});

it.each(["/reset", "/stop"])("refuses an edit to the command %s", (command) => {
  const { host, sent, edit } = queueHost(() => ({ ok: true, aborted: true }));
  edit("b", command);
  expect(host.chatError).toContain("cannot run commands");
  expect(sent("chat.abort")).toEqual([]);
  expect(sent("chat.send")).toEqual([]);
  expect(activeQueuedMessageEdit(host)?.draftText).toBe(command);
});

it("keeps the original when the edit is empty", () => {
  const { host, sent, edit } = queueHost(() => ({ ok: true, aborted: true }));
  edit("b", "  ");
  expect(sent("chat.abort")).toEqual([]);
  expect(activeQueuedMessageEdit(host)).not.toBeNull();
});

it("sends the submitted text and leaves another edit open", async () => {
  const withdrawn = createDeferred<unknown>();
  const { host, sent, edit } = queueHost(() => withdrawn.promise);
  edit("b", "Message b, edited");
  host.updateQueuedChatMessageEdit("Typed after submitting");
  host.editQueuedChatMessage("pending-input:c");
  withdrawn.resolve({ ok: true, aborted: true });
  await vi.waitFor(() => expect(sent("sessions.patch")).toHaveLength(1));
  expect(sent("chat.send")).toEqual([expect.objectContaining({ message: "Message b, edited" })]);
  expect(activeQueuedMessageEdit(host)?.id).toBe("pending-input:c");
});

it("shows a failed move only in the chat it belongs to", async () => {
  const patch = createDeferred<unknown>();
  const { host } = queueHost(
    () => ({}),
    {},
    () => patch.promise,
  );
  moveQueuedChatMessage(host, "pending-input:c", "pending-input:a");
  host.sessionKey = "agent:main:dashboard:another-chat";
  patch.reject(new Error("move refused"));
  await expect(patch.promise).rejects.toThrow("move refused");
  await Promise.resolve();
  expect(host.chatError).toBeNull();
});

it("does not reorder while part of the queue is still loading", () => {
  const { host, sent } = queueHost(() => ({}), { queuedCount: 30, nextBefore: 1 });
  expect(moveQueuedChatMessage(host, "pending-input:c", "pending-input:a")).toBe("noop");
  expect(sent("sessions.patch")).toEqual([]);
});

it("offers no edit for a message that is shortened or has media", () => {
  const editable = (meta: object) =>
    buildPendingInputQueueItems([waiting("long", 0, {}, meta)])[0]?.editable;
  expect(editable({})).toBe(true);
  expect(editable({ __openclaw: { truncated: true, reason: "text" } })).toBe(false);
  expect(editable({ __openclaw: { media: [{ url: "media://inbound/a.png" }] } })).toBe(false);
});

it("offers Resume but not Clear when only a forwarded message is paused", () => {
  const onQueueResume = vi.fn();
  const mounted = mountSolid(
    renderChatQueueSolid,
    {
      queue: [],
      hiddenPausedCount: 1,
      onQueueRemove: vi.fn(),
      onQueueClear: vi.fn(),
      onQueueResume,
    },
    document.body.appendChild(document.createElement("div")),
  );
  const { container } = mounted;
  container.querySelector<HTMLButtonElement>(".chat-queue__resume")!.click();
  expect(onQueueResume).toHaveBeenCalledOnce();
  expect(container.querySelector(".chat-queue__clear")).toBeNull();
});

it("clears only the paused messages a person wrote and isn't editing", () => {
  const { host, sent } = queueHost(() => ({ ok: true, aborted: true }), {
    items: [
      waiting("own", 0, { paused: true }),
      waiting("edited", 2, { paused: true }),
      waiting(
        "forwarded",
        1,
        { paused: true },
        { provenance: { kind: "inter_session", sourceTool: "sessions_send" } },
      ),
    ],
  });
  expect(getChatPendingInputs(host)?.queuedInputs).toHaveLength(3);
  host.editQueuedChatMessage("pending-input:edited");
  clearChatQueue(host);
  expect(sent("chat.abort")).toEqual([expect.objectContaining({ runId: "run-own" })]);
});
