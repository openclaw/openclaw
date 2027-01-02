/* @vitest-environment jsdom */
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { sessionsResult as sessionListFixture } from "../../lib/sessions/session-capability.test-support.ts";
import { createTestGatewayClient as clientWithRequest } from "../../test-helpers/gateway-client.ts";
import {
  getChatAttachmentDataUrl,
  registerChatAttachmentPayload,
} from "./attachment-payload-store.ts";
import {
  createStagedAttachment,
  reloadChatDocumentStorage,
} from "./chat-delivery-attachments.test-support.ts";
import {
  createBrowserAnnotationAttachment,
  findChatSendPayload,
  makeChatHost,
  makeRequestMock,
} from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { idleChatHistory, row } from "./chat-outbox-recovery.test-support.ts";
import { updateQueuedMessage } from "./chat-queue.ts";
import { resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { handleChatAttachmentPaste } from "./components/chat-attachments.ts";
import {
  captureDurableChatAttachments,
  hydrateDurableComposerAttachments,
} from "./durable-composer-persistence.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { beginQueuedMessageEdit, updateQueuedMessageEdit } from "./queued-message-edit.ts";

useChatSendBrowserFixture();

const pasteCard = (text: string): ChatAttachment => ({
  id: "paste-card",
  mimeType: "text/plain",
  fileName: "pasted-text-1.txt",
  origin: "paste",
  dataUrl: `data:text/plain;base64,${Buffer.from(text).toString("base64")}`,
});
const recipient = (profileId: string, start = 0) => ({ profileId, start, end: start + 5 });

it("appends a pasted-text card after the draft without shifting recipients", async () => {
  const pasted = "  indented paste @Other\n".repeat(80);
  const host = makeChatHost({
    chatMessage: "@Alex please review",
    chatMentions: [recipient("profile-alex")],
    chatAttachments: [
      createBrowserAnnotationAttachment("mention", "@Other context"),
      pasteCard(pasted),
      createStagedAttachment("paste-sibling"),
    ],
    requestHandlers: { "chat.send": { status: "started" } },
  });
  await handleSendChat(host);
  const expected = `@Other context\n\n@Alex please review\n\n${pasted.trimEnd()}`;
  const payload = findChatSendPayload(host);
  expect(payload).toMatchObject({
    message: expected,
    mentions: [recipient("profile-alex", expected.indexOf("@Alex"))],
  });
  expect(payload.attachments).toEqual([
    expect.objectContaining({ type: "image" }),
    expect.objectContaining({ fileName: "brief.pdf" }),
  ]);
});

it("edits the entire paste after a settings failure without resending the paste card", async () => {
  const settings = createDeferred<boolean>();
  const send = vi.fn(() => ({ status: "started" }));
  const pasted = "  Original line\n" + "Remove this line\n".repeat(70) + "End of the note";
  const host = makeChatHost({
    requestHandlers: { "chat.send": send },
    pendingSettingsPatches: { "agent:main": settings.promise },
    chatMessage: "@Alex review this",
    chatMentions: [recipient("alex")],
    chatReplyTarget: { messageId: "quote", sourceMessageId: "entry-a", text: "Notes" },
    chatAttachments: [pasteCard(pasted), createStagedAttachment("brief")],
  });
  const submission = handleSendChat(host);
  try {
    await vi.waitFor(() => expect(host.chatQueue[0]?.sendState).toBe("waiting-model"));
    host.chatMessage = "@Jo next draft";
    host.chatMentions = [{ profileId: "jo", start: 0, end: 3 }];
  } finally {
    settings.resolve(false);
    await submission;
  }
  const failed = host.chatQueue[0]!;
  expect(failed).toMatchObject({ sendState: "failed", sendAttempts: 0 });
  expect(send).not.toHaveBeenCalled();
  expect(beginQueuedMessageEdit(host, failed.id, "transcript")).toBe("started");
  const edit = host.chatQueuedEdit!;
  expect(edit.draftText).toBe(`@Alex review this\n\n${pasted}`);
  const message = "@Alex review this\n\n  Revised line";
  updateQueuedMessageEdit(host, message);
  await handleSendChat(host, edit.draftText, {
    attachmentsOverride: edit.attachments,
    mentionsOverride: edit.mentions,
    resumeQueuedMessageEditId: edit.id,
  });
  await resumeStoredChatOutboxes(host);
  expect(send).toHaveBeenCalledOnce();
  expect(findChatSendPayload(host)).toMatchObject({
    message,
    replyToId: "entry-a",
    mentions: [recipient("alex")],
    attachments: [{ fileName: "brief.pdf", mimeType: "application/pdf", content: "JVBERi0xLjQK" }],
  });
  expect(listStoredChatOutboxes(host)).toEqual([]);
  expect(host.chatMessage).toBe("@Jo next draft");
  expect(host.chatMentions).toEqual([{ profileId: "jo", start: 0, end: 3 }]);
});

it("keeps a pasted-text card in /steer arguments instead of uploading it", async () => {
  const pasted = "Revised plan line.\n".repeat(80).trimEnd();
  const request = makeRequestMock({
    "chat.send": { status: "started", runId: "steer-paste", messageSeq: 2 },
  });
  const host = makeChatHost({
    client: clientWithRequest(request),
    chatRunId: "run-1",
    chatMessage: "/steer tighten the plan",
    chatAttachments: [pasteCard(pasted)],
    sessionKey: "agent:main:main",
    sessionsResult: {
      ...sessionListFixture(
        [
          row("agent:main:main", {
            activeRunIds: ["run-1"],
            hasActiveRun: true,
            status: "running",
          }),
        ],
        0,
      ),
      path: "",
    },
  });

  await handleSendChat(host);

  const [, params] = request.mock.calls.find(([method]) => method === "chat.send")!;
  expect(params).toMatchObject({ message: `tighten the plan\n\n${pasted}` });
  expect((params as { attachments?: unknown }).attachments).toBeUndefined();
});

it("sends pasted text inline and the PDF as a separate file with /btw", async () => {
  const pasted = "Background note.\n".repeat(80).trimEnd();
  const file = createStagedAttachment("btw-file");
  const dataUrl = getChatAttachmentDataUrl(file);
  const openSessionCompanion = vi.fn(() => true);
  const host = makeChatHost({
    requestHandlers: {},
    chatMessage: "/btw explain this",
    chatAttachments: [pasteCard(pasted), file],
    openSessionCompanion,
  });

  await handleSendChat(host);

  expect(openSessionCompanion).toHaveBeenCalledWith(`explain this\n\n${pasted}`, [
    expect.objectContaining({ id: file.id, dataUrl }),
  ]);
  expect(host.chatAttachments).toEqual([]);
});

it("forks with the typed title and keeps a pasted-text card staged", async () => {
  const card = pasteCard("Incident log line.\n".repeat(80));
  const file = createStagedAttachment("fork-file");
  const forkChatSession = vi.fn(async () => "completed" as const);
  const host = makeChatHost({
    requestHandlers: {},
    chatMessage: "/fork Release plan",
    chatAttachments: [card, file],
    forkChatSession,
  });

  await handleSendChat(host);

  expect(forkChatSession).toHaveBeenCalledWith("Release plan");
  expect(host.chatAttachments.map((attachment) => attachment.id)).toEqual([card.id, file.id]);
  expect(getChatAttachmentDataUrl(host.chatAttachments[0]!)).toBe(card.dataUrl);
});

const registeredPasteCard = (text: string) =>
  registerChatAttachmentPayload({
    attachment: {
      id: "registered-card",
      mimeType: "text/plain",
      fileName: "pasted-text-2.txt",
      origin: "paste",
    },
    dataUrl: `data:text/plain;base64,${Buffer.from(text).toString("base64")}`,
    file: new File([text], "pasted-text-2.txt", { type: "text/plain" }),
  });

it.each([
  { command: "/clear", pasteOnly: false },
  { command: "/reset", pasteOnly: false },
  { command: "/reset \r:soft Review this", pasteOnly: true },
  { command: "/reset soft\0", pasteOnly: true },
])(
  "keeps a pasted-text card when $command is cancelled (paste-only: $pasteOnly)",
  async ({ command, pasteOnly }) => {
    const notes = `${pasteOnly ? `${command}\n\n` : ""}${"Meeting notes.\n".repeat(80)}`;
    const card = registeredPasteCard(notes);
    const confirmConversationReset = vi.fn(async () => false);
    const host = makeChatHost({
      requestHandlers: {},
      chatMessage: pasteOnly ? "" : command,
      chatAttachments: [card],
      confirmConversationReset,
    });

    await handleSendChat(host);

    await vi.waitFor(() => expect(confirmConversationReset).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(host.chatQueue).toHaveLength(0));
    expect(host.chatAttachments.map((attachment) => attachment.id)).toEqual([card.id]);
    expect(getChatAttachmentDataUrl(host.chatAttachments[0]!)).toBe(
      `data:text/plain;base64,${Buffer.from(notes).toString("base64")}`,
    );
  },
);

it("delivers the reset paste without consuming a newer draft", async () => {
  const text = "/reset \r:soft Review this\n\n" + "Meeting notes.\n".repeat(80);
  const card = registeredPasteCard(text);
  const file = createStagedAttachment("reset-sibling");
  const newerCard = pasteCard("Next note.\n".repeat(80));
  const delivery = createDeferred<{ status: string }>();
  const send = vi.fn(() => delivery.promise);
  const confirmConversationReset = vi.fn(async () => true);
  const host = makeChatHost({
    chatMessage: "",
    chatAttachments: [card, file],
    confirmConversationReset,
    requestHandlers: { "chat.send": send, "chat.history": idleChatHistory() },
  });
  const submission = handleSendChat(host);
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(confirmConversationReset).toHaveBeenCalledOnce();
    expect(findChatSendPayload(host).message).toBe(
      "/reset soft Review this\n\n" + "Meeting notes.\n".repeat(80).trimEnd(),
    );
    expect(host.chatAttachments.map(({ id }) => id)).toEqual([file.id]);
    host.chatMessage = "Next draft";
    host.chatAttachments = [...host.chatAttachments, newerCard];
  } finally {
    delivery.resolve({ status: "started" });
    await submission;
  }
  expect(host.chatMessage).toBe("Next draft");
  expect(host.chatAttachments.map(({ id }) => id)).toEqual([file.id, newerCard.id]);
  expect(getChatAttachmentDataUrl(card)).toBeNull();
  expect(getChatAttachmentDataUrl(file)).not.toBeNull();
  expect(getChatAttachmentDataUrl(newerCard)).toBe(newerCard.dataUrl);
  expect(listStoredChatOutboxes(host)).toEqual([]);
});

it("keeps a pending reset paste out of a later submission", async () => {
  const text = "/reset \r:soft Review this\n\n" + "Keep this with its reset.\n".repeat(60);
  const host = makeChatHost({
    chatMessage: "",
    chatAttachments: [registeredPasteCard(text)],
    chatRunId: "prior-run",
    confirmConversationReset: async () => false,
    requestHandlers: {
      "chat.send": { status: "ok" },
      "chat.history": idleChatHistory(),
      "sessions.list": sessionListFixture([], 0),
    },
  });
  await handleSendChat(host);
  const stored = listStoredChatOutboxes(host)[0]?.queue[0];
  expect(stored).toMatchObject({ text: text.trimEnd(), localCommandName: "reset" });
  expect(stored?.attachments ?? []).toEqual([]);
  expect(stored?.attachmentPayload).toBeUndefined();
  host.chatMessage = "Next draft";
  await handleSendChat(host);
  host.chatRunId = null;
  await resumeStoredChatOutboxes(host);
  await vi.waitFor(() => expect(host.chatQueue).toEqual([]));
  expect(findChatSendPayload(host).message).toBe("Next draft");
  expect(host.request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(1);
  expect(host.chatAttachments).toHaveLength(1);
  expect(getChatAttachmentDataUrl(host.chatAttachments[0]!)).toBe(
    "data:text/plain;base64," + Buffer.from(text).toString("base64"),
  );
});

it.each(["before", "after", "cancel", "cancel during restore"] as const)(
  "settles a restored reset without duplicating its paste (%s)",
  async (order) => {
    const text = "/reset \r:soft Review this\n\n" + "Keep this with its reset.\n".repeat(60);
    const source = makeChatHost({
      chatMessage: "",
      chatAttachments: [registeredPasteCard(text)],
      chatRunId: "prior-run",
      requestHandlers: {},
    });
    await handleSendChat(source);
    updateQueuedMessage(source, source.chatQueue[0]!.id, (item) => ({
      ...item,
      resetDraftAttachments: [
        ...(item.resetDraftAttachments ?? []),
        null,
        { id: "incomplete-recovery-card" },
      ],
    }));
    const stored = captureDurableChatAttachments(source.chatAttachments);
    expect(stored).not.toBeNull();
    const durable = (stored ?? []).map((attachment) => {
      const blob = attachment.blob;
      if (!(blob instanceof Blob)) {
        throw new Error("Expected browser Blob capture");
      }
      return Object.assign({}, attachment, { blob });
    });
    reloadChatDocumentStorage(source.chatAttachments);
    const restored = await hydrateDurableComposerAttachments(durable);
    const restoring = createDeferred();
    const cancelled = order === "cancel" || order === "cancel during restore";
    const host = Object.assign(
      makeChatHost({
        chatMessage: "",
        chatAttachments: order === "before" ? restored : [],
        confirmConversationReset: vi.fn(async () => !cancelled),
        requestHandlers: {
          "chat.send": { status: "ok" },
          "chat.history": idleChatHistory(),
          "sessions.list": sessionListFixture([], 0),
        },
      }),
      { awaitComposerRestoration: () => restoring.promise },
    );
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    const draining = resumeStoredChatOutboxes(host);
    try {
      if (order === "cancel during restore") {
        await vi.waitFor(() => expect(host.confirmConversationReset).toHaveBeenCalledOnce());
        expect(host.chatQueue).toHaveLength(1);
        host.chatMessage = "Saved draft";
        host.chatAttachments = [pasteCard("Separate saved note")];
      }
    } finally {
      restoring.resolve();
      await draining;
    }
    await vi.waitFor(() => expect(host.chatQueue).toEqual([]));
    if (cancelled) {
      expect(host.request.mock.calls.filter(([method]) => method === "chat.send")).toEqual([]);
      expect(host.chatAttachments).toHaveLength(order === "cancel during restore" ? 2 : 1);
      if (order === "cancel during restore") {
        expect(host.chatMessage).toBe("Saved draft");
        expect(getChatAttachmentDataUrl(host.chatAttachments[0]!)).toBe(
          pasteCard("Separate saved note").dataUrl,
        );
      }
      expect(getChatAttachmentDataUrl(host.chatAttachments.at(-1)!)).toBe(
        "data:text/plain;base64," + Buffer.from(text).toString("base64"),
      );
      return;
    }
    expect(findChatSendPayload(host).message).toBe(
      "/reset soft Review this\n\n" + "Keep this with its reset.\n".repeat(60).trimEnd(),
    );
    expect(host.request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(1);
    if (order === "after") {
      host.chatAttachments = restored;
    }
    expect(host.chatAttachments).toEqual([]);
  },
);

it("sends a pasted-text card as the /reset soft message", async () => {
  const pasted = "Carry this note.\n".repeat(80);
  const confirmConversationReset = vi.fn(async () => false);
  const host = makeChatHost({
    chatMessage: "/reset soft",
    chatAttachments: [registeredPasteCard(pasted)],
    confirmConversationReset,
    requestHandlers: { "chat.send": { status: "started" } },
  });

  await handleSendChat(host);

  await vi.waitFor(() =>
    expect(findChatSendPayload(host).message).toBe(`/reset soft\n\n${pasted.trimEnd()}`),
  );
  expect(confirmConversationReset).not.toHaveBeenCalled();
  expect(host.chatAttachments).toEqual([]);
});

it("creates a pasted-text card even when upload limits would reject it as a file", () => {
  const text = "x".repeat(4096);
  const event = new Event("paste", { cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { items: [], files: [], getData: () => text },
  });
  const onAttachmentsChange = vi.fn();

  handleChatAttachmentPaste(event as ClipboardEvent, {
    draft: "Review this",
    attachments: [],
    attachmentLimits: { maxBytes: 1024, maxImageBytes: 1024, maxBatchBytes: 1024 },
    onAttachmentsChange,
  });

  expect(event.defaultPrevented).toBe(true);
  expect(onAttachmentsChange).toHaveBeenCalledWith([
    expect.objectContaining({ origin: "paste", sizeBytes: text.length }),
  ]);
});

it("releases a consumed pasted-text card payload after an ordinary send", async () => {
  const pasted = "Release me.\n".repeat(120);
  const card = registeredPasteCard(pasted);
  const host = makeChatHost({
    chatMessage: "Review this",
    chatAttachments: [card],
    requestHandlers: { "chat.send": { status: "started" } },
  });

  await handleSendChat(host);

  expect(findChatSendPayload(host).message).toBe(`Review this\n\n${pasted.trimEnd()}`);
  expect(host.chatAttachments).toEqual([]);
  expect(getChatAttachmentDataUrl(card)).toBeNull();
});
