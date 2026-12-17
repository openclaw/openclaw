/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { sessionsResult as sessionListFixture } from "../../lib/sessions/session-capability.test-support.ts";
import { createTestGatewayClient as clientWithRequest } from "../../test-helpers/gateway-client.ts";
import {
  getChatAttachmentDataUrl,
  registerChatAttachmentPayload,
} from "./attachment-payload-store.ts";
import { createStagedAttachment } from "./chat-delivery-attachments.test-support.ts";
import {
  createBrowserAnnotationAttachment,
  findChatSendPayload,
  makeChatHost,
  makeRequestMock,
} from "./chat-host.test-support.ts";
import { row } from "./chat-outbox-recovery.test-support.ts";
import { retryQueuedChatMessage } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { handleChatAttachmentPaste } from "./components/chat-attachments.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();

const pasteCard = (text: string): ChatAttachment => ({
  id: "paste-card",
  mimeType: "text/plain",
  fileName: "pasted-text-1.txt",
  origin: "paste",
  dataUrl: `data:text/plain;base64,${Buffer.from(text).toString("base64")}`,
});
const recipient = (profileId: string, start = 0) => ({ profileId, start, end: start + 5 });

it("freezes folded card recipients through send and retry without shifting inline recipients", async () => {
  const pasted = "\uFEFF  😀 @Jo note\n" + "More context\n".repeat(80);
  const cardMention = { profileId: "profile-jo", start: 6, end: 9, access: "send" as const };
  const sendRequest = vi
    .fn()
    .mockResolvedValueOnce({ status: "timeout" })
    .mockResolvedValue({ status: "started" });
  const host = makeChatHost({
    chatMessage: "  @Alex please review \n",
    chatMentions: [recipient("profile-alex", 2)],
    chatAttachments: [
      createBrowserAnnotationAttachment("mention", "@Other context"),
      { ...pasteCard(pasted), mentions: [cardMention] },
      {
        ...pasteCard("@Alex final note  "),
        id: "second-card",
        mentions: [recipient("profile-second-alex")],
      },
      createStagedAttachment("paste-sibling"),
    ],
    requestHandlers: { "chat.send": sendRequest },
  });
  await handleSendChat(host);
  const expected = `@Other context\n\n@Alex please review\n\n${pasted.trimEnd()}\n\n@Alex final note`;
  const mentions = [
    recipient("profile-alex", expected.indexOf("@Alex")),
    { profileId: "profile-jo", start: expected.indexOf("@Jo"), end: expected.indexOf("@Jo") + 3 },
    recipient("profile-second-alex", expected.lastIndexOf("@Alex")),
  ];
  const payload = findChatSendPayload(host);
  expect(payload).toMatchObject({ message: expected, mentions });
  expect(payload.attachments).toEqual([
    expect.objectContaining({ type: "image" }),
    expect.objectContaining({ fileName: "brief.pdf" }),
  ]);
  expect(host.chatQueue[0]).toMatchObject({ sendState: "failed", text: expected, mentions });
  cardMention.profileId = "not-the-submitted-recipient";
  host.chatMessage = "A different draft";
  await retryQueuedChatMessage(host, host.chatQueue[0]!.id, { source: "user" });
  expect(
    sendRequest.mock.calls.map(([params]) => ({
      message: params.message,
      mentions: params.mentions,
    })),
  ).toEqual([
    { message: expected, mentions },
    { message: expected, mentions },
  ]);
  expect(host.chatMessage).toBe("A different draft");
});

it("refuses excess combined recipients without consuming the draft or cards", async () => {
  const card = {
    ...pasteCard(Array.from({ length: 10 }, () => "@Alex").join(" ")),
    mentions: Array.from({ length: 10 }, (_, index) => recipient(`profile-${index}`, index * 6)),
  };
  const host = makeChatHost({
    chatMessage: "@Alex review",
    chatMentions: [recipient("profile-inline")],
    chatAttachments: [card],
    requestHandlers: {},
  });
  await handleSendChat(host);
  expect(host.request).not.toHaveBeenCalled();
  expect(host.chatError).toBe("You can mention up to 10 people per message.");
  expect(host.chatMessage).toBe("@Alex review");
  expect(host.chatAttachments).toEqual([card]);
  expect(host.chatMentions).toEqual([recipient("profile-inline")]);
});

it("refuses card recipients for a goal intent", async () => {
  const card = { ...pasteCard("@Alex help"), mentions: [recipient("profile-alex")] };
  const host = makeChatHost({
    chatMessage: "A goal",
    chatAttachments: [card],
    requestHandlers: {},
  });
  await handleSendChat(host, undefined, {
    intent: { kind: "session-goal-start", version: 1, issuedAtMs: 1 },
  });
  expect(host.request).not.toHaveBeenCalled();
  expect(host.chatError).toBeTruthy();
  expect(host.chatAttachments).toEqual([card]);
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

it("consumes a pasted-text card when a command retains the composer's files", async () => {
  const pasted = "Background note.\n".repeat(80).trimEnd();
  const file = createStagedAttachment("btw-file");
  const openSessionCompanion = vi.fn();
  const host = makeChatHost({
    requestHandlers: {},
    chatMessage: "/btw explain this",
    chatAttachments: [pasteCard(pasted), file],
    openSessionCompanion,
  });

  await handleSendChat(host);

  expect(openSessionCompanion).toHaveBeenCalledWith(`explain this\n\n${pasted}`);
  expect(host.chatAttachments.map((attachment) => attachment.id)).toEqual([file.id]);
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
  const card = registerChatAttachmentPayload({
    attachment: {
      id: "registered-card",
      mimeType: "text/plain",
      fileName: "pasted-text-2.txt",
      origin: "paste",
    },
    dataUrl: `data:text/plain;base64,${Buffer.from(pasted).toString("base64")}`,
    file: new File([pasted], "pasted-text-2.txt", { type: "text/plain" }),
  });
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
