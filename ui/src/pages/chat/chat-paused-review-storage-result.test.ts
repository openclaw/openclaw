import { expect, it, onTestFinished, vi } from "vitest";
import { canReloadControlUiDocument } from "../../app/document-reload-guard.ts";
import { retryStaleChunkReloadWhenReachable } from "../../app/stale-chunk-reload.ts";
import { listStoredChatOutboxesResult } from "../../lib/chat/outbox-store-projection.ts";
import { storageTargetForComposer } from "../../lib/chat/outbox-store.ts";
import { showToast } from "../../lib/toast.ts";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../../test-helpers/application-context-fixtures.ts";
import { getChatAttachmentDataUrl } from "./attachment-payload-store.ts";
import { createStagedAttachment } from "./chat-delivery-attachments.test-support.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { resumeParkedChatQueueItem } from "./chat-queue-pause.ts";
import { removeQueuedMessage } from "./chat-queue.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { reviewPrivateComposerDraft } from "./components/private-composer-recovery-dialog.tsx";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { handleAbortChat } from "./run-lifecycle.ts";

vi.mock("./components/private-composer-recovery-dialog.tsx", async (original) => ({
  ...(await original<typeof import("./components/private-composer-recovery-dialog.tsx")>()),
  reviewPrivateComposerDraft: vi.fn(),
  preloadPrivateComposerRecovery: vi.fn(async () => undefined),
}));
vi.mock("../../lib/toast.ts", async (original) => ({
  ...(await original<typeof import("../../lib/toast.ts")>()),
  showToast: vi.fn(() => true),
}));
vi.mock("../../app/stale-chunk-reload.ts", async (original) => ({
  ...(await original<typeof import("../../app/stale-chunk-reload.ts")>()),
  retryStaleChunkReloadWhenReachable: vi.fn(async () => true),
}));

useChatSendBrowserFixture();

it.each(["unreadable", "missing"] as const)(
  "distinguishes a %s fresh queue read from the cached paused-PDF projection",
  async (result) => {
    const send = vi.fn();
    const host = makeChatHost({
      sessionKey: "agent:main:reports",
      chatMessage: "Keep the original brief",
      chatAttachments: [createStagedAttachment("cached-review-brief")],
      chatRunId: "active-run",
      chatFollowUpMode: "queue",
      requestHandlers: { "sessions.abort": { status: "aborted" }, "chat.send": send },
    });
    const events = createApplicationGateway(
      createApplicationGatewaySnapshot({
        client: host.client,
        sessionKey: host.sessionKey,
        phase: "connected",
      }),
    );
    host.settings.gatewayUrl = events.gateway.connection.gatewayUrl;
    host.outboxRecovery = { gateway: events.gateway, retainedAttachmentIds: () => new Set() };
    const owner = chatOutboxOwner(host);
    const detach = owner.subscribe(host);
    onTestFinished(detach);
    const saving = handleSendChat(host);
    await handleAbortChat(host, { scope: "session", preserveDraft: true });
    expect(await saving).toBe(true);
    detach();
    host.connected = false;
    events.publish({ ...events.gateway.snapshot, phase: "reload-required", hello: null });
    await vi.dynamicImportSettled();

    const projected = listStoredChatOutboxesResult(host);
    expect(projected.status).toBe("ready");
    if (projected.status !== "ready") {
      throw new Error("The fixture must warm a readable saved queue");
    }
    const scope = projected.outboxes[0]!;
    const item = scope.queue[0]!;
    expect(item).toMatchObject({
      text: "Keep the original brief",
      sendAttempts: 0,
      sessionKey: "agent:main:reports",
    });
    expect(item.attachmentPayload?.key).toBeTruthy();
    onTestFinished(() => {
      removeQueuedMessage(host, item.id, { discard: true });
      resumeParkedChatQueueItem(host, scope, item.id);
    });
    const key = storageTargetForComposer(host).key;
    const nativeRead = sessionStorage.getItem.bind(sessionStorage);
    const encoded = nativeRead(key);
    expect(encoded).not.toBeNull();
    if (result === "missing") {
      sessionStorage.removeItem(key);
    }
    let verificationReads = 0;
    const read = vi.spyOn(sessionStorage, "getItem").mockImplementation((name) => {
      if (name === key) {
        verificationReads += 1;
        if (result === "unreadable") {
          throw new DOMException("Synthetic queue read denial", "SecurityError");
        }
      }
      return nativeRead(name);
    });
    const write = vi.spyOn(sessionStorage, "setItem");
    const remove = vi.spyOn(sessionStorage, "removeItem");
    const review = vi.mocked(reviewPrivateComposerDraft).mockReset().mockResolvedValue(false);
    const reload = vi.mocked(retryStaleChunkReloadWhenReachable).mockClear();
    const open = () => {
      vi.mocked(showToast).mockClear();
      expect(canReloadControlUiDocument(true)).toBe(false);
      const notice = vi.mocked(showToast).mock.lastCall?.[0];
      expect(notice?.actionLabel).toBe("Review pending input");
      expect(notice?.onAction).toBeTypeOf("function");
      notice?.onAction?.();
    };
    try {
      expect(listStoredChatOutboxesResult(host)).toEqual(projected);
      expect(verificationReads).toBe(0);
      open();
      await vi.dynamicImportSettled();
      expect(verificationReads).toBe(1);
      expect(showToast).toHaveBeenLastCalledWith({
        severity: "error",
        message:
          result === "unreadable"
            ? "Couldn’t open the pending input. It’s saved in this tab. Try Review pending input again."
            : "This message changed or is being edited. It hasn’t been discarded. Review it again before refreshing.",
      });
      expect(review).not.toHaveBeenCalled();
      expect(nativeRead(key)).toBe(result === "unreadable" ? encoded : null);
      expect(write).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
      expect(canReloadControlUiDocument()).toBe(false);

      read.mockRestore();
      if (result === "unreadable") {
        open();
        await vi.waitFor(() => expect(review).toHaveBeenCalledOnce());
        const draft = review.mock.lastCall![0];
        expect(draft.text).toBe("Keep the original brief");
        expect(draft.attachments).toMatchObject([
          { fileName: "brief.pdf", mimeType: "application/pdf" },
        ]);
        expect(getChatAttachmentDataUrl(draft.attachments[0]!)).toBe(
          "data:application/pdf;base64,JVBERi0xLjQK",
        );
        await vi.dynamicImportSettled();
        expect(nativeRead(key)).toBe(encoded);
        expect(listStoredChatOutboxesResult(host)).toEqual(projected);
        expect(canReloadControlUiDocument()).toBe(false);
        expect(write).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        expect(reload).not.toHaveBeenCalled();
      }
    } finally {
      read.mockRestore();
      write.mockRestore();
      remove.mockRestore();
    }
  },
);
