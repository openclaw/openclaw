/* @vitest-environment jsdom */
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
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
  vi.doUnmock("../../lib/chat/outbox-payload-store.runtime.ts");
  vi.doUnmock("./outbox-payloads.runtime.ts");
});

function holdPayloadStore(fail = false) {
  const started = createDeferred();
  const ready = createDeferred();
  const removed = createDeferred();
  onTestFinished(() => ready.resolve());
  const reference = { key: "payload", tabId: "tab", recoveryScope: "account" };
  const store = {
    outboxPayloadTab: vi.fn().mockResolvedValue("tab"),
    writeOutboxPayload: vi.fn().mockResolvedValue({ status: "ready", value: reference }),
    removeOutboxPayloads: vi.fn().mockImplementation(() => {
      removed.resolve();
      return Promise.resolve();
    }),
  };
  const load = vi.fn(async () => {
    started.resolve();
    await ready.promise;
    if (fail) {
      throw new Error("Synthetic payload storage module unavailable");
    }
    return store;
  });
  // mock-isolation: hold or reject the storage import before real tab or database state initializes.
  vi.doMock("../../lib/chat/outbox-payload-store.runtime.ts", load);
  return { started, ready, removed, reference, store, load };
}

function holdPreparation(fail = false) {
  const started = createDeferred();
  const ready = createDeferred();
  onTestFinished(() => ready.resolve());
  const reference = { key: "payload", tabId: "tab", recoveryScope: "account" };
  const store = {
    outboxPayloadTab: vi.spyOn(payloadIo, "outboxPayloadTab").mockResolvedValue("tab"),
    writeOutboxPayload: vi
      .spyOn(payloadIo, "writeOutboxPayload")
      .mockResolvedValue({ status: "ready", value: reference }),
  };
  const load = vi.fn();
  vi.doMock("./outbox-payloads.runtime.ts", async (importOriginal) => {
    load();
    started.resolve();
    await ready.promise;
    if (fail) {
      throw new Error("Synthetic payload preparation module unavailable");
    }
    return importOriginal<typeof import("./outbox-payloads.runtime.ts")>();
  });
  return { started, ready, reference, store, load };
}

it.each(["current", "gateway", "account", "incognito", "load failure"] as const)(
  "keeps the captured payload owner while storage loads (%s)",
  async (scenario) => {
    const host = makeChatHost({
      requestHandlers: {},
      settings: { gatewayUrl: "ws://payload.test" },
    });
    const held = holdPreparation(scenario === "load failure");
    const item: ChatQueueItem = {
      id: "attachment",
      text: "Queued attachment",
      createdAt: 1,
      sessionKey: host.sessionKey,
      attachments: [createStagedAttachment("queued-input")],
    };
    const preparing = prepareOutboxPayload(host, item);
    try {
      await held.started.promise;
      expect(held.store.outboxPayloadTab).not.toHaveBeenCalled();
      if (scenario === "gateway") {
        host.settings = { ...host.settings, gatewayUrl: "ws://other-payload.test" };
      } else if (scenario === "account") {
        vi.spyOn(
          expectDefined(host.client, "payload client"),
          "recoveryScope",
          "get",
        ).mockReturnValue("different-account");
      } else if (scenario === "incognito") {
        host.selectedChatSessionIncognito = true;
      }
      held.ready.resolve();
      const result = await preparing;
      if (scenario === "current") {
        expect(result).toMatchObject({
          status: "ready",
          update: { attachmentPayload: held.reference },
        });
        expect(held.store.outboxPayloadTab).toHaveBeenCalledOnce();
        expect(held.store.writeOutboxPayload).toHaveBeenCalledWith(
          expect.objectContaining({ gatewayOwner: "ws://payload.test", queueId: item.id }),
          expect.any(Array),
        );
      } else {
        expect(result).toEqual({ status: "failed", reason: "unavailable" });
        expect(held.store.outboxPayloadTab).not.toHaveBeenCalled();
        expect(held.store.writeOutboxPayload).not.toHaveBeenCalled();
      }
    } finally {
      held.ready.resolve();
      await preparing;
    }
  },
);

it("does not load blob storage for a message without payloads", async () => {
  const held = holdPreparation();
  const item: ChatQueueItem = { id: "text-only", text: "Text only", createdAt: 1 };
  expect(await prepareOutboxPayload(makeChatHost(), item)).toEqual({ status: "ready", update: {} });
  retireOutboxPayload(item);
  expect(held.load).not.toHaveBeenCalled();
  held.ready.resolve();
});

it.each(["private", "missing recovery"] as const)(
  "does not load blob storage for %s ownership",
  async (scenario) => {
    const held = holdPreparation();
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
    expect(held.load).not.toHaveBeenCalled();
    held.ready.resolve();
  },
);

it.each(["read", "write"] as const)(
  "does not reclassify an unexpected payload %s failure",
  async (operation) => {
    const held = holdPreparation();
    const host = makeChatHost({ requestHandlers: {} });
    const error = new Error("Synthetic unexpected payload operation failure");
    const item: ChatQueueItem = {
      id: "unexpected-operation",
      text: "Queued attachment",
      createdAt: 1,
      sessionKey: host.sessionKey,
      attachments: [createStagedAttachment("queued-operation")],
      ...(operation === "read" ? { attachmentPayload: held.reference } : {}),
    };
    const operationSpy =
      operation === "read"
        ? vi.spyOn(payloadIo, "readOutboxPayload").mockRejectedValue(error)
        : held.store.writeOutboxPayload.mockRejectedValue(error);
    const preparing = prepareOutboxPayload(host, item);
    const rejected = expect(preparing).rejects.toBe(error);
    try {
      await held.started.promise;
      expect(operationSpy).not.toHaveBeenCalled();
      held.ready.resolve();
      await rejected;
      expect(operationSpy).toHaveBeenCalledOnce();
    } finally {
      held.ready.resolve();
      await preparing.catch(() => undefined);
    }
  },
);

it.each(["item", "store"] as const)(
  "captures %s retirement before loading blob storage",
  async (kind) => {
    const held = holdPayloadStore();
    const item: ChatQueueItem = {
      id: "retired",
      text: "Retired",
      createdAt: 1,
      attachmentPayload: held.reference,
    };
    if (kind === "item") {
      retireOutboxPayload(item);
      item.attachmentPayload = { ...held.reference, key: "replacement" };
    } else {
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
    try {
      await held.started.promise;
      expect(held.store.removeOutboxPayloads).not.toHaveBeenCalled();
      held.ready.resolve();
      await held.removed.promise;
      expect(held.store.removeOutboxPayloads).toHaveBeenCalledWith([held.reference]);
    } finally {
      held.ready.resolve();
      await import("../../lib/chat/outbox-payload-store.runtime.ts");
    }
  },
);

it.each(["item", "store"] as const)("contains %s retirement import failures", async (kind) => {
  const held = holdPayloadStore(true);
  if (kind === "item") {
    retireOutboxPayload({ attachmentPayload: held.reference });
  } else {
    const target = storageTargetForGateway("ws://payload.test");
    retireRemovedOutboxPayloads(
      createStorageMock(),
      target,
      JSON.stringify({
        version: 4,
        gatewayOwner: target.gatewayOwner,
        sessions: { retired: { queue: [{ attachmentPayload: held.reference }] } },
        recovery: {},
      }),
      null,
    );
  }
  await held.started.promise;
  held.ready.resolve();
  await import("../../lib/chat/outbox-payload-store.runtime.ts").catch(() => undefined);
  expect(held.store.removeOutboxPayloads).not.toHaveBeenCalled();
});
