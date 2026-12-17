import type {
  BrowserAnnotationDraft,
  BrowserAnnotationEvent,
} from "../../components/browser/browser-annotation.ts";
import { focusComposerInput } from "../../lib/composer-input.ts";
import { showToast } from "../../lib/toast.ts";
import { uploadsEnabled, uploadsDisabledMessage } from "../../lib/uploads.ts";
import { canAdmitBrowserAnnotation } from "./browser-annotation-admission.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { dataImageClipboardFile } from "./components/chat-attachment-image.ts";
import type { ChatAttachmentReadLifecycle } from "./components/chat-attachment-reads.ts";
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
  destination: Parameters<ChatAttachmentReadLifecycle["waitForAdmission"]>[1] & {
    attachmentReads: ChatAttachmentReadLifecycle;
  },
): boolean {
  if (
    !state ||
    !active ||
    destination.readSignal?.aborted ||
    event.defaultPrevented ||
    !(event instanceof CustomEvent)
  ) {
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
  const reads = destination.attachmentReads;
  const attachments = state.chatAttachments;
  if (
    !canAdmitBrowserAnnotation(
      reads.project(attachments).map(({ attachment }) => attachment),
      detail.modelContext,
    )
  ) {
    (event as BrowserAnnotationEvent).rejection = "limit";
    return false;
  }
  const browserAnnotation = {
    modelContext: detail.modelContext,
    title: detail.card.title,
    displayUrl: detail.card.displayUrl,
    markedRegionCount: detail.card.markedRegionCount,
    inspectedElement: detail.card.inspectedElement,
  };
  const fileName = detail.fileName || "annotation";
  const stagedBytes = reads.stagedBytes(attachments, destination.attachmentLimits);
  if (!Number.isFinite(stagedBytes)) {
    const parsed = dataImageClipboardFile(
      detail.dataUrl,
      fileName.replace(/\.[a-z0-9]+$/i, "") || "image",
    );
    if (
      !parsed ||
      !reads.waitForAdmission([{ file: parsed.file, browserAnnotation }], destination)
    ) {
      return false;
    }
    event.preventDefault();
  } else {
    const attachment = chatAttachmentFromDataUrl(
      detail.dataUrl,
      fileName,
      destination.attachmentLimits,
      stagedBytes,
    );
    if (!attachment) {
      return false;
    }
    event.preventDefault();
    destination.onAttachmentsChange([...attachments, { ...attachment, browserAnnotation }]);
  }
  return true;
}
