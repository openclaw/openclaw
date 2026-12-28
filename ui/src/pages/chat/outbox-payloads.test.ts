/* @vitest-environment jsdom */
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import * as payloadRead from "../../lib/chat/outbox-payload-read.runtime.ts";
import * as payloadStore from "../../lib/chat/outbox-payload-store.runtime.ts";
import {
  captureChatOutboxAdmission,
  subscribeStoredChatOutboxChanges,
  storageTargetForComposer,
} from "../../lib/chat/outbox-store.ts";
import { createStagedAttachment } from "./chat-delivery-attachments.test-support.ts";
import { makeChatHost, requestCalls } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { updateQueuedMessage } from "./chat-queue.ts";
import { prepareQueuedChatPayload } from "./chat-send-queue-runtime.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import {
  admitStoredChatComposerQueueItemResult,
  updateStoredChatComposerQueueItems,
} from "./composer-queue-persistence.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import * as payloadPreparation from "./outbox-payloads.ts";
import { prepareOutboxPayload } from "./outbox-payloads.ts";

useChatSendBrowserFixture();

it("keeps a private attachment out of IndexedDB before session metadata arrives", async () => {
  const attachment = createStagedAttachment("private-input");
  const host = makeChatHost({
    sessionKey: "agent:main:dashboard:incognito-missing",
    selectedChatSessionIncognito: false,
    chatMessage: "Private unsent input",
    chatAttachments: [attachment],
    requestHandlers: {
      "chat.send": () => {
        throw new Error("Incognito session was not found");
      },
    },
  });
  const write = vi.spyOn(payloadStore, "writeOutboxPayload");
  await handleSendChat(host);
  expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
  expect(write).not.toHaveBeenCalled();
  expect(host.chatQueue[0]).toMatchObject({ text: "Private unsent input", sendState: "failed" });
  expect(host.chatQueue[0]?.attachmentPayload).toBeUndefined();
});

it("admits an ordinary queued attachment while another selected pane is private", async () => {
  const host = makeChatHost({
    requestHandlers: {},
    sessionKey: "agent:main:dashboard:incognito-selected",
    selectedChatSessionIncognito: true,
  });
  const item: ChatQueueItem = {
    id: "ordinary-queued-input",
    text: "Ordinary input",
    createdAt: 1,
    sessionKey: "agent:main:dashboard:ordinary",
    attachments: [createStagedAttachment("ordinary-input")],
  };
  const write = vi.spyOn(payloadStore, "writeOutboxPayload");
  const result = await prepareOutboxPayload(host, item);
  expect(result).toMatchObject({
    status: "ready",
    update: { attachmentPayload: expect.anything() },
  });
  expect(write).toHaveBeenCalledTimes(1);
});

it("copies a duplicated tab's attachment without pausing its original pending submission", async () => {
  const gatewayUrl = "ws://duplicate-outbox.test";
  const host = makeChatHost({ requestHandlers: {}, settings: { gatewayUrl } });
  const recoveryScope = expectDefined(host.client?.recoveryScope, "account recovery scope");
  const blob = new Blob(["copied attachment"], { type: "text/plain" });
  const metadata = { mimeType: blob.type, fileName: "queued.txt", sizeBytes: blob.size };
  const source = await payloadStore.writeOutboxPayload(
    { gatewayOwner: gatewayUrl, recoveryScope, tabId: "source-tab", queueId: "original-input" },
    [{ ...metadata, blob }],
  );
  if (source.status !== "ready") {
    throw new Error("Source attachment was not stored");
  }
  const original: ChatQueueItem = {
    id: "original-input",
    text: "Keep the original submission",
    createdAt: 1,
    sendRunId: "original-run",
    sendAttempts: 1,
    sendState: "waiting-reconnect",
    attachmentPayload: source.value,
    attachments: [{ id: "original-attachment", ...metadata }],
  };

  const result = await prepareOutboxPayload(host, original);

  if (result.status !== "ready") {
    throw new Error("Duplicated attachment was not prepared");
  }
  expect({ ...original, ...result.update }).toMatchObject({
    id: "original-input",
    sendRunId: "original-run",
    sendAttempts: 1,
    sendState: "waiting-reconnect",
    attachments: [{ ...metadata, dataUrl: `data:${blob.type};base64,Y29waWVkIGF0dGFjaG1lbnQ=` }],
  });
  expect(result.update.attachmentPayload?.key).not.toBe(source.value.key);
  expect(result.update.attachmentPayload?.tabId).not.toBe("source-tab");
});

async function copiedQueue(
  id: string,
  sendState: "waiting-idle" | "waiting-reconnect" = "waiting-reconnect",
) {
  const host = makeChatHost({
    requestHandlers: {},
    sessionKey: "agent:main:main",
    settings: { gatewayUrl: "ws://payload-adoption.test" },
  });
  const blob = new Blob(["copied bytes"], { type: "text/plain" });
  const metadata = {
    id: id + "-file",
    mimeType: blob.type,
    fileName: "source.txt",
    sizeBytes: blob.size,
  };
  const source = await payloadStore.writeOutboxPayload(
    {
      tabId: "source-tab",
      gatewayOwner: expectDefined(host.settings.gatewayUrl, "payload gateway"),
      recoveryScope: expectDefined(host.client?.recoveryScope, "recovery scope"),
      queueId: id,
    },
    [{ ...metadata, blob }],
  );
  if (source.status !== "ready") {
    throw new Error("Expected original payload");
  }
  const item: ChatQueueItem = {
    id,
    text: "Queued copy",
    createdAt: 1,
    sendState,
    sendAttempts: 0,
    sendRunId: id + "-run",
    routingSessionKey: host.sessionKey,
    attachments: [metadata],
    attachmentPayload: source.value,
  };
  const captured = captureChatOutboxAdmission(host, host.sessionKey, "main");
  expect(admitStoredChatComposerQueueItemResult(host, captured, item)).toBe("admitted");
  const owner = chatOutboxOwner(host);
  const located = expectDefined(owner.locate(host, id), "stored copy");
  return { host, owner, item: located.item, scope: located.scope };
}

it("adopts a surviving preview while independent copies race with transport", async () => {
  const { host, owner, item, scope } = await copiedQueue("preview-progress");
  const started = createDeferred();
  const release = createDeferred();
  const realRead = payloadRead.readOutboxPayload;
  vi.spyOn(payloadRead, "readOutboxPayload").mockImplementationOnce(async (...args) => {
    const result = await realRead(...args);
    started.resolve();
    await release.promise;
    return result;
  });
  const pending: Array<ReturnType<typeof prepareOutboxPayload>> = [];
  const prepare = payloadPreparation.prepareOutboxPayload;
  vi.spyOn(payloadPreparation, "prepareOutboxPayload").mockImplementation((...args) => {
    const result = prepare(...args);
    pending.push(result);
    return result;
  });
  const write = vi.spyOn(payloadStore, "writeOutboxPayload");
  const stop = owner.subscribe(host);
  try {
    await started.promise;
    expect(
      updateQueuedMessage(host, item.id, (current) => ({
        ...current,
        sessionId: "learned-session",
        sendAttempts: 1,
      })),
    ).not.toBeNull();
    release.resolve();
    await Promise.all(pending);
    await vi.waitFor(() => {
      const reference = expectDefined(
        owner.locate(host, item.id)?.item.attachmentPayload,
        "adopted payload",
      );
      expect(reference.key).not.toBe(item.attachmentPayload?.key);
    });
    const adopted = expectDefined(owner.locate(host, item.id)?.item, "adopted preview");
    expect(adopted).toMatchObject({
      sessionId: "learned-session",
      sendAttempts: 1,
      sendState: "waiting-reconnect",
    });
    expect(adopted.attachmentPayload?.tabId).not.toBe("source-tab");
    expect(await prepareQueuedChatPayload(host, adopted, scope.sessionKey)).toMatchObject({
      attachmentPayload: adopted.attachmentPayload,
      sessionId: "learned-session",
      sendAttempts: 1,
    });
    expect(write).toHaveBeenCalledTimes(2);
  } finally {
    release.resolve();
    await Promise.allSettled(pending);
    stop();
  }
});

it("durably adopts a background sender copy before another preparation", async () => {
  const { host, owner, item, scope } = await copiedQueue("background-copy");
  const write = vi.spyOn(payloadStore, "writeOutboxPayload");
  const prepared = await prepareQueuedChatPayload(host, item, scope.sessionKey);
  expect(typeof prepared).toBe("object");
  const current = expectDefined(owner.locate(host, item.id)?.item, "prepared copy");
  expect(current.attachmentPayload?.key).not.toBe(item.attachmentPayload?.key);
  expect(typeof (await prepareQueuedChatPayload(host, current, scope.sessionKey))).toBe("object");
  expect(write).toHaveBeenCalledOnce();
});

it.each(["reference", "metadata", "destination", "input"] as const)(
  "rejects a stale copy after its %s is replaced",
  async (changed) => {
    const { host, owner, item } = await copiedQueue("replaced-" + changed);
    const captured =
      changed === "destination" ? { ...item, sessionId: "original-physical-session" } : item;
    if (changed === "destination") {
      expect(
        updateStoredChatComposerQueueItems(
          host,
          item.sessionKey!,
          [{ expected: item, next: captured }],
          item.agentId,
        ),
      ).toBe("committed");
    }
    const ready = await prepareOutboxPayload(host, captured);
    if (ready.status !== "ready") {
      throw new Error("Expected prepared copy");
    }
    const replaced = {
      ...captured,
      ...(changed === "reference"
        ? {
            attachmentPayload: {
              ...expectDefined(captured.attachmentPayload, "payload"),
              key: "replacement",
            },
          }
        : {}),
      ...(changed === "metadata"
        ? {
            attachments: captured.attachments?.map((attachment) => ({
              ...attachment,
              fileName: "replacement.txt",
            })),
          }
        : {}),
      ...(changed === "destination" ? { sessionId: "new-physical-session" } : {}),
      ...(changed === "input" ? { text: "Edited input", sendRunId: "replacement-run" } : {}),
    };
    expect(
      updateStoredChatComposerQueueItems(
        host,
        item.sessionKey!,
        [{ expected: captured, next: replaced }],
        item.agentId,
      ),
    ).toBe("committed");
    expect(owner.adoptPayload(host, captured, ready.update)).toBeNull();
  },
);

it("rebases the live receipt before synchronous payload notifications", async () => {
  const { host, owner, item, scope } = await copiedQueue("live-copy", "waiting-idle");
  const ready = await prepareOutboxPayload(host, item);
  if (ready.status !== "ready") {
    throw new Error("Expected prepared copy");
  }
  owner.keep(host, scope, { ...item, attachments: ready.update.attachments });
  const receipt = expectDefined(
    owner.beginSubmission(host, item.id, { inline: true, isCurrent: () => true }),
    "submission receipt",
  );
  const observed: boolean[] = [];
  const stop = subscribeStoredChatOutboxChanges(() => {
    const current = expectDefined(owner.locate(host, item.id)?.durable, "notified durable copy");
    observed.push(owner.hasPendingSubmission(scope, current));
  });
  try {
    const current = expectDefined(owner.locate(host, item.id)?.item, "live input");
    expect(
      owner.hasPendingSubmission(
        scope,
        expectDefined(owner.locate(host, item.id)?.durable, "durable input"),
      ),
    ).toBe(true);
    const adopted = expectDefined(
      owner.adoptPayload(host, current, ready.update),
      "adopted live copy",
    );
    expect(observed).toEqual([true]);
    const durable = expectDefined(owner.locate(host, item.id)?.durable, "adopted durable copy");
    expect(durable.attachmentPayload).toEqual(ready.update.attachmentPayload);
    expect(owner.hasPendingSubmission(scope, durable)).toBe(true);
    expect(adopted).toMatchObject({ sendState: "submitting" });
    expect(owner.adoptPayload(host, current, ready.update)).toMatchObject({
      attachmentPayload: ready.update.attachmentPayload,
    });
    expect(observed).toEqual([true]);
  } finally {
    stop();
    receipt.release();
  }
});

it("does not invoke the payload commit hook after a failed version check", async () => {
  const { host, item, scope } = await copiedQueue("failed-cas");
  const notify = vi.fn();
  const committed = vi.fn();
  const stop = subscribeStoredChatOutboxChanges(notify);
  try {
    expect(
      updateStoredChatComposerQueueItems(
        host,
        scope.sessionKey,
        [{ expected: { ...item, text: "Stale" }, next: item }],
        scope.agentId,
        undefined,
        committed,
      ),
    ).toBe("stale");
    expect(committed).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it("still publishes a committed payload write if its pre-notify hook fails", async () => {
  const { host, item, scope } = await copiedQueue("failed-hook");
  const notify = vi.fn();
  const stop = subscribeStoredChatOutboxChanges(notify);
  try {
    expect(
      updateStoredChatComposerQueueItems(
        host,
        scope.sessionKey,
        [{ expected: item, next: { ...item, sendAttempts: 1 } }],
        scope.agentId,
        undefined,
        () => {
          throw new Error("Synthetic hook failure");
        },
      ),
    ).toBe("unverified");
    expect(notify).toHaveBeenCalledOnce();
  } finally {
    stop();
  }
});

it("does not rebase receipts when the payload write cannot be read back", async () => {
  const { host, item, scope } = await copiedQueue("failed-readback");
  const notify = vi.fn();
  const committed = vi.fn();
  const stop = subscribeStoredChatOutboxChanges(notify);
  const target = storageTargetForComposer(host).key;
  const set = sessionStorage.setItem.bind(sessionStorage);
  vi.spyOn(sessionStorage, "setItem").mockImplementation((key, value) => {
    if (key !== target) {
      set(key, value);
    }
  });
  try {
    expect(
      updateStoredChatComposerQueueItems(
        host,
        scope.sessionKey,
        [{ expected: item, next: { ...item, sendAttempts: 1 } }],
        scope.agentId,
        undefined,
        committed,
      ),
    ).toBe("superseded");
    expect(committed).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledOnce();
  } finally {
    stop();
  }
});

it("retains post-notification verification when a listener replaces the committed row", async () => {
  const { host, item, scope } = await copiedQueue("reentrant-write");
  const next = { ...item, sendAttempts: 1 };
  let changed = false;
  const stop = subscribeStoredChatOutboxChanges(() => {
    if (!changed) {
      changed = true;
      expect(
        updateStoredChatComposerQueueItems(
          host,
          scope.sessionKey,
          [{ expected: next, next: { ...next, text: "Listener replacement" } }],
          scope.agentId,
        ),
      ).toBe("committed");
    }
  });
  try {
    expect(
      updateStoredChatComposerQueueItems(
        host,
        scope.sessionKey,
        [{ expected: item, next }],
        scope.agentId,
        undefined,
        () => {},
      ),
    ).toBe("superseded");
    expect(changed).toBe(true);
  } finally {
    stop();
  }
});

it("rejects public payload adoption after the gateway owner changes", async () => {
  const { host, owner, item } = await copiedQueue("gateway-change");
  const ready = await prepareOutboxPayload(host, item);
  if (ready.status !== "ready") {
    throw new Error("Expected prepared copy");
  }
  host.settings = { ...host.settings, gatewayUrl: "ws://other-payload-owner.test" };
  expect(owner.adoptPayload(host, item, ready.update)).toBeNull();
});

it("reports a refused payload adoption write without replacing its source", async () => {
  const { host, owner, item } = await copiedQueue("refused-adoption");
  const ready = await prepareOutboxPayload(host, item);
  if (ready.status !== "ready") {
    throw new Error("Expected prepared copy");
  }
  const key = storageTargetForComposer(host).key;
  const before = sessionStorage.getItem(key);
  const set = sessionStorage.setItem.bind(sessionStorage);
  vi.spyOn(sessionStorage, "setItem").mockImplementation((target, value) => {
    if (target === key) {
      throw new DOMException("Storage unavailable", "QuotaExceededError");
    }
    set(target, value);
  });
  expect(owner.adoptPayload(host, item, ready.update)).toBe("storage-failed");
  expect(sessionStorage.getItem(key)).toBe(before);
});

it("keeps a replacement made during payload adoption distinct from a storage failure", async () => {
  const { host, owner, item, scope } = await copiedQueue("adoption-replacement");
  const ready = await prepareOutboxPayload(host, item);
  if (ready.status !== "ready") {
    throw new Error("Expected prepared copy");
  }
  let changed = false;
  const stop = subscribeStoredChatOutboxChanges(() => {
    if (changed) {
      return;
    }
    changed = true;
    const current = expectDefined(owner.locate(host, item.id)?.item, "committed payload");
    expect(
      updateStoredChatComposerQueueItems(
        host,
        scope.sessionKey,
        [{ expected: current, next: { ...current, text: "Replacement input" } }],
        scope.agentId,
      ),
    ).toBe("committed");
  });
  try {
    expect(owner.adoptPayload(host, item, ready.update)).toBe("superseded");
    expect(owner.locate(host, item.id)?.item.text).toBe("Replacement input");
  } finally {
    stop();
  }
});

it.each(["notification", "verification", "unavailable", "final-verification"])(
  "keeps newly adopted payload bytes after a %s interruption",
  async (interruption) => {
    const host = makeChatHost({
      requestHandlers: {},
      settings: { gatewayUrl: "ws://payload-replacement.test" },
    });
    const item: ChatQueueItem = {
      id: "new-payload",
      text: "Original input",
      createdAt: 1,
      sendState: "waiting-idle",
      routingSessionKey: host.sessionKey,
      attachments: [createStagedAttachment("new-payload-file")],
    };
    const admission = captureChatOutboxAdmission(host, host.sessionKey, "main");
    expect(admitStoredChatComposerQueueItemResult(host, admission, item)).toBe("admitted");
    const owner = chatOutboxOwner(host);
    const stored = expectDefined(owner.locate(host, item.id)?.item, "admitted input");
    const source = owner.keep(host, admission.scope, { ...stored, attachments: item.attachments });
    let changed = false;
    let breakFinalRead = () => {};
    const stop = subscribeStoredChatOutboxChanges(() => {
      if (interruption === "final-verification") {
        breakFinalRead();
        return;
      }
      if (interruption !== "notification") {
        return;
      }
      const current = owner.locate(host, item.id)?.item;
      if (changed || !current?.attachmentPayload) {
        return;
      }
      changed = true;
      expect(
        updateStoredChatComposerQueueItems(
          host,
          admission.scope.sessionKey,
          [{ expected: current, next: { ...current, text: "Replacement input" } }],
          admission.scope.agentId,
        ),
      ).toBe("committed");
    });
    let releaseReads = () => {};
    if (interruption !== "notification") {
      const key = storageTargetForComposer(host).key;
      const set = sessionStorage.setItem.bind(sessionStorage);
      const get = sessionStorage.getItem.bind(sessionStorage);
      let failRead = false;
      breakFinalRead = () => {
        failRead = true;
      };
      releaseReads = () => {
        failRead = false;
      };
      vi.spyOn(sessionStorage, "setItem").mockImplementation((target, value) => {
        set(target, value);
        if (target === key && interruption !== "final-verification") {
          failRead = true;
        }
      });
      vi.spyOn(sessionStorage, "getItem").mockImplementation((target) => {
        if (target === key && failRead) {
          if (interruption !== "unavailable") {
            failRead = false;
          }
          throw new Error("Synthetic verification read failure");
        }
        return get(target);
      });
    }
    const remove = vi.spyOn(payloadStore, "removeOutboxPayloads");
    try {
      expect(await prepareQueuedChatPayload(host, source, host.sessionKey)).toBe(
        interruption === "notification" ? "pending" : "storage-failed",
      );
      releaseReads();
      const retained = expectDefined(owner.locate(host, item.id)?.item, "replacement input");
      const reference = expectDefined(retained.attachmentPayload, "replacement payload");
      expect(retained.text).toBe(
        interruption === "notification" ? "Replacement input" : "Original input",
      );
      expect(remove).not.toHaveBeenCalled();
      const bytes = await payloadRead.readOutboxPayload(
        {
          gatewayOwner: host.settings.gatewayUrl!,
          recoveryScope: reference.recoveryScope,
          tabId: reference.tabId,
          queueId: item.id,
        },
        reference,
      );
      expect(bytes.status).toBe("ready");
    } finally {
      releaseReads();
      stop();
    }
  },
);

it("releases each refused tab-local copy while preserving the foreign source", async () => {
  const { host, owner, item, scope } = await copiedQueue("refused-foreign-copy");
  const original = expectDefined(item.attachmentPayload, "foreign source");
  const key = storageTargetForComposer(host).key;
  const set = sessionStorage.setItem.bind(sessionStorage);
  vi.spyOn(sessionStorage, "setItem").mockImplementation((target, value) => {
    if (target === key) {
      throw new DOMException("Storage unavailable", "QuotaExceededError");
    }
    set(target, value);
  });
  const remove = vi.spyOn(payloadStore, "removeOutboxPayloads");
  for (let attempt = 0; attempt < 3; attempt++) {
    expect(await prepareQueuedChatPayload(host, item, scope.sessionKey)).toBe("storage-failed");
  }
  await Promise.all(
    remove.mock.results.flatMap((result) => (result.type === "return" ? [result.value] : [])),
  );
  const copies = remove.mock.calls.flatMap(([references]) => references);
  expect(copies).toHaveLength(3);
  expect(new Set(copies.map(({ key: copyKey }) => copyKey)).size).toBe(3);
  expect(copies.every(({ key: copyKey }) => copyKey !== original.key)).toBe(true);
  expect(owner.locate(host, item.id)?.item.attachmentPayload).toEqual(original);
  const read = (reference: typeof original) =>
    payloadRead.readOutboxPayload(
      {
        gatewayOwner: host.settings.gatewayUrl!,
        recoveryScope: reference.recoveryScope,
        tabId: reference.tabId,
        queueId: item.id,
      },
      reference,
    );
  expect((await read(original)).status).toBe("ready");
  for (const copy of copies) {
    expect(await read(copy)).toEqual({ status: "failed", reason: "missing" });
  }
});

it.each(["hydration", "send"])(
  "keeps the winning %s copy when payload preparation overlaps",
  async (winner) => {
    const { host, owner, item, scope } = await copiedQueue("overlapping-copy");
    const original = expectDefined(item.attachmentPayload, "foreign original");
    const write = payloadStore.writeOutboxPayload;
    const allocated: Array<{
      reference: NonNullable<ChatQueueItem["attachmentPayload"]>;
      release: () => void;
    }> = [];
    vi.spyOn(payloadStore, "writeOutboxPayload").mockImplementation(async (...args) => {
      const result = await write(...args);
      if (result.status !== "ready") {
        throw new Error("Expected a fresh local copy");
      }
      const gate = createDeferred();
      allocated.push({ reference: result.value, release: () => gate.resolve() });
      await gate.promise;
      return result;
    });
    const remove = vi.spyOn(payloadStore, "removeOutboxPayloads");
    const stop = owner.subscribe(host);
    let sending: ReturnType<typeof prepareQueuedChatPayload> | undefined;
    try {
      await vi.waitFor(() => expect(allocated).toHaveLength(1));
      sending = prepareQueuedChatPayload(host, item, scope.sessionKey);
      await vi.waitFor(() => expect(allocated).toHaveLength(2));
      const winning = allocated[winner === "hydration" ? 0 : 1]!;
      const losing = allocated[winner === "hydration" ? 1 : 0]!;
      expect(winning.reference.key).not.toBe(losing.reference.key);
      winning.release();
      await vi.waitFor(() =>
        expect(owner.locate(host, item.id)?.item.attachmentPayload?.key).toBe(
          winning.reference.key,
        ),
      );
      losing.release();
      await sending;
      await vi.waitFor(() => expect(remove).toHaveBeenCalled());
      await Promise.all(
        remove.mock.results.flatMap((result) => (result.type === "return" ? [result.value] : [])),
      );
      expect(
        remove.mock.calls.flatMap(([references]) => references.map(({ key }) => key)),
      ).toContain(losing.reference.key);
      expect(
        remove.mock.calls.flatMap(([references]) => references.map(({ key }) => key)),
      ).not.toContain(winning.reference.key);
      const read = (reference: typeof original) =>
        payloadRead.readOutboxPayload(
          {
            gatewayOwner: host.settings.gatewayUrl!,
            recoveryScope: reference.recoveryScope,
            tabId: reference.tabId,
            queueId: item.id,
          },
          reference,
        );
      expect((await read(winning.reference)).status).toBe("ready");
      expect((await read(original)).status).toBe("ready");
      expect(await read(losing.reference)).toEqual({ status: "failed", reason: "missing" });
    } finally {
      for (const allocation of allocated) {
        allocation.release();
      }
      await sending;
      stop();
    }
  },
);
