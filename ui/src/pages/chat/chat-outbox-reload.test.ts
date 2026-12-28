import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { canReloadControlUiDocument } from "../../app/document-reload-guard.ts";
import {
  retryStaleChunkReloadWhenReachable,
  scheduleStaleChunkReload,
} from "../../app/stale-chunk-reload.ts";
import * as storedPayload from "../../lib/chat/outbox-payload-store.runtime.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { showToast } from "../../lib/toast.ts";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../../test-helpers/application-context-fixtures.ts";
import {
  getChatAttachmentDataUrl,
  registerChatAttachmentPayload,
} from "./attachment-payload-store.ts";
import {
  createStagedAttachment,
  interruptQueueReadback,
} from "./chat-delivery-attachments.test-support.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { removeQueuedMessage } from "./chat-queue.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { reviewPrivateComposerDraft } from "./components/private-composer-recovery-dialog.tsx";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { beginQueuedMessageEdit, cancelQueuedMessageEdit } from "./queued-message-edit.ts";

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

it("retains memory-only pending input across automatic reloads after its pane and account retire", async () => {
  const write = sessionStorage.setItem.bind(sessionStorage);
  vi.spyOn(sessionStorage, "setItem").mockImplementation((key, value) => {
    if (key.startsWith("openclaw.control.chatComposer.v4:")) {
      throw new DOMException("Synthetic outbox quota", "QuotaExceededError");
    }
    write(key, value);
  });
  const host = makeChatHost({
    chatMessage: "Keep the only copy of this pending message",
    requestHandlers: {
      "chat.send": () => {
        throw new Error("gateway closed (1006)");
      },
    },
  });
  let account = "reload-original-account";
  vi.spyOn(host.client!, "recoveryScope", "get").mockImplementation(() => account);
  const owner = chatOutboxOwner(host);
  const stop = owner.subscribe(host);
  onTestFinished(stop);
  await handleSendChat(host);
  const pending = host.chatQueue[0]!;
  expect(pending).toMatchObject({
    text: "Keep the only copy of this pending message",
    sendState: "waiting-reconnect",
  });
  expect(host.chatMessage).toBe("");
  expect(listStoredChatOutboxes(host)).toEqual([]);
  stop();
  account = "reload-other-account";
  chatOutboxOwner(host).syncHost(host);
  expect(host.chatQueue).toEqual([]);
  const reload = vi.fn();
  const probe = vi.fn(async () => new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", probe);
  expect(await scheduleStaleChunkReload({ reload })).toBe(false);
  expect(reload).not.toHaveBeenCalled();
  expect(probe).not.toHaveBeenCalled();
  account = "reload-original-account";
  owner.syncHost(host);
  expect(host.chatQueue[0]).toMatchObject({
    id: pending.id,
    text: pending.text,
    sendRunId: pending.sendRunId,
  });
  removeQueuedMessage(host, pending.id, { discard: true });
  expect(await scheduleStaleChunkReload({ reload })).toBe(true);
  expect(reload).toHaveBeenCalledOnce();
});

it("explains how to review memory-only input after an account switch without revealing it", async () => {
  const host = makeChatHost({ requestHandlers: {} });
  const client = host.client!;
  const account = vi.spyOn(client, "recoveryScope", "get").mockReturnValue("original-account");
  const events = createApplicationGateway(
    createApplicationGatewaySnapshot({ client, phase: "connected" }),
  );
  host.settings.gatewayUrl = events.gateway.connection.gatewayUrl;
  host.outboxRecovery = { gateway: events.gateway, retainedAttachmentIds: () => new Set() };
  const owner = chatOutboxOwner(host);
  onTestFinished(owner.subscribe(host));
  const row = owner.keep(
    host,
    { sessionKey: host.sessionKey },
    {
      id: "unsent-row",
      text: "Private draft text",
      createdAt: 1,
    },
    true,
  );
  const warning = () => {
    vi.mocked(showToast).mockClear();
    expect(canReloadControlUiDocument(true)).toBe(false);
    return vi.mocked(showToast).mock.lastCall?.[0];
  };
  const original = warning();
  expect(original?.actionLabel).toBe("Review pending input");
  const review = vi.mocked(reviewPrivateComposerDraft);
  const previous = review.mock.calls.length;
  account.mockReturnValue("different-account");
  events.publish({ ...events.gateway.snapshot });
  expect(warning()).toEqual({
    severity: "error",
    message:
      "Keep this tab open. Switch back to the original account to review your pending message.",
  });
  original?.onAction?.();
  await vi.dynamicImportSettled();
  expect(review).toHaveBeenCalledTimes(previous);
  expect(owner.hasVolatile(host, row.id)).toBe(true);
  events.publish({ ...events.gateway.snapshot, client: null, phase: "offline" });
  expect(warning()).toEqual({
    severity: "error",
    message:
      "Keep this tab open. Reconnect to the original account to review your pending message.",
  });
  account.mockReturnValue("original-account");
  events.publish({ ...events.gateway.snapshot, client });
  const offline = warning();
  expect(offline?.actionLabel).toBe("Review pending input");
  review.mockResolvedValueOnce(false);
  offline?.onAction?.();
  await vi.dynamicImportSettled();
  expect(review).toHaveBeenCalledTimes(previous + 1);
  expect(review.mock.lastCall?.[0].text).toBe(row.text);
  expect(owner.hasVolatile(host, row.id)).toBe(true);
  expect(removeQueuedMessage(host, row.id, { discard: true })).toBe("removed");
  expect(canReloadControlUiDocument()).toBe(true);
  expect(host.request).not.toHaveBeenCalled();
});

it("reviews retired-pane custody without discarding a changed row, an edit, or another account", async () => {
  const host = makeChatHost({ requestHandlers: {} });
  let account = "review-original-account";
  vi.spyOn(host.client!, "recoveryScope", "get").mockImplementation(() => account);
  const events = createApplicationGateway(
    createApplicationGatewaySnapshot({ client: host.client, phase: "connected" }),
  );
  host.settings.gatewayUrl = events.gateway.connection.gatewayUrl;
  host.outboxRecovery = { gateway: events.gateway, retainedAttachmentIds: () => new Set() };
  const owner = chatOutboxOwner(host);
  const onDiscard = vi.fn();
  const stop = owner.subscribe(host, onDiscard);
  onTestFinished(stop);
  const attachment = registerChatAttachmentPayload({
    attachment: { id: "shared-recovery-payload", mimeType: "text/plain" },
    dataUrl: "data:text/plain;base64,a2VlcA==",
    file: new File(["keep"], "keep.txt", { type: "text/plain" }),
  });
  const item = owner.keep(
    host,
    { sessionKey: host.sessionKey },
    {
      id: "recovery-unsubmitted-row",
      text: "retained recovery text",
      attachments: [attachment],
      createdAt: 1,
    },
    true,
  );
  events.publish({ ...events.gateway.snapshot, phase: "reload-required" });
  const review = vi.mocked(reviewPrivateComposerDraft);
  const open = async () => {
    const previous = review.mock.calls.length;
    expect(canReloadControlUiDocument(true)).toBe(false);
    const action = vi.mocked(showToast).mock.calls.at(-1)?.[0].onAction;
    expect(action).toBeTypeOf("function");
    action!();
    await vi.dynamicImportSettled();
    expect(review).toHaveBeenCalledTimes(previous + 1);
  };
  review.mockResolvedValueOnce(false);
  await open();
  expect(owner.hasVolatile(host, item.id)).toBe(true);
  expect(retryStaleChunkReloadWhenReachable).not.toHaveBeenCalled();
  const changed = createDeferred<boolean>();
  review.mockReturnValueOnce(changed.promise);
  await open();
  owner.change(host, item.id, (current) => ({ ...current, text: "newer text" }));
  changed.resolve(true);
  await vi.dynamicImportSettled();
  expect(owner.hasVolatile(host, item.id)).toBe(true);
  expect(beginQueuedMessageEdit(host, item.id)).toBe("started");
  review.mockResolvedValueOnce(true);
  await open();
  expect(owner.hasVolatile(host, item.id)).toBe(true);
  expect(showToast).toHaveBeenLastCalledWith({
    severity: "error",
    message:
      "This message changed or is being edited. It hasn’t been discarded. Review it again before refreshing.",
  });
  cancelQueuedMessageEdit(host);
  const switched = createDeferred<boolean>();
  review.mockReturnValueOnce(switched.promise);
  await open();
  account = "review-other-account";
  events.publish({ ...events.gateway.snapshot });
  switched.resolve(true);
  await vi.dynamicImportSettled();
  expect(owner.hasVolatile(host, item.id)).toBe(true);
  const replacement = makeChatHost({ requestHandlers: {} });
  vi.spyOn(replacement.client!, "recoveryScope", "get").mockReturnValue("review-original-account");
  replacement.outboxRecovery = host.outboxRecovery;
  replacement.settings.gatewayUrl = events.gateway.connection.gatewayUrl;
  stop();
  chatOutboxOwner(host).syncHost(host);
  const otherQueue = host.chatQueue;
  events.publish({ ...events.gateway.snapshot, client: replacement.client });
  chatOutboxOwner(replacement);
  const another = owner.keep(
    replacement,
    { sessionKey: replacement.sessionKey },
    {
      id: "other-retained-row",
      text: "other pending input",
      createdAt: 2,
      attachments: [attachment],
    },
    true,
  );
  review.mockResolvedValueOnce(true);
  await open();
  expect(owner.hasVolatile(host, item.id)).toBe(false);
  expect(retryStaleChunkReloadWhenReachable).toHaveBeenCalledOnce();
  expect(owner.hasVolatile(replacement, another.id)).toBe(true);
  expect(canReloadControlUiDocument()).toBe(false);
  expect(getChatAttachmentDataUrl(attachment)).not.toBeNull();
  review.mockResolvedValueOnce(true);
  await open();
  expect(owner.hasVolatile(replacement, another.id)).toBe(false);
  expect(canReloadControlUiDocument()).toBe(true);
  expect(getChatAttachmentDataUrl(attachment)).toBeNull();
  expect(host.chatQueue).toBe(otherQueue);
});

it.each([
  "durable",
  "failed",
  "explicit cancellation",
  "unverified then missing",
  "unverified then committed",
] as const)(
  "blocks stale-asset and update reload while a follow-up is waiting, then releases on %s",
  async (outcome) => {
    expect(canReloadControlUiDocument()).toBe(true);
    const host = makeChatHost({
      connected: false,
      chatMessage: "First",
      chatAttachments: [createStagedAttachment("reload-wait")],
      requestHandlers: {},
    });
    const owner = chatOutboxOwner(host);
    const unsubscribe = owner.subscribe(host);
    onTestFinished(unsubscribe);
    const entered = createDeferred();
    const release = createDeferred();
    const write = storedPayload.writeOutboxPayload;
    vi.spyOn(storedPayload, "writeOutboxPayload").mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return write(...args);
    });
    const first = handleSendChat(host);
    let second: ReturnType<typeof handleSendChat> | undefined;
    let recover: (() => void) | undefined;
    const replacement = makeChatHost({
      connected: false,
      client: host.client,
      settings: host.settings,
      sessionKey: host.sessionKey,
      requestHandlers: {},
    });
    const reload = vi.fn();
    const probe = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", probe);
    try {
      await Promise.race([
        entered.promise,
        first.then(() => {
          throw new Error("Attachment never reached storage");
        }),
      ]);
      host.chatAttachments = [];
      host.chatMessage = "Waiting follow-up";
      const atClear: boolean[] = [];
      host.composerDraftChanged = () => {
        if (!host.chatMessage) {
          atClear.push(canReloadControlUiDocument());
        }
      };
      second = handleSendChat(host);
      expect(host.chatMessage).toBe("");
      expect(atClear).toEqual([false]);
      expect(listStoredChatOutboxes(host)).toEqual([]);
      expect(host.chatQueue).toEqual([]);
      unsubscribe();
      await Promise.resolve();
      expect(canReloadControlUiDocument()).toBe(false);
      onTestFinished(chatOutboxOwner(replacement).subscribe(replacement));
      vi.mocked(showToast).mockClear();
      expect(canReloadControlUiDocument(true)).toBe(false);
      expect(showToast).toHaveBeenCalledWith({
        severity: "error",
        message: "Keep this tab open while your messages are being saved.",
      });
      expect(
        await scheduleStaleChunkReload({
          reload,
          preloadError: new TypeError("Failed to fetch dynamically imported module"),
        }),
      ).toBe(false);
      expect(
        await scheduleStaleChunkReload({ reload, buildId: "replacement-build", reloadOnce: true }),
      ).toBe(false);
      expect(probe).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
      if (outcome === "explicit cancellation") {
        owner.admissions.cancelRequests(replacement, { sessionKey: host.sessionKey });
        expect(canReloadControlUiDocument()).toBe(true);
      } else if (outcome.startsWith("unverified")) {
        replacement.chatMessage = "Newer draft";
        recover = interruptQueueReadback(
          host,
          "Waiting follow-up",
          outcome === "unverified then missing",
        );
      } else if (outcome === "failed") {
        const save = sessionStorage.setItem.bind(sessionStorage);
        vi.spyOn(sessionStorage, "setItem").mockImplementation((key, value) => {
          if (value.includes('"text":"Waiting follow-up"')) {
            throw new DOMException("Quota exceeded", "QuotaExceededError");
          }
          save(key, value);
        });
      }
    } finally {
      release.resolve();
      await Promise.all([first, second]);
    }
    expect(await second).toBe(outcome === "durable");
    if (recover) {
      expect(canReloadControlUiDocument()).toBe(false);
      recover();
      owner.syncHost(replacement);
      expect(replacement.chatMessage).toBe("Newer draft");
    }
    if (outcome === "failed" || outcome === "unverified then missing") {
      expect(canReloadControlUiDocument()).toBe(false);
      const row = replacement.chatQueue.find((item) => item.text === "Waiting follow-up");
      expect(row?.sendState).toBe("failed");
      expect(removeQueuedMessage(replacement, row!.id, { discard: true })).toBe("removed");
    }
    expect(canReloadControlUiDocument()).toBe(true);
    expect(host.request).not.toHaveBeenCalled();
  },
);
