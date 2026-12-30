/* @vitest-environment jsdom */
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import * as payloadRead from "../../lib/chat/outbox-payload-read.runtime.ts";
import * as payloadIo from "../../lib/chat/outbox-payload-store.runtime.ts";
import { retireRemovedOutboxPayloads } from "../../lib/chat/outbox-store-payload-retirement.ts";
import { storageTargetForGateway } from "../../lib/chat/outbox-store.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { createStagedAttachment } from "./chat-delivery-attachments.test-support.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { prepareOutboxPayload, retireOutboxPayload } from "./outbox-payloads.ts";

useChatSendBrowserFixture();
afterEach(() => {
  vi.doUnmock("./outbox-payloads.runtime.ts");
});

function holdRecovery(fail = false) {
  const started = createDeferred();
  const ready = createDeferred();
  onTestFinished(() => ready.resolve());
  const reference = { key: "payload", tabId: "tab", recoveryScope: "account" };
  const blob = new Blob(["Queued"], { type: "text/plain" });
  const metadata = { mimeType: blob.type, fileName: "queued.txt", sizeBytes: blob.size };
  const store = {
    tab: vi.spyOn(payloadIo, "outboxPayloadTab").mockResolvedValue("tab"),
    read: vi.spyOn(payloadRead, "readOutboxPayload").mockResolvedValue({
      status: "ready",
      value: [{ ...metadata, blob }],
    }),
    write: vi
      .spyOn(payloadIo, "writeOutboxPayload")
      .mockResolvedValue({ status: "ready", value: reference }),
  };
  const load = vi.fn();
  vi.doMock("./outbox-payloads.runtime.ts", async (importOriginal) => {
    load();
    started.resolve();
    await ready.promise;
    if (fail) {
      throw new Error("Synthetic recovery module unavailable");
    }
    return importOriginal<typeof import("./outbox-payloads.runtime.ts")>();
  });
  const item: ChatQueueItem = {
    id: "attachment",
    text: "Queued attachment",
    createdAt: 1,
    attachmentPayload: reference,
    attachments: [{ id: "queued-input", ...metadata }],
  };
  return { started, ready, reference, store, load, item };
}

function changeOwner(
  host: ReturnType<typeof makeChatHost>,
  scenario: "gateway" | "account" | "incognito",
) {
  if (scenario === "gateway") {
    host.settings = { ...host.settings, gatewayUrl: "ws://other-payload.test" };
  } else if (scenario === "account") {
    vi.spyOn(expectDefined(host.client, "payload client"), "recoveryScope", "get").mockReturnValue(
      "different-account",
    );
  } else {
    host.selectedChatSessionIncognito = true;
  }
}

it.each(["current", "gateway", "account", "incognito", "load failure"] as const)(
  "keeps the captured payload owner while recovery loads (%s)",
  async (scenario) => {
    const host = makeChatHost({
      requestHandlers: {},
      settings: { gatewayUrl: "ws://payload.test" },
    });
    const held = holdRecovery(scenario === "load failure");
    const preparing = prepareOutboxPayload(host, { ...held.item, sessionKey: host.sessionKey });
    try {
      await held.started.promise;
      expect(held.store.tab).toHaveBeenCalledOnce();
      expect(held.store.read).not.toHaveBeenCalled();
      if (scenario !== "current" && scenario !== "load failure") {
        changeOwner(host, scenario);
      }
      held.ready.resolve();
      const result = await preparing;
      if (scenario === "current") {
        expect(result).toMatchObject({
          status: "ready",
          update: { attachmentPayload: held.reference },
        });
        expect(held.store.read).toHaveBeenCalledWith(
          expect.objectContaining({
            gatewayOwner: "ws://payload.test",
            queueId: held.item.id,
          }),
          held.reference,
        );
      } else {
        expect(result).toEqual({ status: "failed", reason: "unavailable" });
        expect(held.store.read).not.toHaveBeenCalled();
      }
      expect(held.store.write).not.toHaveBeenCalled();
    } finally {
      held.ready.resolve();
      await preparing;
    }
  },
);

it("writes a first attachment without loading the recovery module", async () => {
  const held = holdRecovery(true);
  const host = makeChatHost({ requestHandlers: {} });
  const item: ChatQueueItem = {
    id: "new-payload",
    text: "Queued attachment",
    createdAt: 1,
    attachments: [createStagedAttachment("new-input")],
  };
  expect(await prepareOutboxPayload(host, item)).toMatchObject({
    status: "ready",
    update: { attachmentPayload: held.reference },
  });
  expect(held.load).not.toHaveBeenCalled();
  expect(held.store.write).toHaveBeenCalledOnce();
  expect(held.store.read).not.toHaveBeenCalled();
});

it.each(["gateway", "account", "incognito"] as const)(
  "does not write a first payload after its %s owner changes during tab claim",
  async (scenario) => {
    const held = holdRecovery();
    const tab = createDeferred<string>();
    onTestFinished(() => tab.resolve("tab"));
    held.store.tab.mockReturnValue(tab.promise);
    const host = makeChatHost({
      requestHandlers: {},
      settings: { gatewayUrl: "ws://payload.test" },
    });
    const item: ChatQueueItem = {
      id: "new-payload",
      text: "Queued attachment",
      createdAt: 1,
      attachments: [createStagedAttachment("new-input")],
    };
    const preparing = prepareOutboxPayload(host, item);
    expect(held.store.tab).toHaveBeenCalledOnce();
    changeOwner(host, scenario);
    tab.resolve("tab");
    expect(await preparing).toEqual({ status: "failed", reason: "unavailable" });
    expect(held.store.write).not.toHaveBeenCalled();
    expect(held.store.read).not.toHaveBeenCalled();
    expect(held.load).not.toHaveBeenCalled();
  },
);

it("does not claim a tab or access payload storage for text", async () => {
  const held = holdRecovery();
  const item: ChatQueueItem = { id: "text-only", text: "Text only", createdAt: 1 };
  expect(await prepareOutboxPayload(makeChatHost(), item)).toEqual({ status: "ready", update: {} });
  retireOutboxPayload(item);
  expect(held.store.tab).not.toHaveBeenCalled();
  expect(held.store.read).not.toHaveBeenCalled();
  expect(held.store.write).not.toHaveBeenCalled();
  expect(held.load).not.toHaveBeenCalled();
});

it.each(["private", "missing recovery"] as const)(
  "does not access payload storage for %s ownership",
  async (scenario) => {
    const held = holdRecovery();
    const host = makeChatHost({ requestHandlers: {} });
    if (scenario === "private") {
      host.selectedChatSessionIncognito = true;
    } else {
      host.client = null;
    }
    const item: ChatQueueItem = {
      id: "unadmitted-payload",
      text: "Unadmitted attachment",
      createdAt: 1,
      sessionKey: host.sessionKey,
      attachments: [createStagedAttachment("unadmitted-input")],
    };
    expect(await prepareOutboxPayload(host, item)).toEqual(
      scenario === "private"
        ? { status: "ready", update: {} }
        : { status: "failed", reason: "unavailable" },
    );
    expect(held.store.tab).not.toHaveBeenCalled();
    expect(held.store.read).not.toHaveBeenCalled();
    expect(held.store.write).not.toHaveBeenCalled();
    expect(held.load).not.toHaveBeenCalled();
  },
);

it.each(["read", "write"] as const)(
  "does not reclassify an unexpected payload %s failure",
  async (operation) => {
    const held = holdRecovery();
    const host = makeChatHost({ requestHandlers: {} });
    const error = new Error("Synthetic unexpected payload operation failure");
    const item: ChatQueueItem =
      operation === "read"
        ? held.item
        : {
            id: "unexpected-operation",
            text: "Queued attachment",
            createdAt: 1,
            attachments: [createStagedAttachment("queued-operation")],
          };
    const operationSpy =
      operation === "read"
        ? held.store.read.mockRejectedValue(error)
        : held.store.write.mockRejectedValue(error);
    const preparing = prepareOutboxPayload(host, item);
    const rejected = expect(preparing).rejects.toBe(error);
    try {
      if (operation === "read") {
        await held.started.promise;
        expect(operationSpy).not.toHaveBeenCalled();
        held.ready.resolve();
      }
      await rejected;
      expect(operationSpy).toHaveBeenCalledOnce();
    } finally {
      held.ready.resolve();
      await preparing.catch(() => undefined);
    }
  },
);

function retire(kind: "item" | "store", item: ChatQueueItem) {
  if (kind === "item") {
    retireOutboxPayload(item);
    return;
  }
  const target = storageTargetForGateway("ws://payload.test");
  retireRemovedOutboxPayloads(
    createStorageMock(),
    target,
    JSON.stringify({
      version: 4,
      gatewayOwner: target.gatewayOwner,
      sessions: { retired: { queue: [item] } },
      recovery: {},
    }),
    null,
  );
}

it.each(["item", "store"] as const)(
  "captures %s retirement before asynchronous deletion",
  async (kind) => {
    const ready = createDeferred();
    onTestFinished(() => ready.resolve());
    const remove = vi
      .spyOn(payloadIo, "removeOutboxPayloads")
      .mockImplementation(() => ready.promise);
    const reference = { key: "payload", tabId: "tab", recoveryScope: "account" };
    const item: ChatQueueItem = {
      id: "retired",
      text: "Retired",
      createdAt: 1,
      attachmentPayload: reference,
    };
    retire(kind, item);
    item.attachmentPayload = { ...reference, key: "replacement" };
    expect(remove).toHaveBeenCalledWith([reference]);
    ready.resolve();
    await Promise.all(remove.mock.results.map(({ value }) => value));
  },
);

it.each(["item", "store"] as const)("contains %s retirement failures", async (kind) => {
  const remove = vi
    .spyOn(payloadIo, "removeOutboxPayloads")
    .mockRejectedValue(new Error("Synthetic deletion failure"));
  retire(kind, {
    id: "retired",
    text: "Retired",
    createdAt: 1,
    attachmentPayload: { key: "payload", tabId: "tab", recoveryScope: "account" },
  });
  expect(remove).toHaveBeenCalledOnce();
  await Promise.all(remove.mock.results.map(({ value }) => value.catch(() => undefined)));
});
