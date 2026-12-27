/* @vitest-environment jsdom */

import { afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { payloads } from "./attachment-payload-lifecycle.ts";
import {
  cloneChatAttachmentsForIndependentOwner,
  getChatAttachmentDataUrl,
  registerChatAttachmentPayload,
  releaseChatAttachmentPayloads,
} from "./attachment-payload-store.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import { renderChatView, requireElement } from "./chat-view.test-helpers.ts";
import { installChatComposerPickerDismissal } from "./components/chat-picker-overlay.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import { createChatWorkContextAttachment } from "./components/chat-work-context-attachment.ts";
import { buildLocalUserMessage } from "./user-message-content.ts";

// Wait for the lazy renderer before starting content and interaction checks.
beforeAll(() => import("./components/chat-attachment-preview-strip.tsx"));

beforeEach(() => {
  onTestFinished(installChatComposerPickerDismissal(document));
  installTranscriptDomMocks();
});

afterEach(() => {
  resetChatViewState();
  resetTranscriptTestDom();
});

const cardClass = ".chat-attachment-thumb--browser-annotation";
const identityClass = ".chat-browser-annotation-card__identity";
const metaClass = ".chat-browser-annotation-card__meta";
const longTitle = "Checkout page with a deliberately long title";
function annotation(title: string, url: string, regions = 0, inspected = false) {
  return {
    modelContext: "Context for the model",
    title,
    displayUrl: url,
    markedRegionCount: regions,
    inspectedElement: inspected,
  };
}

it("renders multiple browser annotations as bounded, accessible cards", async () => {
  const annotations: ChatAttachment[] = (
    [
      ["annotation-title", longTitle, "shop.example.test/checkout", 2, true],
      ["annotation-url", "", "docs.example.test/narrow-layout", 1, false],
    ] as const
  ).map(([id, title, url, count, inspected]) => ({
    id,
    mimeType: "image/png",
    previewUrl: `blob:${id}`,
    browserAnnotation: annotation(title, url, count, inspected),
  }));

  const container = renderChatView({ attachments: annotations });
  await waitForSolid(() => expect(container.querySelectorAll(cardClass)).toHaveLength(2));
  const cards = container.querySelectorAll<HTMLElement>(cardClass);
  const [first, second] = cards;

  expect(first?.dataset).toMatchObject({ attachmentId: "annotation-title" });
  expect(first?.getAttribute("role")).toBe("group");
  expect(first?.getAttribute("aria-label")).toBe(`Browser annotation: ${longTitle}`);
  expect(first?.querySelector("img")?.getAttribute("alt")).toBe("Browser annotation preview");
  expect(first?.querySelector(identityClass)?.textContent).toBe(longTitle);
  expect(first?.querySelector(metaClass)?.textContent).toContain("2 marked regions");
  expect(second?.querySelector(identityClass)?.textContent).toBe("docs.example.test/narrow-layout");
  expect(second?.textContent).toContain("1 marked region");
  const remove = first?.querySelector(`[aria-label="Remove browser annotation: ${longTitle}"]`);
  expect(remove).toBeInstanceOf(HTMLButtonElement);
  for (const card of cards) {
    expect(card.textContent).not.toContain("Element inspected");
    expect(card.querySelector(".chat-browser-annotation-card__preview")).not.toBeNull();
    expect(card.querySelector(".chat-browser-annotation-card__body")).not.toBeNull();
  }
});

it.each(["pasted", "restored"])("sends the decoded size of a %s image", async (origin) => {
  const dataUrl = "data:image/png;base64,QQ==";
  const metadata = { id: `${origin}-portrait`, mimeType: "image/png", fileName: "scene.png" };
  const register = () =>
    registerChatAttachmentPayload({ attachment: metadata, dataUrl, file: new File([], "") });
  const attachment = origin === "pasted" ? register() : { ...metadata, dataUrl };
  onTestFinished(() => releaseChatAttachmentPayloads([attachment]));
  const sentImage = (attachments = [attachment]) =>
    buildLocalUserMessage({ text: "", attachments, createdAt: 1 })?.content[0];
  const container = renderChatView({ attachments: [attachment] });
  const image = await waitForSolid(() =>
    requireElement(container, ".chat-attachment-thumb img", "attachment image"),
  );
  Object.defineProperties(image, { naturalWidth: { value: 720 }, naturalHeight: { value: 1280 } });
  expect(sentImage()).not.toHaveProperty("width");
  image.dispatchEvent(new Event("load"));
  expect(sentImage()).toMatchObject({ type: "image", width: 720, height: 1280 });
  const retained = payloads.size;
  const copies = cloneChatAttachmentsForIndependentOwner(
    cloneChatAttachmentsForIndependentOwner([attachment]),
  );
  expect(payloads.size).toBe(retained);
  onTestFinished(() => releaseChatAttachmentPayloads(copies));
  expect(sentImage(copies)).toMatchObject({ type: "image", width: 720, height: 1280 });
  register();
  expect(sentImage()).not.toHaveProperty("width");
});

it.each([true, false])(
  "routes attachment removal to its owner (annotation=%s)",
  async (isAnnotation) => {
    const name = isAnnotation ? "annotation" : "ordinary";
    const attachment = registerChatAttachmentPayload({
      attachment: {
        id: `${name}-remove`,
        fileName: `${name}.png`,
        mimeType: "image/png",
        ...(isAnnotation
          ? { browserAnnotation: annotation("Account settings", "example.test/settings") }
          : {}),
      },
      dataUrl: `data:image/png;base64,${btoa(name)}`,
      file: new File([name], `${name}.png`, { type: "image/png" }),
    });
    onTestFinished(() => releaseChatAttachmentPayloads([attachment]));
    const onRemoveAttachment = vi.fn();
    const onAttachmentsChange = vi.fn();
    const container = renderChatView({
      attachments: [attachment],
      onAttachmentsChange,
      onRemoveAttachment,
    });
    const label = isAnnotation
      ? "Remove browser annotation: Account settings"
      : "Remove ordinary.png";
    const selector = `[aria-label="${label}"]`;
    await waitForSolid(() => expect(container.querySelector(selector)).not.toBeNull());
    requireElement(container, selector, "attachment remove button").dispatchEvent(
      new MouseEvent("click", { bubbles: true }),
    );
    expect(onRemoveAttachment.mock.calls).toEqual(isAnnotation ? [[attachment]] : []);
    expect(onAttachmentsChange.mock.calls).toEqual(isAnnotation ? [] : [[[]]]);
    expect(getChatAttachmentDataUrl(attachment) !== null).toBe(isAnnotation);
  },
);

it("shows plugin page context as a chip even when its title looks like pasted text", async () => {
  const attachment = createChatWorkContextAttachment({ page: "board", title: "pasted-text-1.txt" });
  onTestFinished(() => releaseChatAttachmentPayloads([attachment]));
  const container = renderChatView({ attachments: [attachment] });
  await waitForSolid(() =>
    expect(container.querySelector(".chat-selection-annotations__label")?.textContent).toBe(
      "pasted-text-1.txt",
    ),
  );
  expect(container.querySelector(".chat-attachment-text-action")).toBeNull();
});
