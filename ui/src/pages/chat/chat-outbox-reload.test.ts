import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { canReloadControlUiDocument } from "../../app/document-reload-guard.ts";
import {
  retryStaleChunkReloadWhenReachable,
  scheduleStaleChunkReload,
} from "../../app/stale-chunk-reload.ts";
import * as storedPayload from "../../lib/chat/outbox-payload-store.runtime.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { storageTargetForComposer } from "../../lib/chat/outbox-store.ts";
import { showToast } from "../../lib/toast.ts";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../../test-helpers/application-context-fixtures.ts";
import { createSessionsListResult } from "../../test-helpers/chat-model.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import {
  gatewayHelloForMethods,
  sessionMutationGatewayHello,
} from "../../test-helpers/gateway-methods.ts";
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
import { noteRecoveryPane } from "./chat-outbox-scopes.ts";
import { removeQueuedMessage } from "./chat-queue.ts";
import {
  resumeChatQueue,
  resumeStoredChatOutboxes,
  retryQueuedChatMessage,
} from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { reviewPrivateComposerDraft } from "./components/private-composer-recovery-dialog.tsx";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { beginQueuedMessageEdit, cancelQueuedMessageEdit } from "./queued-message-edit.ts";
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
      "Keep this tab open. Switch back to the original account to review your message. If a save is pending, reopen the original conversation.",
  });
  original?.onAction?.();
  await vi.dynamicImportSettled();
  expect(review).toHaveBeenCalledTimes(previous);
  expect(owner.hasVolatile(host, row.id)).toBe(true);
  events.publish({ ...events.gateway.snapshot, client: null, phase: "offline" });
  expect(warning()).toEqual({
    severity: "error",
    message:
      "Keep this tab open. Reconnect to the original account to review your message. If a save is pending, reopen the original conversation.",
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

function failedRetryFixture() {
  const host = makeChatHost({ sessionKey: "agent:main:report", requestHandlers: {} });
  const { gateway, publish } = createApplicationGateway(
    createApplicationGatewaySnapshot({
      client: host.client,
      hello: host.hello,
      phase: "connected",
    }),
  );
  host.settings.gatewayUrl = gateway.connection.gatewayUrl;
  host.outboxRecovery = { gateway, retainedAttachmentIds: () => new Set() };
  const owner = chatOutboxOwner(host);
  const detach = owner.subscribe(host);
  onTestFinished(detach);
  const scope = { sessionKey: host.sessionKey, agentId: "main" };
  const failed = owner.keep(
    host,
    scope,
    {
      id: "unsent",
      text: "Original",
      createdAt: 1,
      sendRunId: "unsent-run",
      sendState: "failed",
    },
    true,
    { draftText: "Original", attachments: [] },
  );
  return { host, owner, scope, failed, detach, gateway, publish };
}

it.each([
  "original connection",
  "another Retry",
  "reconnected",
  "reconnected Retry",
  "replacement pane",
] as const)("verifies a Retry save after losing write access: %s", async (scenario) => {
  const { host, owner, failed, gateway, publish, detach, scope } = failedRetryFixture();
  const recover = interruptQueueReadback(host, failed.text);
  await retryQueuedChatMessage(host, failed.id, { source: "user" });
  expect(canReloadControlUiDocument()).toBe(false);
  if (scenario !== "original connection" && scenario !== "another Retry") {
    host.connectionEpoch += 1;
  }
  const pane =
    scenario === "replacement pane"
      ? makeChatHost({
          client: createTestGatewayClient(host.request),
          settings: host.settings,
          outboxRecovery: host.outboxRecovery,
          sessionKey: scope.sessionKey,
        })
      : host;
  if (pane !== host) {
    detach();
    expect(chatOutboxOwner(pane)).toBe(owner);
    onTestFinished(owner.subscribe(pane));
    noteRecoveryPane(pane, owner);
  }
  const access = (permission: string) => {
    pane.hello = sessionMutationGatewayHello([permission]);
    publish({ ...gateway.snapshot, client: pane.client, hello: pane.hello });
  };
  onTestFinished(() => {
    access("operator.write");
    owner.syncHost(pane);
    removeQueuedMessage(pane, failed.id, { discard: true });
  });
  access("operator.read");
  owner.syncHost(pane);
  expect(canReloadControlUiDocument()).toBe(false);
  expect(owner.failedDraft(failed.id)?.draftText).toBe(failed.text);
  expect(owner.admissions.pending(failed.id)).toBeDefined();
  recover();
  const key = storageTargetForComposer(pane).key;
  const stored = sessionStorage.getItem(key);
  expect(stored).not.toBeNull();
  const write = vi.spyOn(sessionStorage, "setItem");
  if (scenario === "another Retry" || scenario === "reconnected Retry") {
    await retryQueuedChatMessage(pane, failed.id, { source: "user" });
  } else {
    owner.syncHost(pane);
  }
  expect(canReloadControlUiDocument()).toBe(true);
  expect(owner.admissions.pending(failed.id)).toBeUndefined();
  expect(owner.failedDraft(failed.id)).toBeUndefined();
  expect(pane.chatQueue).toMatchObject([
    { id: failed.id, text: failed.text, sendRunId: failed.sendRunId, sendState: "failed" },
  ]);
  expect(sessionStorage.getItem(key)).toBe(stored);
  expect(write).not.toHaveBeenCalled();
  expect(host.request).not.toHaveBeenCalled();
  expect(removeQueuedMessage(pane, failed.id, { discard: true })).toBe("removed");
  expect(listStoredChatOutboxes(pane)).toEqual([]);
  expect(pane.chatQueue).toEqual([]);
  expect(host.request).not.toHaveBeenCalled();
});

it.each([
  "foreign owner",
  "retired recovery",
  "wrong conversation",
  "inactive client",
  "unready account",
  "paused work",
  "missing hello",
  "blocked participation",
  "detached pane",
] as const)("keeps local Retry verification fenced for a %s", async (boundary) => {
  const { host, owner, failed, gateway, publish, detach, scope } = failedRetryFixture();
  const client = host.client!;
  const recover = interruptQueueReadback(host, failed.text);
  await retryQueuedChatMessage(host, failed.id, { source: "user" });
  host.connectionEpoch += 1;
  host.hello = sessionMutationGatewayHello(["operator.read"]);
  publish({ ...gateway.snapshot, hello: host.hello });
  const key = storageTargetForComposer(host).key;
  onTestFinished(() => {
    vi.restoreAllMocks();
    host.sessionKey = scope.sessionKey;
    host.sessionsResult = null;
    host.gatewayWorkPaused = false;
    host.hello = sessionMutationGatewayHello();
    publish({ ...gateway.snapshot, client, hello: host.hello });
    const release = owner.subscribe(host);
    noteRecoveryPane(host, owner);
    owner.syncHost(host);
    removeQueuedMessage(host, failed.id, { discard: true });
    release();
  });
  if (boundary === "foreign owner") {
    vi.spyOn(client, "recoveryScope", "get").mockReturnValue("foreign-owner");
  } else if (boundary === "retired recovery") {
    vi.spyOn(client, "offlineRecoveryRetired", "get").mockReturnValue(true);
  } else if (boundary === "wrong conversation") {
    host.sessionKey = "agent:main:other";
  } else if (boundary === "inactive client") {
    publish({ ...gateway.snapshot, client: createTestGatewayClient(host.request) });
  } else if (boundary === "unready account") {
    vi.spyOn(client, "recoveryScopeReady", "get").mockReturnValue(false);
  } else if (boundary === "paused work") {
    host.gatewayWorkPaused = true;
  } else if (boundary === "missing hello") {
    host.hello = null;
    publish({ ...gateway.snapshot, hello: host.hello });
  } else if (boundary === "blocked participation") {
    host.sessionsResult = {
      ...createSessionsListResult(),
      count: 1,
      sessions: [
        { key: scope.sessionKey, kind: "direct", sharingRole: "viewer", invitedAccess: "read" },
      ],
    };
  } else {
    detach();
  }
  recover();
  const stored = sessionStorage.getItem(key);
  expect(owner.admissions.verifyForMutation(failed.id)).toBe("unverified");
  expect(owner.admissions.pending(failed.id)).toBeDefined();
  expect(owner.failedDraft(failed.id)?.draftText).toBe(failed.text);
  expect(canReloadControlUiDocument()).toBe(false);
  expect(sessionStorage.getItem(key)).toBe(stored);
  expect(host.request).not.toHaveBeenCalled();
});

it("protects an unverified Retry and offers Review only for confirmed local input", async () => {
  const { host, owner, scope, failed } = failedRetryFixture();
  expect(canReloadControlUiDocument(true)).toBe(false);
  const original = vi.mocked(showToast).mock.lastCall?.[0];
  expect(original?.actionLabel).toBe("Review pending input");
  const recover = interruptQueueReadback(host, failed.text, true);
  await retryQueuedChatMessage(host, failed.id, { source: "user" });
  expect(canReloadControlUiDocument(true)).toBe(false);
  const reload = vi.fn();
  const probe = vi.fn(async () => new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", probe);
  expect(await scheduleStaleChunkReload({ reload })).toBe(false);
  expect(reload).not.toHaveBeenCalled();
  expect(probe).not.toHaveBeenCalled();
  expect(vi.mocked(showToast).mock.lastCall?.[0]).toEqual({
    severity: "error",
    message:
      "Keep this tab open while your messages are being saved. If you left the chat, reopen the original conversation.",
  });
  const sibling = owner.keep(host, scope, { id: "other", text: "Other", createdAt: 2 }, true);
  const review = vi.mocked(reviewPrivateComposerDraft);
  const previous = review.mock.calls.length;
  original?.onAction?.();
  await vi.dynamicImportSettled();
  expect(review).toHaveBeenCalledTimes(previous);
  expect(canReloadControlUiDocument(true)).toBe(false);
  review.mockResolvedValueOnce(false);
  vi.mocked(showToast).mock.lastCall?.[0].onAction?.();
  await vi.dynamicImportSettled();
  expect(review.mock.lastCall?.[0].text).toBe(sibling.text);
  expect(removeQueuedMessage(host, sibling.id, { discard: true })).toBe("removed");
  expect(canReloadControlUiDocument()).toBe(false);
  recover();
  owner.syncHost(host);
  expect(canReloadControlUiDocument(true)).toBe(false);
  expect(vi.mocked(showToast).mock.lastCall?.[0].actionLabel).toBe("Review pending input");
  expect(removeQueuedMessage(host, failed.id, { discard: true })).toBe("removed");
  expect(canReloadControlUiDocument()).toBe(true);
  expect(host.request).not.toHaveBeenCalled();
});

it("directs an unverified Retry back to the original conversation after its pane closes", async () => {
  const { host, owner, failed, detach } = failedRetryFixture();
  const recover = interruptQueueReadback(host, failed.text, true);
  await retryQueuedChatMessage(host, failed.id, { source: "user" });
  detach();
  recover();
  const open = async (sessionKey: string) => {
    const pane = makeChatHost({
      client: host.client,
      settings: host.settings,
      outboxRecovery: host.outboxRecovery,
      sessionKey,
    });
    expect(chatOutboxOwner(pane)).toBe(owner);
    onTestFinished(owner.subscribe(pane));
    await resumeStoredChatOutboxes(pane);
    return pane;
  };
  const other = await open("agent:main:other");
  expect(other.chatQueue).toEqual([]);
  expect(canReloadControlUiDocument(true)).toBe(false);
  expect(vi.mocked(showToast).mock.lastCall?.[0]).toEqual({
    severity: "error",
    message:
      "Keep this tab open while your messages are being saved. If you left the chat, reopen the original conversation.",
  });
  const reopened = await open(host.sessionKey);
  expect(reopened.chatQueue).toMatchObject([{ id: failed.id, sendState: "failed" }]);
  expect(canReloadControlUiDocument(true)).toBe(false);
  expect(vi.mocked(showToast).mock.lastCall?.[0].actionLabel).toBe("Review pending input");
  expect(removeQueuedMessage(reopened, failed.id, { discard: true })).toBe("removed");
  expect(canReloadControlUiDocument()).toBe(true);
  expect(host.request).not.toHaveBeenCalled();
});

it("directs a waiting save back to its account without exposing Review", async () => {
  const host = makeChatHost({
    chatMessage: "Private report",
    chatAttachments: [createStagedAttachment("pending-report")],
    chatRunId: "active-run",
    hasPendingInitialTurn: () => true,
    requestHandlers: {},
  });
  const client = host.client!;
  const account = vi.spyOn(client, "recoveryScope", "get").mockReturnValue("report-owner");
  const events = createApplicationGateway(
    createApplicationGatewaySnapshot({ client, hello: host.hello, phase: "connected" }),
  );
  host.settings.gatewayUrl = events.gateway.connection.gatewayUrl;
  host.outboxRecovery = { gateway: events.gateway, retainedAttachmentIds: () => new Set() };
  const owner = chatOutboxOwner(host);
  onTestFinished(owner.subscribe(host));
  const recover = interruptQueueReadback(host, host.chatMessage);
  expect(await handleSendChat(host)).toBe(false);
  const warning = () => {
    vi.mocked(showToast).mockClear();
    expect(canReloadControlUiDocument(true)).toBe(false);
    return vi.mocked(showToast).mock.lastCall?.[0];
  };
  const waiting = {
    severity: "error",
    message:
      "Keep this tab open while your messages are being saved. If you left the chat, reopen the original conversation.",
  };
  expect(warning()).toEqual(waiting);
  account.mockReturnValue("other-account");
  events.publish({ ...events.gateway.snapshot });
  const other = chatOutboxOwner(host);
  expect(host.chatQueue).toEqual([]);
  expect(warning()).toEqual({
    severity: "error",
    message:
      "Keep this tab open. Switch back to the original account to review your message. If a save is pending, reopen the original conversation.",
  });
  const sibling = other.keep(
    host,
    { sessionKey: host.sessionKey },
    { id: "other-input", text: "Other account notes", createdAt: 1 },
    true,
  );
  expect(warning()?.onAction).toBeUndefined();
  events.publish({ ...events.gateway.snapshot, client: null, phase: "offline" });
  expect(warning()).toEqual({
    severity: "error",
    message:
      "Keep this tab open. Reconnect to the original account to review your message. If a save is pending, reopen the original conversation.",
  });
  account.mockReturnValue("report-owner");
  events.publish({ ...events.gateway.snapshot, client, phase: "connected" });
  expect(chatOutboxOwner(host)).toBe(owner);
  expect(warning()).toEqual(waiting);
  recover();
  owner.syncHost(host);
  expect(host.chatQueue).toMatchObject([{ text: "Private report" }]);
  expect(warning()?.onAction).toBeUndefined();
  account.mockReturnValue("other-account");
  events.publish({ ...events.gateway.snapshot });
  expect(chatOutboxOwner(host)).toBe(other);
  expect(warning()?.actionLabel).toBe("Review pending input");
  expect(removeQueuedMessage(host, sibling.id, { discard: true })).toBe("removed");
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

it.each(["Resume", "Discard"] as const)(
  "holds automatic reload after Stop during a PDF save until %s, even without a pane",
  async (action) => {
    const send = vi.fn();
    const host = makeChatHost({
      chatMessage: "Paused report",
      chatAttachments: [createStagedAttachment("paused-report")],
      chatRunId: "active-run",
      chatFollowUpMode: "queue",
      requestHandlers: { "sessions.abort": { status: "aborted" }, "chat.send": send },
    });
    const detach = chatOutboxOwner(host).subscribe(host);
    onTestFinished(detach);
    const saving = handleSendChat(host);
    expect(listStoredChatOutboxes(host)).toEqual([]);
    await handleAbortChat(host, { scope: "session", preserveDraft: true });
    expect(await saving).toBe(true);
    const paused = listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
    expect(paused).toMatchObject([{ text: "Paused report", sendAttempts: 0 }]);
    onTestFinished(() => {
      removeQueuedMessage(host, paused[0]!.id, { discard: true });
    });
    detach();
    await Promise.resolve();
    const reload = vi.fn();
    expect(canReloadControlUiDocument(true)).toBe(false);
    expect(vi.mocked(showToast).mock.lastCall?.[0]).toEqual({
      severity: "error",
      message: "Reopen the conversation and choose Resume or Clear paused before reloading.",
    });
    expect(await scheduleStaleChunkReload({ reload, reloadOnce: true })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    host.connected = false;
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    if (action === "Resume") {
      resumeChatQueue(host);
    } else {
      expect(removeQueuedMessage(host, paused[0]!.id, { discard: true })).toBe("removed");
    }
    expect(canReloadControlUiDocument()).toBe(true);
    expect(send).not.toHaveBeenCalled();
  },
);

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
        message:
          "Keep this tab open while your messages are being saved. If you left the chat, reopen the original conversation.",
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

it.each([
  ["reconnect", "operator.read", ["chat.history"]],
  ["reconnect", "operator.write", []],
  ["replacement pane", "operator.read", []],
  ["replacement pane", "operator.write", ["chat.history"]],
] as const)(
  "settles local Retry with partial methods after %s (%s)",
  async (transition, permission, methods) => {
    const { host, owner, failed, gateway, publish, detach, scope } = failedRetryFixture();
    const recover = interruptQueueReadback(host, failed.text);
    await retryQueuedChatMessage(host, failed.id, { source: "user" });
    expect(owner.admissions.pending(failed.id)).toBeDefined();
    expect(canReloadControlUiDocument()).toBe(false);
    host.connectionEpoch += 1;
    host.chatMessage = "Unrelated draft";
    const pane =
      transition === "replacement pane"
        ? makeChatHost({
            client: createTestGatewayClient(host.request),
            settings: host.settings,
            outboxRecovery: host.outboxRecovery,
            sessionKey: scope.sessionKey,
            chatMessage: "Unrelated draft",
          })
        : host;
    if (pane !== host) {
      detach();
      expect(chatOutboxOwner(pane)).toBe(owner);
      onTestFinished(owner.subscribe(pane));
      noteRecoveryPane(pane, owner);
    }
    onTestFinished(() => {
      recover();
      pane.hello = sessionMutationGatewayHello();
      publish({ ...gateway.snapshot, client: pane.client, hello: pane.hello });
      owner.syncHost(pane);
      removeQueuedMessage(pane, failed.id, { discard: true });
    });
    pane.hello = null;
    publish({ ...gateway.snapshot, client: pane.client, hello: null });
    recover();
    const key = storageTargetForComposer(pane).key;
    const stored = sessionStorage.getItem(key);
    expect(stored).not.toBeNull();
    const write = vi.spyOn(sessionStorage, "setItem");
    owner.syncHost(pane);
    expect(owner.admissions.pending(failed.id)).toBeDefined();
    expect(canReloadControlUiDocument()).toBe(false);
    expect(host.request).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    pane.hello = gatewayHelloForMethods(methods, [permission]);
    publish({ ...gateway.snapshot, hello: pane.hello });
    owner.syncHost(pane);
    expect(owner.admissions.pending(failed.id)).toBeUndefined();
    expect(owner.admissions.hasWaitingInput).toBe(false);
    expect(owner.failedDraft(failed.id)).toBeUndefined();
    expect(canReloadControlUiDocument()).toBe(true);
    expect(pane.chatQueue).toMatchObject([
      { id: failed.id, text: failed.text, sendRunId: failed.sendRunId, sendState: "failed" },
    ]);
    expect(sessionStorage.getItem(key)).toBe(stored);
    expect(pane.chatMessage).toBe("Unrelated draft");
    expect(host.request).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    if (permission === "operator.read") {
      await retryQueuedChatMessage(pane, failed.id, { source: "user" });
      expect(host.request).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(sessionStorage.getItem(key)).toBe(stored);
    }
    expect(removeQueuedMessage(pane, failed.id, { discard: true })).toBe("removed");
    expect(listStoredChatOutboxes(pane)).toEqual([]);
    expect(pane.chatQueue).toEqual([]);
    expect(host.request).not.toHaveBeenCalled();
  },
);
