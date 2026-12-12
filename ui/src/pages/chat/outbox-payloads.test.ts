/* @vitest-environment jsdom */
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, onTestFinished, vi } from "vitest";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import * as payloadStore from "../../lib/chat/outbox-payload-store.runtime.ts";
import { normalizeStoredQueueItem } from "../../lib/chat/outbox-store-codec.ts";
import {
  createStagedAttachment,
  reloadChatDocumentStorage,
} from "./chat-delivery-attachments.test-support.ts";
import { makeChatHost, requestCalls } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { admitHostQueueItems } from "./chat-outbox-recovery.test-support.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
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

function storedVideoAttachment(key: string) {
  return {
    id: "video",
    mimeType: "video/mp4",
    sizeBytes: 25_000_000,
    storedVideo: {
      sessionKey: key,
      sessionId: "incarnation",
      entryId: "message",
      mediaId: "video.mp4",
      targetSessionKey: key,
      targetSessionId: "incarnation",
      rewindControlId: "control",
      agentId: "main",
    },
  };
}

it("reads the document in a mixed video queue only once across synchronizations", async () => {
  const sessionKey = "agent:main:dashboard:mixed-video";
  const host = makeChatHost({ sessionKey, requestHandlers: {} });
  const video = storedVideoAttachment(sessionKey);
  const pdf = createStagedAttachment("mixed-brief");
  const item = {
    id: "mixed-input",
    sessionKey,
    text: "Compare",
    createdAt: 1,
    attachments: [video, pdf],
  };
  const prepared = await prepareOutboxPayload(host, item);
  if (prepared.status !== "ready") {
    throw new Error("Could not queue the document");
  }
  host.chatQueue = [{ ...item, ...prepared.update }];
  admitHostQueueItems(host);
  reloadChatDocumentStorage([pdf]);
  const restored = makeChatHost({ sessionKey, requestHandlers: {} });
  const owner = chatOutboxOwner(restored);
  const read = vi.spyOn(payloadStore, "readOutboxPayload");
  onTestFinished(owner.subscribe(restored));
  await expect
    .poll(() => restored.chatQueue[0]?.attachments)
    .toMatchObject([video, { dataUrl: "data:application/pdf;base64,JVBERi0xLjQK" }]);
  owner.syncHost(restored);
  await payloadStore.outboxPayloadTab();
  expect(read).toHaveBeenCalledTimes(1);
});

it.each([false, true])(
  "retains a stored-video queue reference without writing blobs (incognito: %s)",
  async (incognito) => {
    const key = `agent:main:dashboard:${incognito ? "incognito-" : ""}video`;
    const host = makeChatHost({ sessionKey: key, requestHandlers: {} });
    const attachment = storedVideoAttachment(key);
    const item = normalizeStoredQueueItem({
      id: "queued-video",
      sessionKey: key,
      text: "Keep it",
      createdAt: 1,
      attachments: [attachment],
    });
    expect(item?.attachments).toEqual([attachment]);
    const write = vi.spyOn(payloadStore, "writeOutboxPayload");
    expect(await prepareOutboxPayload(host, expectDefined(item, "video queue row"))).toEqual({
      status: "ready",
      update: {},
    });
    expect(write).not.toHaveBeenCalled();
  },
);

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
