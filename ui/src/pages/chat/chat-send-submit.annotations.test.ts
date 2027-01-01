// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { getChatAttachmentDataUrl } from "./attachment-payload-store.ts";
import {
  createDeliveryAttachmentBatch,
  createStagedAttachment,
} from "./chat-delivery-attachments.test-support.ts";
import {
  createBrowserAnnotationAttachment,
  findChatSendPayload,
  makeChatHost,
} from "./chat-host.test-support.ts";
import { retryQueuedChatMessage } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

const attachmentDataUrl = "data:application/pdf;base64,JVBERi0xLjQK";

useChatSendBrowserFixture();

describe("handleSendChat browser annotation context", () => {
  it("sends ordered annotations without requiring user-authored text", async () => {
    const host = makeChatHost({
      requestHandlers: { "chat.send": { runId: "annotation-only-run", status: "started" } },
      chatAttachments: [
        createBrowserAnnotationAttachment("first", "First context"),
        createBrowserAnnotationAttachment("second", "Second context"),
      ],
    });

    const onOutboxAdmitted = vi.fn();
    await handleSendChat(host, undefined, { onOutboxAdmitted });
    expect(onOutboxAdmitted).toHaveBeenCalledExactlyOnceWith({
      sessionKey: host.sessionKey,
      runId: expect.any(String),
    });

    expect(findChatSendPayload(host).message).toBe("First context\n\nSecond context");
  });

  it("routes /new before materializing annotation context", async () => {
    const attachment = createBrowserAnnotationAttachment("slash", "Review the annotated page");
    const createChatSession = vi.fn(async () => true);
    const host = makeChatHost({
      requestHandlers: {},
      chatAttachments: [attachment],
      chatMessage: "/new",
      createChatSession,
    });

    vi.spyOn(host.client!, "recoveryScopeReady", "get").mockReturnValue(false);
    await handleSendChat(host);

    expect(createChatSession).toHaveBeenCalledOnce();
    expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
  });

  it.each(["/stop"])(
    "routes active-run stop intent %s before materializing annotation context",
    async (command) => {
      const attachment = createBrowserAnnotationAttachment("stop", "Review the annotated page");
      const host = makeChatHost({
        requestHandlers: { "sessions.abort": { status: "aborted" } },
        chatAttachments: [attachment],
        chatMessage: command,
        chatRunId: "annotation-stop-run",
      });

      vi.spyOn(host.client!, "recoveryScopeReady", "get").mockReturnValue(false);
      await handleSendChat(host);

      expect(host.request).toHaveBeenCalledWith("sessions.abort", {
        userInitiated: true,
        key: "agent:main",
      });
      expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
    },
  );

  it.each(["/btw", "/side"])(
    "retains the recording and question instead of opening %s with text alone",
    async (command) => {
      const chatMessage = `${command} What is making this sound?`;
      const clip = {
        id: "clip",
        mimeType: "audio/wav",
        fileName: "clip.wav",
        origin: "file" as const,
        recordedAudio: true as const,
        dataUrl: "data:audio/wav;base64,UklGRg==",
      };
      const openSessionCompanion = vi.fn();
      const host = makeChatHost({
        requestHandlers: {},
        chatMessage,
        chatAttachments: [clip],
        openSessionCompanion,
      });
      await handleSendChat(host);
      expect(openSessionCompanion).not.toHaveBeenCalled();
      expect(host.chatMessage).toBe(chatMessage);
      expect(host.chatAttachments).toEqual([clip]);
      expect(host.lastError).toMatch(/main chat/i);
      expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
    },
  );

  it.each(["/btw", "/side"])(
    "sends the quote and files on %s and keeps them for retry on failure",
    async (command) => {
      const chatMessage = `${command} Compare these files with $vision`;
      const ambiguous = command === "/btw" ? "`$weather`" : "$\u212Aelvin";
      const reply = { messageId: "m", sourceMessageId: "s", senderLabel: "Bot", text: "$10" };
      const { attachments, dataUrls } = createDeliveryAttachmentBatch();
      const openSessionCompanion = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const host = makeChatHost({
        requestHandlers: {},
        chatMessage,
        chatReplyTarget: { ...reply, text: ambiguous },
        chatAttachments: attachments,
        openSessionCompanion,
      });
      await handleSendChat(host);
      expect(openSessionCompanion).not.toHaveBeenCalled();
      expect(host.chatMessage).toBe(chatMessage);
      expect(host.chatReplyTarget?.text).toBe(ambiguous);
      host.chatReplyTarget = reply;
      await expect(handleSendChat(host)).resolves.toBe(false);
      expect(host.chatMessage).toBe(chatMessage);
      expect(host.chatReplyTarget).toEqual(reply);
      expect(host.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(dataUrls);
      await expect(handleSendChat(host)).resolves.toBeUndefined();
      const question = "> **Bot:** $10\n\nCompare these files with $vision";
      const turn = [question, dataUrls.map((dataUrl) => expect.objectContaining({ dataUrl }))];
      expect(openSessionCompanion.mock.calls).toEqual([turn, turn]);
      expect(host.chatReplyTarget).toBeNull();
      expect(host.chatMessage).toBe("");
      expect(host.chatAttachments).toEqual([]);
      expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
    },
  );

  it.each([
    ["/side", ""],
    ["/btw", "/status"],
    ["/side", "/stop!!!"],
  ])(
    "opens %s %s without sending the selected reply or annotation context",
    async (command, question) => {
      const attachment = createBrowserAnnotationAttachment("companion", "Review the page");
      const reply = { messageId: "m", text: "Lake" };
      const openSessionCompanion = vi.fn(() => true);
      const host = makeChatHost({
        requestHandlers: {},
        chatReplyTarget: reply,
        chatAttachments: [attachment],
        chatMessage: `${command} ${question}`.trim(),
        openSessionCompanion,
      });

      await handleSendChat(host);

      expect(openSessionCompanion).toHaveBeenCalledWith(question);
      expect(host.chatMessage).toBe("");
      expect(host.chatReplyTarget).toEqual(reply);
      expect(host.chatLocalInputHistoryBySession[host.sessionKey]?.[0]?.text).toBe(
        `${command} ${question}`.trim(),
      );
      expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
    },
  );

  it.each(["selection", "indented-code", "indented-code-blank-lines"])(
    "preserves %s annotations across remote commands until the next actual model prompt",
    async (kind) => {
      const indentedBody = "    return 'hello'";
      const blankLineBody = ["    value = 1", "    return value"];
      const selectionText =
        kind === "indented-code"
          ? `def greet():\n${indentedBody}`
          : kind === "indented-code-blank-lines"
            ? `def greet():\n${blankLineBody.join("\n\n")}`
            : "Review the deployment checklist.";
      const annotation: ChatAttachment =
        kind === "browser"
          ? createBrowserAnnotationAttachment("remote", "Review the annotated page")
          : {
              id: "selection-remote",
              mimeType: "text/plain",
              fileName: "selection-annotation.txt",
              dataUrl: `data:text/plain;base64,${Buffer.from(`Selected text:\n${selectionText}`).toString("base64")}`,
              selectionAnnotation: {
                text: selectionText,
                comment: "Is this still current?",
                sessionKey: "agent:main",
                messageId: "assistant-1",
                start: 0,
                end: selectionText.length,
              },
            };
      const document = createStagedAttachment("remote-document");
      const host = makeChatHost({
        requestHandlers: { "chat.send": { runId: "annotation-command-run", status: "ok" } },
        chatAttachments: [annotation, document],
        chatMessage: "/status",
      });

      await handleSendChat(host);

      const command = findChatSendPayload(host);
      expect(command.message).toBe("/status");
      expect(command.attachments).toEqual([
        expect.objectContaining({ fileName: "brief.pdf", mimeType: "application/pdf" }),
      ]);
      expect(host.chatAttachments).toEqual([annotation]);
      expect(host.chatQueue).toEqual([]);

      host.request.mockClear();
      host.chatMessage = "Explain the highlighted issue";
      await handleSendChat(host);

      const modelPrompt = findChatSendPayload(host);
      expect(modelPrompt.message).toBe(
        kind === "browser"
          ? "Review the annotated page\n\nExplain the highlighted issue"
          : kind === "indented-code"
            ? `> def greet&#40;\\)\\:\n>\n>     ${indentedBody}\n\nIs this still current?\n\nExplain the highlighted issue`
            : kind === "indented-code-blank-lines"
              ? `> def greet&#40;\\)\\:\n>\n>     ${blankLineBody[0]}\n>\n>     ${blankLineBody[1]}\n\nIs this still current?\n\nExplain the highlighted issue`
              : "> Review the deployment checklist\\.\n\nIs this still current?\n\nExplain the highlighted issue",
      );
      expect(modelPrompt.attachments).toEqual(
        kind === "browser" ? [expect.objectContaining({ mimeType: "image/png" })] : undefined,
      );
      expect(host.chatAttachments).toEqual([]);
    },
  );

  it("retains annotations while forwarding an active-run approval with its ordinary file", async () => {
    const annotation = createBrowserAnnotationAttachment("approval", "Review the annotated page");
    const document = createStagedAttachment("approval-document");
    const host = makeChatHost({
      requestHandlers: { "chat.send": { runId: "approval-command-run", status: "started" } },
      chatAttachments: [annotation, document],
      chatMessage: "/approve approval-123 allow-once",
      chatRunId: "active-run",
      chatStream: "Waiting for approval...",
    });

    vi.spyOn(host.client!, "recoveryScopeReady", "get").mockReturnValue(false);
    await handleSendChat(host);

    const command = findChatSendPayload(host);
    expect(command.message).toBe("/approve approval-123 allow-once");
    expect(command.attachments).toEqual([
      expect.objectContaining({ fileName: "brief.pdf", mimeType: "application/pdf" }),
    ]);
    expect(host.chatAttachments).toEqual([annotation]);
    expect(host.chatMessage).toBe("");
  });

  it.each(["/status", "/approve approval-123 allow-once"])(
    "restores the command draft and mixed attachments when %s fails",
    async (command) => {
      const annotation = createBrowserAnnotationAttachment("failed-command", "Review the page");
      const document = createStagedAttachment("failed-command-document");
      const approval = command.startsWith("/approve");
      const host = makeChatHost({
        requestHandlers: { "chat.send": { runId: "failed-command-run", status: "error" } },
        chatAttachments: [annotation, document],
        chatMessage: command,
        chatRunId: approval ? "active-run" : null,
        chatStream: approval ? "Waiting for approval..." : null,
      });

      await handleSendChat(host);

      expect(findChatSendPayload(host).attachments).toEqual([
        expect.objectContaining({ fileName: "brief.pdf", mimeType: "application/pdf" }),
      ]);
      expect(host.chatMessage).toBe(command);
      expect(host.chatAttachments).toMatchObject([
        {
          id: annotation.id,
          browserAnnotation: annotation.browserAnnotation,
          dataUrl: annotation.dataUrl,
        },
        { id: document.id, fileName: "brief.pdf", dataUrl: attachmentDataUrl },
      ]);
      expect(getChatAttachmentDataUrl(host.chatAttachments[0]!)).toBe(annotation.dataUrl);
      expect(getChatAttachmentDataUrl(host.chatAttachments[1]!)).toBe(attachmentDataUrl);
    },
  );

  it.each([{ reuseId: true, draft: "" }])(
    "never restores a failed approval over a newer attachment (reused ID: $reuseId)",
    async ({ reuseId, draft }) => {
      const acknowledgment = createDeferred<{ runId: string; status: "error" }>();
      const annotation = createBrowserAnnotationAttachment("original", "Original page");
      const replacement = {
        ...createBrowserAnnotationAttachment(
          reuseId ? annotation.id : "replacement",
          "Replacement page",
        ),
        dataUrl: "data:image/png;base64,bmV3",
      };
      const host = makeChatHost({
        requestHandlers: { "chat.send": () => acknowledgment.promise },
        chatAttachments: [annotation],
        chatMessage: "/approve approval-123 allow-once",
        chatRunId: "active-run",
        chatStream: "Waiting for approval...",
      });

      const send = handleSendChat(host);
      await vi.waitFor(() => expect(host.request).toHaveBeenCalledOnce());
      expect(host.chatMessage).toBe("");
      host.chatMessage = draft;
      host.chatAttachments = [replacement];
      acknowledgment.resolve({ runId: "failed-approval-run", status: "error" });
      await send;

      expect(host.chatMessage).toBe(draft);
      expect(host.chatAttachments).toEqual([replacement]);
      expect(getChatAttachmentDataUrl(host.chatAttachments[0]!)).toBe(replacement.dataUrl);
    },
  );

  it("materializes annotation context for unrecognized slash-prefixed input", async () => {
    const attachment = createBrowserAnnotationAttachment("unknown", "Review the annotated page");
    const host = makeChatHost({
      requestHandlers: { "chat.send": { runId: "annotation-model-run", status: "started" } },
      chatAttachments: [attachment],
      chatMessage: "/review-this",
    });

    await handleSendChat(host);

    expect(findChatSendPayload(host).message).toBe("Review the annotated page\n\n/review-this");
  });

  it.each(["annotation", "home"])(
    "keeps one %s context snapshot through delayed delivery and retry",
    async (source) => {
      const settingsPatch = createDeferred<boolean>();
      const sendRequest = vi
        .fn()
        .mockResolvedValueOnce({ status: "timeout" })
        .mockResolvedValue({ status: "started" });
      let workContext = { page: "chat", title: "Stable browser context" };
      const attachment = createBrowserAnnotationAttachment("delayed", "Stable browser context");
      const replacement = createBrowserAnnotationAttachment("replacement", "New browser context");
      const mentions = [{ profileId: "profile-alex", start: 5, end: 10 }];
      const host = makeChatHost({
        requestHandlers: { "chat.send": sendRequest },
        chatAttachments: source === "annotation" ? [attachment] : [],
        getWorkContext: source === "home" ? () => workContext : undefined,
        chatMessage: "  🔎 @Alex Use the marked area  ",
        chatMentions: mentions,
        pendingSettingsPatches: { "agent:main": settingsPatch.promise },
      });

      const expected =
        source === "home"
          ? "🔎 @Alex Use the marked area"
          : "Stable browser context\n\n🔎 @Alex Use the marked area";
      const expectedMentions = [
        {
          profileId: "profile-alex",
          start: expected.indexOf("@Alex"),
          end: expected.indexOf("@Alex") + 5,
        },
      ];

      const send = handleSendChat(host);
      await vi.waitFor(() => expect(host.chatQueue).toHaveLength(1));
      expect(host.chatQueue[0]?.text).toBe(expected);
      expect(host.chatQueue[0]?.mentions).toEqual(expectedMentions);
      expect(host.chatMentions).toEqual([]);

      mentions[0]!.profileId = "not-the-submitted-recipient";
      host.chatMessage = "@Carol New draft";
      host.chatMentions = [{ profileId: "profile-carol", start: 0, end: 6 }];
      host.chatAttachments = [replacement];
      workContext = { page: "chat", title: "A different task is now visible" };
      settingsPatch.resolve(true);
      await send;

      expect(findChatSendPayload(host).message).toBe(expected);
      expect(findChatSendPayload(host).workContext).toEqual(
        source === "home" ? { page: "chat", title: "Stable browser context" } : undefined,
      );
      expect(findChatSendPayload(host).mentions).toEqual(expectedMentions);
      expect(host.chatQueue[0]).toMatchObject({ sendState: "failed", text: expected });
      expect(host.chatMessage).toBe("@Carol New draft");
      expect(host.chatMentions).toEqual([{ profileId: "profile-carol", start: 0, end: 6 }]);
      expect(host.chatAttachments).toEqual([replacement]);
      expect(host.chatLocalInputHistoryBySession[host.sessionKey]?.[0]?.text).toBe(
        "🔎 @Alex Use the marked area",
      );
      await retryQueuedChatMessage(host, host.chatQueue[0]!.id, { source: "user" });
      expect(sendRequest.mock.calls.map(([params]) => params.message)).toEqual([
        expected,
        expected,
      ]);
      expect(sendRequest.mock.calls.map(([params]) => params.mentions)).toEqual([
        expectedMentions,
        expectedMentions,
      ]);
    },
  );
});
