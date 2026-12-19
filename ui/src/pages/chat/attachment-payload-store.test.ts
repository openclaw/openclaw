/* @vitest-environment jsdom */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createComponent } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import { attachmentBlob } from "../../lib/chat/attachment-storage.ts";
import type { ChatAttachment, ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import * as videoPosters from "../../lib/media/video-poster.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import {
  cloneChatAttachmentsForIndependentOwner,
  getChatAttachmentBlob,
  getChatAttachmentDataUrl,
  getChatAttachmentStorageData,
  getChatAttachmentPreviewUrl,
  getChatAttachmentVideoPosterUrl,
  registerChatAttachmentPayload,
  releaseChatAttachmentPayloads,
} from "./attachment-payload-store.ts";
import { restoreChatEditorDraft } from "./chat-history-actions.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import type { ChatWorkContext } from "./chat-work-context.ts";
import { AssistantAttachments } from "./components/chat-message-attachments-solid.tsx";
import { projectMessageMedia } from "./components/chat-message-media-projection.ts";
import { stubObjectUrls } from "./components/chat-message-media.test-helpers.ts";
import {
  captureDurableChatAttachments,
  captureDurableGoalPreviousAttachments,
  hydrateDurableComposerAttachments,
} from "./durable-composer-persistence.ts";
import { installOutboxBrowserStorage } from "./outbox-browser.test-support.ts";
import { prepareOutboxPayload } from "./outbox-payloads.ts";
import { buildLocalUserMessage } from "./user-message-content.ts";

const dataUrl = "data:application/pdf;base64,JVBERi0xLjQK";
const pdfMetadata = { mimeType: "application/pdf", fileName: "brief.pdf", sizeBytes: 9 };
const pdf = { id: "synthetic-pdf", ...pdfMetadata };
let created: Map<string, Blob>;
let revoked: string[];
let owned: ChatAttachment[];
let browserBlob: typeof Blob;
beforeEach(() => {
  browserBlob = Blob;
  vi.stubGlobal("sessionStorage", createStorageMock());
  installOutboxBrowserStorage();
  created = new Map();
  revoked = [];
  owned = [];
  stubObjectUrls(
    (blob) => {
      assert(blob instanceof Blob);
      const value = `blob:http://localhost/preview-${created.size}`;
      created.set(value, blob);
      return value;
    },
    vi.fn((value: string) => revoked.push(value)),
  );
});
afterEach(() => {
  releaseChatAttachmentPayloads(owned);
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function selected(): ChatAttachment {
  const attachment = registerChatAttachmentPayload({
    attachment: { ...pdf },
    dataUrl,
    file: new File(["%PDF-1.4\n"], "brief.pdf", { type: "application/pdf" }),
  });
  owned.push(attachment);
  return attachment;
}
it.each([false, true])(
  "reads inline rollback bytes without retaining an orphaned payload (temporary storage: %s)",
  async (temporary) => {
    vi.stubGlobal("__OPENCLAW_TEMPORARY_WEBKIT_STORAGE__", temporary);
    const metadata = { ...pdf, id: "rollback-inline" };
    owned.push(metadata);
    const snapshot = { ...metadata, dataUrl };
    const stored = getChatAttachmentStorageData(snapshot);
    expect(stored).toBeInstanceOf(temporary ? ArrayBuffer : Blob);
    assert(stored, "Missing rollback bytes");
    expect(await attachmentBlob(stored, metadata.mimeType).text()).toBe("%PDF-1.4\n");
    expect(getChatAttachmentDataUrl(metadata)).toBeNull();
  },
);

it.each([false, true])(
  "retains decoded previews and gives cached data precedence (temporary storage: %s)",
  async (temporary) => {
    vi.stubGlobal("__OPENCLAW_TEMPORARY_WEBKIT_STORAGE__", temporary);
    const metadata = { ...pdf, id: "percent-encoded-preview" };
    owned.push(metadata);
    const snapshot = {
      ...metadata,
      dataUrl: "data:text/plain;charset=utf-8,hello+world%21",
    };
    const stored = getChatAttachmentStorageData(snapshot);
    assert(stored, "Missing decoded storage data");
    if (temporary) {
      expect(Object.prototype.toString.call(stored)).toBe("[object ArrayBuffer]");
    } else {
      expect(stored).toBeInstanceOf(Blob);
    }
    if (stored instanceof Blob) {
      expect(stored.type).toBe("text/plain");
    }
    expect(await attachmentBlob(stored, metadata.mimeType).text()).toBe("hello world!");
    expect(getChatAttachmentDataUrl(metadata)).toBeNull();
    expect(created.size).toBe(0);

    const preview = getChatAttachmentPreviewUrl(snapshot);
    assert(preview, "Missing preview");
    const blob = created.get(preview);
    assert(blob, "Missing preview payload");
    expect(blob.type).toBe("text/plain");
    expect(await blob.text()).toBe("hello world!");
    expect(getChatAttachmentDataUrl(metadata)).toBe(snapshot.dataUrl);

    const replaced = { ...metadata, dataUrl: "data:application/octet-stream,changed" };
    expect(getChatAttachmentBlob(replaced)).toBe(blob);
    const cached = getChatAttachmentStorageData(replaced);
    assert(cached, "Missing cached storage data");
    expect(cached).toBe(getChatAttachmentStorageData(metadata));
    expect(await attachmentBlob(cached, metadata.mimeType).text()).toBe("hello world!");
    expect(getChatAttachmentPreviewUrl(replaced)).toBe(preview);
    expect(created.size).toBe(1);
  },
);

it.each(["not-a-data-url", "data:text/plain,%ZZ", "data:text/plain;base64,%%"])(
  "does not retain malformed inline data: %s",
  (invalidDataUrl) => {
    const metadata = { ...pdf, id: "malformed-inline" };
    owned.push(metadata);
    const snapshot = { ...metadata, dataUrl: invalidDataUrl };
    expect(getChatAttachmentStorageData(snapshot)).toBeNull();
    expect(getChatAttachmentBlob(snapshot)).toBeNull();
    expect(getChatAttachmentDataUrl(metadata)).toBeNull();
    expect(created.size).toBe(0);
  },
);

it("retains document Open and Download after complete outbox hydration", async () => {
  const host = makeChatHost({
    requestHandlers: {},
    settings: { gatewayUrl: "ws://synthetic-preview.test" },
    sessionKey: "agent:main:preview",
    agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender" },
  });
  assert(host.client, "Missing fixture client");
  vi.spyOn(host.client, "recoveryScope", "get").mockReturnValue("synthetic-preview-owner");
  const item: ChatQueueItem = {
    id: "synthetic-queue",
    text: "Read brief",
    createdAt: 1,
    sessionKey: host.sessionKey,
    agentId: "main",
    attachments: [selected()],
  };
  const persisted = await prepareOutboxPayload(host, item);
  assert(persisted.status === "ready", "Payload was not persisted");
  releaseChatAttachmentPayloads(item.attachments);
  const restored = await prepareOutboxPayload(
    host,
    { ...item, ...persisted.update, attachments: [{ ...pdf }] },
    "handoff",
  );
  assert(restored.status === "ready", "Payload was not restored");
  const attachment = restored.update.attachments?.[0];
  assert(attachment, "Missing restored attachment");
  owned.push(attachment);
  expect(getChatAttachmentDataUrl(attachment)).toBe(dataUrl);
  expect(attachment).toMatchObject(pdf);
  const message = buildLocalUserMessage({
    attachments: [attachment],
    createdAt: 1,
    text: "Read brief",
  });
  const { attachments } = projectMessageMedia(message, normalizeMessage(message).content);
  const onOpen = vi.fn();
  const { container } = mountSolid(() =>
    createComponent(AssistantAttachments, { attachments, options: {}, onOpenSidebar: onOpen }),
  );
  flush();
  const download = container.querySelector<HTMLAnchorElement>(
    ".chat-assistant-attachment-card__download",
  );
  const open = container.querySelector<HTMLButtonElement>(
    ".chat-assistant-attachment-card__expand",
  );
  expect(container.textContent).toContain("brief.pdf");
  assert(download, "restored PDF Download must remain available");
  assert(open, "restored PDF Open must remain available");
  const href = download.getAttribute("href")!;
  expect(href).toMatch(/^blob:/);
  const blob = created.get(href);
  expect(blob).toBeDefined();
  expect(
    createHash("sha256")
      .update(new Uint8Array(await blob!.arrayBuffer()))
      .digest("hex"),
  ).toBe("e5c62df5dab5c87b6a015ef3d43597074d1eec433b15f51aec63b8582d0e4ab4");
  open!.click();
  expect(onOpen).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "attachment", src: href, title: "brief.pdf" }),
  );
  releaseChatAttachmentPayloads([attachment]);
  expect(revoked.filter((value) => value === href)).toHaveLength(1);
});

it("drops a saved plugin reference that no longer validates instead of restoring it as a file", async () => {
  const reference = (workContext: object) => ({
    blob: new browserBlob(["reference"]),
    mimeType: "text/plain",
    fileName: "Welcome email",
    workContext: workContext as ChatWorkContext,
  });
  const valid = { page: "workboard", title: "Welcome email" };
  const restored = await hydrateDurableComposerAttachments([
    reference(valid),
    reference({ page: 5 }),
    reference({ page: "workboard", title: "x".repeat(97) }),
  ]);
  owned.push(...restored);
  expect(restored.map((attachment) => attachment.workContext)).toEqual([valid]);
});

it("keeps restored and independently cloned preview ownership separate", async () => {
  const stored = [{ blob: new browserBlob(["%PDF-1.4\n"]), ...pdfMetadata, draftId: "saved-pdf" }];
  const [restored] = await hydrateDurableComposerAttachments(stored);
  const [otherPane] = await hydrateDurableComposerAttachments(stored);
  assert(otherPane, "Missing other pane's draft");
  owned.push(otherPane);
  assert(restored, "Missing restored draft");
  owned.push(restored);
  expect(created.size).toBe(0);
  expect(getChatAttachmentDataUrl(restored)).toBe(dataUrl);
  const [clone] = cloneChatAttachmentsForIndependentOwner([restored]);
  assert(clone, "Missing independent attachment");
  owned.push(clone);
  expect(clone.id).not.toBe(restored.id);
  expect(otherPane.id).not.toBe(restored.id);
  expect(captureDurableChatAttachments([otherPane])?.[0]?.draftId).toBe(
    captureDurableChatAttachments([restored])?.[0]?.draftId,
  );
  expect(captureDurableChatAttachments([clone])?.[0]?.draftId).not.toBe(
    captureDurableChatAttachments([restored])?.[0]?.draftId,
  );
  const first = getChatAttachmentPreviewUrl(restored);
  const second = getChatAttachmentPreviewUrl(clone);
  expect(first).toMatch(/^blob:/);
  expect(second).toMatch(/^blob:/);
  expect(second).not.toBe(first);
  expect(getChatAttachmentPreviewUrl(restored)).toBe(first);
  expect(created.size).toBe(2);
  releaseChatAttachmentPayloads([restored]);
  expect(revoked).toEqual([first]);
  expect(getChatAttachmentPreviewUrl(clone)).toBe(second);
  releaseChatAttachmentPayloads([clone]);
  expect(revoked).toEqual([first, second]);
});

it("keeps recorded audio when a goal edit stores its originals separately", async () => {
  const recording: ChatAttachment = {
    id: "recorded-audio",
    mimeType: "audio/wav",
    fileName: "recording.wav",
    recordedAudio: true,
    dataUrl: "data:audio/wav;base64,UklGRg==",
  };
  const stored = captureDurableGoalPreviousAttachments(
    {
      action: "edit",
      goalId: "goal",
      previousDraft: { chatMessage: "Draft", chatAttachments: [recording] },
    },
    [],
  )?.[0];
  assert(stored && typeof stored === "object", "Missing rollback recording");
  const [restored] = await hydrateDurableComposerAttachments([
    { ...stored, blob: attachmentBlob(stored.blob, stored.mimeType) },
  ]);
  assert(restored, "Missing restored recording");
  owned.push(restored);
  expect(restored).toMatchObject({ recordedAudio: true, fileName: recording.fileName });
  expect(getChatAttachmentDataUrl(restored)).toBe(recording.dataUrl);
});

it("retains inline previews when object URLs are unavailable", () => {
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: undefined });
  const attachment = selected();
  expect(getChatAttachmentPreviewUrl(attachment)).toBe(dataUrl);
  expect(created.size).toBe(0);
  releaseChatAttachmentPayloads([attachment]);
  expect(revoked).toEqual([]);
});

it("retains a pending video poster when a local message projects the same payload", async () => {
  const ready = createDeferred<Blob | null>();
  vi.spyOn(videoPosters, "requestVideoPoster").mockReturnValue(ready.promise);
  const file = new File(["synthetic video"], "demo.mp4", { type: "video/mp4" });
  const attachment = registerChatAttachmentPayload({
    attachment: { id: "pending-video", fileName: file.name, mimeType: file.type },
    dataUrl: "data:video/mp4;base64,c3ludGhldGljIHZpZGVv",
    file,
  });
  owned.push(attachment);
  const pending = getChatAttachmentVideoPosterUrl(attachment);
  buildLocalUserMessage({ attachments: [attachment], createdAt: 1, text: "Inspect the video" });
  const poster = new Blob(["synthetic poster"], { type: "image/jpeg" });
  ready.resolve(poster);
  const url = await pending;
  expect(url).not.toBeNull();
  expect(created.get(url!)).toBe(poster);
  releaseChatAttachmentPayloads([attachment]);
  expect(new Set(revoked)).toEqual(new Set(created.keys()));
});

it("restores a 6 MiB PDF with its name and contents", () => {
  const data = Buffer.alloc(6 * 1024 * 1024, 0xab).toString("base64");
  const {
    attachments: [restored],
  } = restoreChatEditorDraft({
    editorAttachments: [{ mimeType: "application/pdf", data, fileName: "notes.pdf" }],
  });
  owned.push(restored!);
  expect(restored?.fileName).toBe("notes.pdf");
  expect(getChatAttachmentDataUrl(restored!)).toBe(`data:application/pdf;base64,${data}`);
});

it("preserves the restored-image ceiling even when upload admits a larger image", () => {
  const image = Buffer.alloc(5 * 1024 * 1024, 0x41).toString("base64");
  const larger = Buffer.alloc(5 * 1024 * 1024 + 1, 0x41).toString("base64");
  const { attachments: restored } = restoreChatEditorDraft({
    editorAttachments: [
      { mimeType: "image/png", data: image, fileName: "within.png" },
      { mimeType: "image/png", data: larger, fileName: "above.png" },
    ],
  });
  owned.push(...restored);
  expect(restored.map(({ fileName }) => fileName)).toEqual(["within.png"]);
  expect(getChatAttachmentDataUrl(restored[0]!)).toBe(`data:image/png;base64,${image}`);
});
