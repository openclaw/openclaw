import type {
  BrowserAnnotationDraft,
  BrowserAnnotationEvent,
} from "../../components/browser/browser-annotation.ts";
import { focusComposerInput } from "../../lib/composer-input.ts";
import { showToast } from "../../lib/toast.ts";
import { uploadsEnabled, uploadsDisabledMessage } from "../../lib/uploads.ts";
import { releaseChatAttachmentPayload } from "./attachment-payload-store.ts";
import { canAdmitBrowserAnnotation } from "./browser-annotation-admission.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import {
  chatAttachmentBatchBytes,
  resolveChatAttachmentLimits,
} from "./components/chat-attachment-admission.ts";
import { chatAttachmentFromDataUrl } from "./components/chat-attachments.ts";

export function focusBrowserAnnotationComposerAfterUpdate(host: {
  composer: () => HTMLTextAreaElement | null;
  updateComplete: Promise<unknown>;
}): void {
  void host.updateComplete.then(() => {
    focusComposerInput(host.composer(), {
      preventScroll: true,
    });
  });
}

export function receiveBrowserAnnotation(
  state: ChatPageHost | null | undefined,
  active: boolean,
  event: Event,
  pendingReadBytes: number,
  replaceAttachments: (attachments: ChatPageHost["chatAttachments"]) => boolean | void,
): boolean {
  if (!state || !active || event.defaultPrevented || !(event instanceof CustomEvent)) {
    return false;
  }
  if (!uploadsEnabled(state.uploadConfig)) {
    showToast({ severity: "error", message: uploadsDisabledMessage() });
    return false;
  }
  const detail = event.detail as BrowserAnnotationDraft | null;
  if (
    !detail ||
    typeof detail.modelContext !== "string" ||
    typeof detail.dataUrl !== "string" ||
    !detail.card
  ) {
    return false;
  }
  if (!canAdmitBrowserAnnotation(state.chatAttachments, detail.modelContext)) {
    (event as BrowserAnnotationEvent).rejection = "limit";
    return false;
  }
  const attachment = chatAttachmentFromDataUrl(
    detail.dataUrl,
    detail.fileName || "annotation",
    resolveChatAttachmentLimits(state.hello?.policy),
    chatAttachmentBatchBytes(state.chatAttachments) + pendingReadBytes,
  );
  if (!attachment) {
    return false;
  }
  const accepted = replaceAttachments([
    ...state.chatAttachments,
    {
      ...attachment,
      browserAnnotation: {
        modelContext: detail.modelContext,
        title: detail.card.title,
        displayUrl: detail.card.displayUrl,
        markedRegionCount: detail.card.markedRegionCount,
        inspectedElement: detail.card.inspectedElement,
      },
    },
  ]);
  if (accepted === false) {
    releaseChatAttachmentPayload(attachment.id);
    return false;
  }
  event.preventDefault();
  return true;
}
