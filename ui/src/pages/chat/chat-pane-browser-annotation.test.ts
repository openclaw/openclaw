/* @vitest-environment jsdom */

import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type {
  BrowserAnnotationDraft,
  BrowserAnnotationEvent,
} from "../../components/browser/browser-annotation.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import * as toast from "../../lib/toast.ts";
import * as attachmentPayload from "./attachment-payload-store.ts";
import { canAdmitBrowserAnnotation } from "./browser-annotation-admission.ts";
import { receiveBrowserAnnotation } from "./chat-pane-browser-annotation.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { resolveChatAttachmentLimits } from "./components/chat-attachment-admission.ts";
import { ChatAttachmentReadLifecycle } from "./components/chat-attachment-reads.ts";

afterEach(() => vi.restoreAllMocks());

function destination(state: ChatPageHost) {
  const attachmentReads = new ChatAttachmentReadLifecycle(vi.fn());
  onTestFinished(() => attachmentReads.abortReads());
  return {
    attachmentReads,
    getAttachments: () => state.chatAttachments,
    onAttachmentsChange: vi.fn((attachments: ChatAttachment[]) => {
      state.chatAttachments = attachments;
    }),
    attachmentLimits: resolveChatAttachmentLimits(state.hello?.policy),
    readSignal: attachmentReads.readSignal,
  };
}

const card = {
  title: "Page",
  displayUrl: "example.com",
  markedRegionCount: 1,
  inspectedElement: false,
};
const annotations = (count: number): ChatAttachment[] =>
  Array.from({ length: count }, (_, id) => ({
    id: String(id),
    mimeType: "image/png",
    browserAnnotation: { ...card, modelContext: `Context ${id}` },
  }));

function capture(modelContext = "Page context") {
  return new CustomEvent<BrowserAnnotationDraft>("openclaw:browser-annotation", {
    cancelable: true,
    detail: {
      modelContext,
      dataUrl: "data:image/png;base64,aGVsbG8=",
      fileName: "annotated-page.png",
      card: { ...card },
    },
  });
}

it("includes the candidate in both the four-card and 8,000-character bounds", () => {
  expect(canAdmitBrowserAnnotation([], "x".repeat(8_000))).toBe(true);
  expect(canAdmitBrowserAnnotation([], "x".repeat(8_001))).toBe(false);
  expect(canAdmitBrowserAnnotation(annotations(3), "fourth")).toBe(true);
  expect(canAdmitBrowserAnnotation(annotations(4), "fifth")).toBe(false);
});

it("marks an active-pane rejection without allocating or consuming the capture", () => {
  const state = { chatAttachments: annotations(4) } as unknown as ChatPageHost;
  const event = capture("Rejected context");
  const target = destination(state);
  const allocate = vi.spyOn(attachmentPayload, "registerChatAttachmentPayload");
  expect(receiveBrowserAnnotation(state, true, event, target)).toBe(false);
  expect(target.onAttachmentsChange).not.toHaveBeenCalled();
  expect(allocate).not.toHaveBeenCalled();
  expect(event as BrowserAnnotationEvent).toMatchObject({
    defaultPrevented: false,
    rejection: "limit",
  });
  expect(state.chatAttachments).toHaveLength(4);

  state.chatAttachments = state.chatAttachments.slice(1);
  const retry = capture("Rejected context");
  expect(receiveBrowserAnnotation(state, true, retry, target)).toBe(true);
  expect(retry.defaultPrevented).toBe(true);
  expect(allocate).toHaveBeenCalled();
  expect(state.chatAttachments).toHaveLength(4);
});

it("counts in-flight reads against the send's frame budget", () => {
  const showToast = vi.spyOn(toast, "showToast").mockReturnValue(true);
  const state = {
    chatAttachments: [],
    hello: {
      policy: { maxPayload: 256 * 1024 + 12, attachments: { maxBytes: 100, maxImageBytes: 100 } },
    },
  } as unknown as ChatPageHost;
  const target = destination(state);
  const [pending] = target.attachmentReads.begin(
    [new File(["12345"], "pending.txt", { type: "text/plain" })],
    state.chatAttachments,
    target,
    target.attachmentLimits,
  );

  const rejected = capture();
  expect(receiveBrowserAnnotation(state, true, rejected, target)).toBe(false);
  expect(rejected.defaultPrevented).toBe(false);
  expect(state.chatAttachments).toEqual([]);
  expect(showToast).toHaveBeenCalledExactlyOnceWith({
    message: "Over the size limit. Try a smaller file.",
    placement: "top-center",
    severity: "error",
  });

  target.attachmentReads.remove(pending!);
  expect(receiveBrowserAnnotation(state, true, capture(), target)).toBe(true);
  expect(state.chatAttachments).toHaveLength(1);
});
