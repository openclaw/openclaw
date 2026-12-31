import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { canReloadControlUiDocument } from "../../app/document-reload-guard.ts";
import { retryStaleChunkReloadWhenReachable } from "../../app/stale-chunk-reload.ts";
import * as payload from "../../lib/chat/outbox-payload-read.runtime.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import {
  captureChatOutboxAdmission,
  readStoredOutboxStore,
  storageTargetForComposer,
  storedChatOutboxScopeKey,
  writeStoredOutboxStore,
} from "../../lib/chat/outbox-store.ts";
import { showToast } from "../../lib/toast.ts";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../../test-helpers/application-context-fixtures.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { getChatAttachmentDataUrl } from "./attachment-payload-store.ts";
import { createStagedAttachment } from "./chat-delivery-attachments.test-support.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { readParkedChatQueueRows } from "./chat-queue-parked.ts";
import { setChatQueuePaused } from "./chat-queue-pause.ts";
import { removeQueuedMessage } from "./chat-queue.ts";
import { clearChatQueue } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { reviewPrivateComposerDraft } from "./components/private-composer-recovery-dialog.tsx";
import { updateStoredChatComposerQueueItems } from "./composer-queue-persistence.ts";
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

async function stoppedUpload() {
  const send = vi.fn();
  const host = makeChatHost({
    sessionKey: "agent:main:reports",
    chatMessage: "Review the brief",
    chatAttachments: [createStagedAttachment("paused-brief")],
    chatRunId: "active-run",
    chatFollowUpMode: "queue",
    requestHandlers: { "sessions.abort": { status: "aborted" }, "chat.send": send },
  });
  const client = host.client!;
  const events = createApplicationGateway(
    createApplicationGatewaySnapshot({
      client,
      sessionKey: host.sessionKey,
      phase: "connected",
      selfUser: { id: "review-owner", identity: { type: "profile", id: "review-owner" } },
    }),
  );
  host.settings.gatewayUrl = events.gateway.connection.gatewayUrl;
  host.outboxRecovery = { gateway: events.gateway, retainedAttachmentIds: () => new Set() };
  const owner = chatOutboxOwner(host);
  const detach = owner.subscribe(host);
  onTestFinished(detach);
  const review = vi.mocked(reviewPrivateComposerDraft).mockReset();
  const reload = vi.mocked(retryStaleChunkReloadWhenReachable).mockClear();
  const saving = handleSendChat(host);
  expect(listStoredChatOutboxes(host)).toEqual([]);
  await handleAbortChat(host, { scope: "session", preserveDraft: true });
  expect(await saving).toBe(true);
  const rows = () => listStoredChatOutboxes(host).flatMap((outbox) => outbox.queue);
  const item = rows()[0]!;
  expect(item).toMatchObject({ text: "Review the brief", sendAttempts: 0 });
  expect(item.attachmentPayload?.key).toBeTruthy();
  onTestFinished(() => {
    removeQueuedMessage(host, item.id, { discard: true });
  });
  detach();
  host.connected = false;
  events.publish({ ...events.gateway.snapshot, phase: "reload-required", hello: null });
  const warning = () => {
    vi.mocked(showToast).mockClear();
    expect(canReloadControlUiDocument(true)).toBe(false);
    return vi.mocked(showToast).mock.lastCall?.[0];
  };
  const open = async () => {
    const notice = warning();
    expect(notice).toMatchObject({
      severity: "error",
      message: "Review your paused message before reloading OpenClaw.",
      actionLabel: "Review pending input",
    });
    const confirmation = createDeferred<boolean>();
    review.mockReturnValueOnce(confirmation.promise);
    const previous = review.mock.calls.length;
    notice?.onAction?.();
    await vi.waitFor(() => expect(review).toHaveBeenCalledTimes(previous + 1));
    const draft = review.mock.lastCall![0];
    expect(draft.text).toBe("Review the brief");
    expect(draft.labels?.title).toBe("Paused message");
    expect(draft.labels?.description).toContain(`in ${host.sessionKey} (main).`);
    expect(draft.attachments).toMatchObject([
      { fileName: "brief.pdf", mimeType: "application/pdf" },
    ]);
    expect(getChatAttachmentDataUrl(draft.attachments[0]!)).toBe(
      "data:application/pdf;base64,JVBERi0xLjQK",
    );
    const finish = async (confirm: boolean) => {
      confirmation.resolve(confirm);
      await vi.dynamicImportSettled();
    };
    return { draft, finish };
  };
  return { host, client, events, send, item, rows, warning, open, review, reload, owner };
}

function addPausedSibling(
  fixture: Awaited<ReturnType<typeof stoppedUpload>>,
  sessionKey = fixture.host.sessionKey,
) {
  const { host, owner, item, rows } = fixture;
  const sibling = {
    id: "paused-sibling",
    text: "Check the appendix",
    createdAt: item.createdAt + 1,
    sendRunId: "appendix-run",
    sendAttempts: 0,
    sendState: "waiting-idle" as const,
  };
  const admission = captureChatOutboxAdmission(host, sessionKey);
  expect(owner.admit(host, admission, sibling)).toBe("admitted");
  onTestFinished(() => {
    removeQueuedMessage(host, sibling.id, { discard: true });
  });
  const storedSibling = rows().find((row) => row.id === sibling.id)!;
  setChatQueuePaused({ ...host, sessionKey, chatQueue: [storedSibling] }, true);
  return sibling;
}

it("keeps the stopped PDF after pane retirement until explicit discard through update recovery", async () => {
  const { open, owner, send, rows, item, reload } = await stoppedUpload();
  const keep = await open();
  await keep.finish(false);
  expect(rows()).toEqual([item]);
  expect(reload).not.toHaveBeenCalled();
  const discard = await open();
  expect(discard.draft.isCurrent()).toBe(true);
  await discard.finish(true);
  expect(rows()).toEqual([]);
  expect(owner.admissions.hasWaitingInput).toBe(false);
  expect(canReloadControlUiDocument()).toBe(true);
  expect(reload).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});

it.each(["same", "other"] as const)(
  "discards only the reviewed row and leaves the %s conversation’s parked message protected",
  async (conversation) => {
    const fixture = await stoppedUpload();
    const { host, rows, open, warning, review, reload, send } = fixture;
    const siblingSession = conversation === "same" ? host.sessionKey : "agent:main:appendix";
    const sibling = addPausedSibling(fixture, siblingSession);
    const first = await open();
    await first.finish(true);
    expect(rows()).toMatchObject([sibling]);
    expect(canReloadControlUiDocument()).toBe(false);
    expect(reload).toHaveBeenCalledOnce();
    review.mockResolvedValueOnce(false);
    warning()?.onAction?.();
    await vi.waitFor(() => expect(review).toHaveBeenCalledTimes(2));
    expect(review.mock.lastCall?.[0]).toMatchObject({ text: sibling.text, attachments: [] });
    expect(review.mock.lastCall?.[0].labels?.description).toContain(`in ${siblingSession} (main).`);
    await vi.dynamicImportSettled();
    expect(rows()).toMatchObject([sibling]);
    expect(send).not.toHaveBeenCalled();
  },
);

it("keeps a parked upload when its bytes cannot be read, then offers a fresh review", async () => {
  const { item, rows, warning, open, review, reload, send } = await stoppedUpload();
  vi.spyOn(payload, "readOutboxPayload").mockResolvedValueOnce({
    status: "failed",
    reason: "unavailable",
  });
  warning()?.onAction?.();
  await vi.waitFor(() =>
    expect(showToast).toHaveBeenLastCalledWith({
      severity: "error",
      message:
        "Couldn’t open the pending input. It’s saved in this tab. Try Review pending input again.",
    }),
  );
  expect(review).not.toHaveBeenCalled();
  expect(rows()).toEqual([item]);
  expect(canReloadControlUiDocument()).toBe(false);
  expect(reload).not.toHaveBeenCalled();
  const retry = await open();
  await retry.finish(false);
  expect(send).not.toHaveBeenCalled();
});

it.each([
  "account",
  "retired account",
  "identity",
  "client",
  "generation",
  "session",
  "destination",
  "reconnect",
  "save",
] as const)(
  "rejects a stale discard when the %s changes while the dialog is open",
  async (change) => {
    const { host, client, events, open, rows, item, warning, reload, send, owner } =
      await stoppedUpload();
    const { draft, finish } = await open();
    const snapshot = events.gateway.snapshot;
    if (change === "account") {
      const account = vi.spyOn(client, "recoveryScope", "get").mockReturnValue("other-account");
      events.publish({ ...snapshot });
      expect(warning()?.onAction).toBeUndefined();
      account.mockRestore();
    } else if (change === "retired account") {
      const retired = vi.spyOn(client, "offlineRecoveryRetired", "get").mockReturnValue(true);
      events.publish({ ...snapshot });
      expect(warning()?.onAction).toBeUndefined();
      retired.mockRestore();
    } else if (change === "identity") {
      events.publish({
        ...snapshot,
        selfUser: { id: "review-owner", identity: { type: "profile", id: "other-profile" } },
      });
    } else if (change === "generation") {
      vi.spyOn(client, "connectionGeneration", "get").mockReturnValue(
        client.connectionGeneration + 1,
      );
      events.publish({ ...snapshot });
    } else if (change === "client") {
      events.publish({ ...snapshot, client: null });
      expect(warning()?.onAction).toBeUndefined();
    } else if (change === "session") {
      events.publish({ ...snapshot, sessionKey: "agent:main:other" });
    } else if (change === "destination") {
      expect(
        updateStoredChatComposerQueueItems(
          host,
          item.sessionKey!,
          [{ expected: item, next: { ...item, sessionId: "replacement-session" } }],
          item.agentId,
        ),
      ).toBe("committed");
    } else if (change === "reconnect") {
      events.publish({ ...snapshot, phase: "reconnecting" });
      expect(warning()?.onAction).toBeUndefined();
    } else {
      const reservation = owner.admissions.track(
        { sessionKey: host.sessionKey, agentId: "main" },
        "next",
      );
      reservation.parkable = true;
      onTestFinished(reservation.release);
      events.publish({ ...snapshot });
      expect(warning()?.onAction).toBeUndefined();
      reservation.release();
    }
    expect(draft.signal.aborted).toBe(true);
    expect(draft.isCurrent()).toBe(false);
    await finish(true);
    expect(rows()).toMatchObject([{ id: item.id, sendRunId: item.sendRunId, sendAttempts: 0 }]);
    expect(canReloadControlUiDocument()).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  },
);

it("does not discard a parked row while a submission still owns it", async () => {
  const { host, owner, item, rows, warning, review, open, reload, send } = await stoppedUpload();
  const submission = owner.beginSubmission(host, item.id, { inline: false, isCurrent: () => true });
  expect(submission).toBeDefined();
  onTestFinished(() => submission?.release());
  warning()?.onAction?.();
  await vi.dynamicImportSettled();
  expect(review).not.toHaveBeenCalled();
  expect(rows()).toEqual([item]);
  expect(canReloadControlUiDocument()).toBe(false);
  expect(reload).not.toHaveBeenCalled();
  submission!.release();
  const recovered = await open();
  await recovered.finish(false);
  expect(rows()).toEqual([item]);
  expect(send).not.toHaveBeenCalled();
});

it("does not open a recovered PDF after its owner changes during the read", async () => {
  const { client, events, item, rows, warning, review, reload, send } = await stoppedUpload();
  const entered = createDeferred();
  const ready = createDeferred();
  onTestFinished(() => ready.resolve());
  const original = payload.readOutboxPayload;
  vi.spyOn(payload, "readOutboxPayload").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await ready.promise;
    return original(...args);
  });
  warning()?.onAction?.();
  await entered.promise;
  const account = vi.spyOn(client, "recoveryScope", "get").mockReturnValue("other-account");
  events.publish({ ...events.gateway.snapshot });
  ready.resolve();
  await vi.dynamicImportSettled();
  expect(review).not.toHaveBeenCalled();
  expect(reload).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  account.mockRestore();
  expect(rows()).toEqual([item]);
  expect(canReloadControlUiDocument()).toBe(false);
});

it("does not expose the PDF through a stale action after an owner switch", async () => {
  const { client, events, warning, review, reload, send } = await stoppedUpload();
  const action = warning()?.onAction;
  expect(action).toBeTypeOf("function");
  const account = vi.spyOn(client, "recoveryScope", "get").mockReturnValue("other-account");
  events.publish({ ...events.gateway.snapshot });
  action?.();
  await vi.dynamicImportSettled();
  expect(review).not.toHaveBeenCalled();
  expect(warning()?.onAction).toBeUndefined();
  expect(reload).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  account.mockRestore();
});

it("settles only the confirmed uncertain discard before offering a sibling’s fresh review", async () => {
  const fixture = await stoppedUpload();
  const { host, rows, open, warning, review, reload, send } = fixture;
  const sibling = addPausedSibling(fixture);
  const { finish } = await open();
  const key = storageTargetForComposer(host).key;
  const read = sessionStorage.getItem.bind(sessionStorage);
  const write = sessionStorage.setItem.bind(sessionStorage);
  let writes = 0;
  vi.spyOn(sessionStorage, "setItem").mockImplementation((name, value) => {
    write(name, value);
    if (name === key) {
      writes += 1;
    }
  });
  const get = vi.spyOn(sessionStorage, "getItem").mockImplementation((name) => {
    if (name === key && writes) {
      throw new Error("Readback blocked");
    }
    return read(name);
  });
  await finish(true);
  expect(writes).toBe(1);
  expect(reload).not.toHaveBeenCalled();
  expect(canReloadControlUiDocument()).toBe(false);
  get.mockRestore();
  warning()?.onAction?.();
  await vi.dynamicImportSettled();
  expect(writes).toBe(1);
  expect(review).toHaveBeenCalledOnce();
  expect(reload).toHaveBeenCalledOnce();
  expect(rows()).toMatchObject([sibling]);
  expect(canReloadControlUiDocument()).toBe(false);
  review.mockResolvedValueOnce(false);
  warning()?.onAction?.();
  await vi.waitFor(() => expect(review).toHaveBeenCalledTimes(2));
  expect(review.mock.lastCall?.[0].text).toBe(sibling.text);
  await vi.dynamicImportSettled();
  expect(rows()).toMatchObject([sibling]);
  expect(writes).toBe(1);
  expect(send).not.toHaveBeenCalled();
});

it.each(["refused", "unverified"] as const)(
  "recovers a %s browser discard without losing the pause or repeating the write",
  async (outcome) => {
    const { host, item, rows, open, warning, review, reload, send } = await stoppedUpload();
    const { finish } = await open();
    const key = storageTargetForComposer(host).key;
    const read = sessionStorage.getItem.bind(sessionStorage);
    const write = sessionStorage.setItem.bind(sessionStorage);
    const remove = sessionStorage.removeItem.bind(sessionStorage);
    let writes = 0;
    const commit = (name: string, effect: () => void) => {
      if (name === key) {
        writes += 1;
        if (outcome === "refused") {
          throw new Error("Storage blocked");
        }
      }
      effect();
    };
    const set = vi
      .spyOn(sessionStorage, "setItem")
      .mockImplementation((name, value) => commit(name, () => write(name, value)));
    const del = vi
      .spyOn(sessionStorage, "removeItem")
      .mockImplementation((name) => commit(name, () => remove(name)));
    const get = vi.spyOn(sessionStorage, "getItem").mockImplementation((name) => {
      if (name === key && writes && outcome === "unverified") {
        throw new Error("Readback blocked");
      }
      return read(name);
    });
    await finish(true);
    expect(writes).toBe(1);
    expect(reload).not.toHaveBeenCalled();
    expect(canReloadControlUiDocument()).toBe(false);
    get.mockRestore();
    if (outcome === "refused") {
      set.mockRestore();
      del.mockRestore();
      expect(rows()).toEqual([item]);
      const retry = await open();
      await retry.finish(true);
      expect(review).toHaveBeenCalledTimes(2);
    } else {
      warning()?.onAction?.();
      await vi.dynamicImportSettled();
      expect(writes).toBe(1);
      expect(review).toHaveBeenCalledOnce();
    }
    expect(reload).toHaveBeenCalledOnce();
    expect(rows()).toEqual([]);
    expect(canReloadControlUiDocument()).toBe(true);
    expect(send).not.toHaveBeenCalled();
  },
);

function holdPausedRemovalReadback(
  host: Awaited<ReturnType<typeof stoppedUpload>>["host"],
  id: string,
  refused = false,
) {
  const key = storageTargetForComposer(host).key;
  const read = sessionStorage.getItem.bind(sessionStorage);
  const write = sessionStorage.setItem.bind(sessionStorage);
  const remove = sessionStorage.removeItem.bind(sessionStorage);
  let writes = 0;
  const commit = (name: string, effect: () => void) => {
    if (name === key) {
      writes += 1;
      if (refused) {
        throw new Error("Storage refused removal");
      }
    }
    effect();
  };
  const set = vi
    .spyOn(sessionStorage, "setItem")
    .mockImplementation((name, value) => commit(name, () => write(name, value)));
  const del = vi
    .spyOn(sessionStorage, "removeItem")
    .mockImplementation((name) => commit(name, () => remove(name)));
  const get = vi.spyOn(sessionStorage, "getItem").mockImplementation((name) => {
    if (name === key && writes && !refused) {
      throw new Error("Removal readback unavailable");
    }
    return read(name);
  });
  onTestFinished(() => {
    get.mockRestore();
    set.mockRestore();
    del.mockRestore();
    const owner = chatOutboxOwner(host);
    owner.syncHost(host);
    removeQueuedMessage(host, id, { discard: true });
    setChatQueuePaused(host, false);
  });
  return { recover: () => get.mockRestore(), writes: () => writes, raw: () => read(key) };
}

it.each([
  ["Clear paused", "after", "attached"],
  ["Clear paused", "before", "detached"],
  ["Discard", "after", "replacement pane"],
  ["Discard", "before", "attached"],
] as const)(
  "settles shelf paused removal from %s with update %s and %s",
  async (entry, update, presentation) => {
    const fixture = await stoppedUpload();
    const { host, client, owner, events, item, warning, review, reload, send } = fixture;
    const scope = { sessionKey: item.sessionKey!, agentId: item.agentId };
    const discarded = vi.fn();
    if (update === "after") {
      host.connected = true;
      events.publish({ ...events.gateway.snapshot, phase: "connected", hello: host.hello });
    }
    if (presentation === "attached") {
      onTestFinished(owner.subscribe(host, discarded));
    }
    const fault = holdPausedRemovalReadback(host, item.id);
    if (entry === "Clear paused") {
      clearChatQueue(host, [item.id]);
    } else {
      expect(removeQueuedMessage(host, item.id, { discard: true })).toBe("rejected");
    }
    expect(fault.writes()).toBe(1);
    expect(fault.raw() ?? "").not.toContain(item.id);
    owner.syncHost(host);
    owner.syncHost(host);
    expect(readParkedChatQueueRows(owner.ownerGatewayKey, scope)?.has(item.id)).toBe(true);
    expect(canReloadControlUiDocument()).toBe(false);
    expect(discarded).not.toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    fault.recover();
    host.connected = false;
    events.publish({ ...events.gateway.snapshot, phase: "reload-required", hello: null });
    let target: Parameters<typeof handleSendChat>[0] = host;
    if (presentation === "replacement pane") {
      client.retireOfflineRecoveryScope();
      target = makeChatHost({
        client: createTestGatewayClient(host.request),
        settings: host.settings,
        sessionKey: host.sessionKey,
        chatMessage: "Keep this newer draft",
        outboxRecovery: host.outboxRecovery,
      });
      events.publish({ ...events.gateway.snapshot, client: target.client });
      expect(chatOutboxOwner(target)).toBe(owner);
      onTestFinished(owner.subscribe(target, discarded));
    } else if (presentation === "detached") {
      const action = warning()?.onAction;
      expect(action).toBeTypeOf("function");
      action?.();
      await vi.dynamicImportSettled();
      expect(reload).toHaveBeenCalledOnce();
      action?.();
      await vi.dynamicImportSettled();
      expect(reload).toHaveBeenCalledOnce();
    } else {
      owner.syncHost(target);
      expect(reload).not.toHaveBeenCalled();
    }
    owner.syncHost(target);
    owner.syncHost(target);
    expect(listStoredChatOutboxes(target)).toEqual([]);
    expect(target.chatQueue).toEqual([]);
    expect(readParkedChatQueueRows(owner.ownerGatewayKey, scope)?.has(item.id)).not.toBe(true);
    expect(canReloadControlUiDocument()).toBe(true);
    expect(removeQueuedMessage(target, item.id, { discard: true })).toBe("absent");
    expect(fault.writes()).toBe(1);
    expect(discarded).toHaveBeenCalledTimes(presentation === "detached" ? 0 : 1);
    if (presentation === "replacement pane") {
      expect(target.chatMessage).toBe("Keep this newer draft");
    }
    expect(review).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  },
);

it.each(["same", "other"] as const)(
  "settles shelf paused removal without selecting the %s conversation sibling",
  async (conversation) => {
    const fixture = await stoppedUpload();
    const { host, owner, item, rows, warning, review, reload, send } = fixture;
    const siblingSession = conversation === "same" ? host.sessionKey : "agent:main:appendix";
    const sibling = addPausedSibling(fixture, siblingSession);
    const fault = holdPausedRemovalReadback(host, item.id);
    clearChatQueue(host, [item.id]);
    expect(fault.writes()).toBe(1);
    expect(canReloadControlUiDocument()).toBe(false);
    fault.recover();
    warning()?.onAction?.();
    await vi.dynamicImportSettled();
    expect(review).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
    expect(rows()).toMatchObject([sibling]);
    expect(
      readParkedChatQueueRows(owner.ownerGatewayKey, {
        sessionKey: siblingSession,
        agentId: item.agentId,
      })?.has(sibling.id),
    ).toBe(true);
    expect(canReloadControlUiDocument()).toBe(false);
    expect(fault.writes()).toBe(1);
    review.mockResolvedValueOnce(false);
    warning()?.onAction?.();
    await vi.dynamicImportSettled();
    expect(review).toHaveBeenCalledOnce();
    expect(review.mock.lastCall?.[0].text).toBe(sibling.text);
    expect(rows()).toMatchObject([sibling]);
    expect(reload).toHaveBeenCalledOnce();
    expect(fault.writes()).toBe(1);
    expect(send).not.toHaveBeenCalled();
  },
);

it.each(["refused", "changed", "moved", "foreign owner"] as const)(
  "keeps shelf paused removal fenced for a %s outcome",
  async (outcome) => {
    const fixture = await stoppedUpload();
    const { host, client, owner, events, item, rows, warning, open, review, reload, send } =
      fixture;
    const scope = { sessionKey: item.sessionKey!, agentId: item.agentId };
    const fault = holdPausedRemovalReadback(host, item.id, outcome === "refused");
    clearChatQueue(host, [item.id]);
    expect(fault.writes()).toBe(1);
    expect(canReloadControlUiDocument()).toBe(false);
    fault.recover();
    if (outcome === "foreign owner") {
      const account = vi.spyOn(client, "recoveryScope", "get").mockReturnValue("other-account");
      try {
        events.publish({ ...events.gateway.snapshot });
        owner.syncHost(host);
        expect(readParkedChatQueueRows(owner.ownerGatewayKey, scope)?.has(item.id)).toBe(true);
        expect(canReloadControlUiDocument()).toBe(false);
        expect(warning()?.onAction).toBeUndefined();
        expect(fault.writes()).toBe(1);
      } finally {
        account.mockRestore();
      }
      events.publish({ ...events.gateway.snapshot });
      owner.syncHost(host);
      expect(rows()).toEqual([]);
      expect(canReloadControlUiDocument()).toBe(true);
      expect(fault.writes()).toBe(1);
    } else if (outcome === "refused") {
      owner.syncHost(host);
      expect(rows()).toEqual([item]);
      expect(readParkedChatQueueRows(owner.ownerGatewayKey, scope)?.has(item.id)).toBe(true);
      const keep = await open();
      await keep.finish(false);
      expect(rows()).toEqual([item]);
      expect(canReloadControlUiDocument()).toBe(false);
      expect(fault.writes()).toBe(1);
    } else {
      const target = storageTargetForComposer(host);
      const store = readStoredOutboxStore(sessionStorage, target);
      const replacementScope =
        outcome === "moved" ? { ...scope, sessionKey: "agent:main:replacement" } : scope;
      const replacement = {
        ...item,
        ...replacementScope,
        routingSessionKey: replacementScope.sessionKey,
        text: "Replacement input",
        sendRunId: "replacement-run",
        attachments: undefined,
        attachmentPayload: undefined,
      };
      store.sessions[storedChatOutboxScopeKey(replacementScope)] = {
        queue: [replacement],
        updatedAt: item.createdAt + 1,
      };
      writeStoredOutboxStore(sessionStorage, target, store);
      const writes = fault.writes();
      const replacedStore = sessionStorage.getItem(target.key);
      owner.syncHost(host);
      warning()?.onAction?.();
      await vi.dynamicImportSettled();
      expect(rows()).toMatchObject([
        {
          id: item.id,
          text: "Replacement input",
          sendRunId: "replacement-run",
          sessionKey: replacementScope.sessionKey,
        },
      ]);
      expect(sessionStorage.getItem(target.key)).toBe(replacedStore);
      expect(readParkedChatQueueRows(owner.ownerGatewayKey, scope)?.has(item.id)).toBe(true);
      expect(canReloadControlUiDocument()).toBe(false);
      expect(fault.writes()).toBe(writes);
      expect(review).not.toHaveBeenCalled();
    }
    expect(reload).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  },
);
