import { t } from "../../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import type { ChatAttachment } from "../../../lib/chat/chat-types.ts";
import { parseHumanMentionTransfer } from "../../../lib/chat/human-mention-clipboard.ts";
import {
  HUMAN_MENTION_CLIPBOARD_TYPE,
  MAX_HUMAN_MENTIONS,
  updateHumanMentions,
} from "../../../lib/chat/human-mentions.ts";
import { readComposerEditor } from "../../../lib/composer-input.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { showToast } from "../../../lib/toast.ts";
import { uploadsEnabled, uploadsDisabledMessage } from "../../../lib/uploads.ts";
import {
  generateAttachmentId,
  registerChatAttachmentPayload,
} from "../attachment-payload-store.ts";
import { countPastedTextMentions } from "../pasted-text-card.ts";
import { admitAttachmentFiles, chatAttachmentBatchBytes } from "./chat-attachment-admission.ts";
import type { ChatAttachmentControlsProps } from "./chat-attachment-controls.types.ts";
import { currentAttachments } from "./chat-attachment-draft.ts";
import { dataImageClipboardFile } from "./chat-attachment-image.ts";
import { ChatAttachmentReadLifecycle, readChatAttachmentFile } from "./chat-attachment-reads.ts";
import { encodeTextAsDataUrl } from "./chat-attachment-text.ts";

registerChatComposerEnglish();

const LARGE_PASTE_TEXT_THRESHOLD = 1000;

function showAttachmentRefusal(props: ChatAttachmentControlsProps) {
  showToast({
    severity: "error",
    message: props.suggestionComposer
      ? t("chat.composer.textOnlySuggestions")
      : uploadsDisabledMessage(),
  });
}

function isFileDrag(dataTransfer: DataTransfer | null): boolean {
  return Array.from(dataTransfer?.types ?? []).includes("Files");
}

const TEXT_ENTRY_INPUT_TYPES = new Set([
  "email",
  "number",
  "password",
  "search",
  "tel",
  "text",
  "url",
]);

function isEditableDropTarget(event: DragEvent): boolean {
  const target = event.target;
  if (!(target instanceof Element)) {
    return false;
  }
  const editable = target.closest("textarea, input, [contenteditable]");
  if (editable instanceof HTMLInputElement) {
    return TEXT_ENTRY_INPUT_TYPES.has(editable.type) && !editable.disabled && !editable.readOnly;
  }
  if (editable instanceof HTMLTextAreaElement) {
    return !editable.disabled && !editable.readOnly;
  }
  return editable instanceof HTMLElement && editable.isContentEditable;
}

export function stagedAttachmentBytes(
  props: ChatAttachmentControlsProps,
  attachments: readonly ChatAttachment[] = currentAttachments(props),
): number {
  return (
    chatAttachmentBatchBytes(attachments) +
    (props.attachmentReads?.pendingBytes(props.attachmentLimits) ?? 0)
  );
}

function chatAttachmentFromFile(
  file: File,
  dataUrl: string,
  origin: ChatAttachment["origin"] = "file",
): ChatAttachment {
  const attachment = {
    id: generateAttachmentId(),
    origin,
    mimeType: file.type || "application/octet-stream",
    fileName: file.name || undefined,
    sizeBytes: file.size,
  };
  return registerChatAttachmentPayload({ attachment, dataUrl, file });
}

export function chatAttachmentFromDataUrl(
  dataUrl: string,
  fileName: string,
  limits: ChatAttachmentControlsProps["attachmentLimits"],
  stagedBytes: number,
): ChatAttachment | null {
  const baseName = fileName.replace(/\.[a-z0-9]+$/i, "") || "image";
  const parsed = dataImageClipboardFile(dataUrl, baseName);
  if (!parsed || admitAttachmentFiles([parsed.file], limits, stagedBytes).length === 0) {
    return null;
  }
  return chatAttachmentFromFile(parsed.file, parsed.dataUrl);
}

export function appendChatAttachmentFiles(
  candidates: readonly File[],
  props: ChatAttachmentControlsProps,
): number {
  if (!props.onAttachmentsChange || candidates.length === 0 || props.readSignal?.aborted) {
    return 0;
  }
  if (props.suggestionComposer || !uploadsEnabled(props.uploadConfig)) {
    showAttachmentRefusal(props);
    return 0;
  }
  const unsupported = props.imagesOnly
    ? candidates.filter((file) => !file.type.startsWith("image/"))
    : [];
  if (unsupported.length) {
    showToast({ severity: "error", message: t("chat.attachments.imagesOnly") });
  }
  const reads = props.attachmentReads ?? new ChatAttachmentReadLifecycle(() => {});
  const stagedBytes = stagedAttachmentBytes(props);
  const files = admitAttachmentFiles(
    candidates.filter((file) => !unsupported.includes(file)),
    props.attachmentLimits,
    stagedBytes,
    {
      resizeImages: true,
      compressVideos: true,
    },
  );
  if (files.length === 0) {
    return 0;
  }
  const entries = reads.begin(
    files,
    currentAttachments(props),
    {
      getAttachments: () => currentAttachments(props),
      onAttachmentsChange: props.onAttachmentsChange,
      onPendingReadsChange: props.onPendingReadsChange,
    },
    props.attachmentLimits,
    stagedBytes,
  );
  entries.forEach((entry, index) => {
    const file = files[index];
    if (file) {
      readChatAttachmentFile(file, entry, reads, props);
    }
  });
  return files.length;
}

function recoverDroppedTextPaste(e: ClipboardEvent, text: string) {
  const target = e.target;
  if (!text || !(target instanceof HTMLTextAreaElement)) {
    return;
  }
  const { value, selectionStart: start, selectionEnd: end } = target;
  const stopInput = listen(target, "input", () => clearTimeout(timer), { once: true });
  const timer = setTimeout(() => {
    stopInput();
    if (
      e.defaultPrevented ||
      target.value !== value ||
      target.disabled ||
      target.readOnly ||
      target.ownerDocument.activeElement !== target
    ) {
      return;
    }
    const room = target.maxLength < 0 ? text.length : target.maxLength - value.length + end - start;
    target.setRangeText(text.slice(0, Math.max(0, room)), start, end, "end");
    target.dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: null }),
    );
  }, 0);
}

function deleteSelection(field: HTMLTextAreaElement) {
  const { selectionStart: start, selectionEnd: end } = field;
  const editor = readComposerEditor(field);
  if (editor) {
    editor.replace("", start, end);
  } else if (!field.ownerDocument.execCommand?.("delete")) {
    field.setRangeText("", start, end, "end");
    field.dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }),
    );
  }
}

export function handleChatAttachmentPaste(
  e: ClipboardEvent,
  props: ChatAttachmentControlsProps,
  options: { imagesOnly?: boolean } = {},
) {
  if (!e.clipboardData || !props.onAttachmentsChange) {
    return;
  }
  if (props.suggestionComposer || !uploadsEnabled(props.uploadConfig)) {
    const hasFiles = Array.from(e.clipboardData.items ?? []).some(
      (item) => item.kind === "file" || item.type.startsWith("image/"),
    );
    const text = e.clipboardData.getData("text/plain");
    if (hasFiles || /^data:image\//i.test(text.trim())) {
      e.preventDefault();
      showAttachmentRefusal(props);
      return;
    }
    recoverDroppedTextPaste(e, text);
    return;
  }
  const imageFiles = Array.from(e.clipboardData.items ?? [])
    .filter((item) => item.type.startsWith("image/"))
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
  const text = imageFiles.length === 0 ? e.clipboardData.getData("text/plain") : undefined;
  const pasted = text ? dataImageClipboardFile(text) : null;
  if (pasted) {
    imageFiles.push(pasted.file);
  }
  if (imageFiles.length === 0) {
    const field = e.target instanceof HTMLTextAreaElement && !e.target.readOnly ? e.target : null;
    const selected = field ? field.selectionEnd - field.selectionStart : 0;
    const draft = props.getDraft?.() ?? props.draft ?? "";
    if (
      options.imagesOnly ||
      !text ||
      text.length <= LARGE_PASTE_TEXT_THRESHOLD ||
      draft.length <= selected
    ) {
      recoverDroppedTextPaste(e, text ?? "");
      return;
    }
    e.preventDefault();
    const inlineMentions = props.getMentions?.() ?? props.mentions ?? [];
    const retainedMentions =
      field && selected > 0
        ? updateHumanMentions(
            draft,
            draft.slice(0, field.selectionStart) + draft.slice(field.selectionEnd),
            inlineMentions,
            {
              value: draft,
              start: field.selectionStart,
              end: field.selectionEnd,
              inputType: "deleteContentBackward",
            },
          )
        : inlineMentions;
    const room = Math.max(
      0,
      MAX_HUMAN_MENTIONS -
        retainedMentions.length -
        countPastedTextMentions(currentAttachments(props)),
    );
    const copied = !e.clipboardData.files.length
      ? parseHumanMentionTransfer(text, e.clipboardData.getData(HUMAN_MENTION_CLIPBOARD_TYPE))
      : undefined;
    const mentions = copied?.mentions
      .slice(0, room)
      .map(({ profileId, start, end }) => ({ profileId, start, end }));
    if (field && selected > 0) {
      deleteSelection(field);
    }
    const file = new File([text], `pasted-text-${Date.now()}.txt`, { type: "text/plain" });
    const attachment = {
      ...chatAttachmentFromFile(file, encodeTextAsDataUrl(text), "paste"),
      ...(mentions?.length ? { mentions } : {}),
    };
    props.onAttachmentsChange([...currentAttachments(props), attachment]);
    return;
  }
  e.preventDefault();
  if (
    pasted &&
    (!props.attachmentLimits || pasted.file.size <= props.attachmentLimits.maxImageBytes)
  ) {
    const stagedBytes = stagedAttachmentBytes(props);
    if (admitAttachmentFiles([pasted.file], props.attachmentLimits, stagedBytes).length === 0) {
      return;
    }
    props.onAttachmentsChange([
      ...currentAttachments(props),
      chatAttachmentFromFile(pasted.file, pasted.dataUrl),
    ]);
    return;
  }
  appendChatAttachmentFiles(imageFiles, props);
}

type ChatAttachmentDropProps = ChatAttachmentControlsProps & {
  canCompose: boolean;
};

export function createChatAttachmentDropHandlers(props: ChatAttachmentDropProps) {
  let depth = 0;
  const setActive = (event: DragEvent, active: boolean) => {
    if (isFileDrag(event.dataTransfer)) {
      event.stopPropagation();
    }
    const target = event.currentTarget;
    if (!(target instanceof HTMLElement)) {
      return;
    }
    if (active) {
      if (
        !props.canCompose ||
        props.suggestionComposer ||
        !uploadsEnabled(props.uploadConfig) ||
        !isFileDrag(event.dataTransfer)
      ) {
        return;
      }
      depth += 1;
    } else {
      depth = Math.max(0, depth - 1);
    }
    target.toggleAttribute("data-attachment-drop-active", depth > 0);
  };
  const clearActive = (event: DragEvent) => {
    depth = 0;
    const target = event.currentTarget;
    if (target instanceof HTMLElement) {
      target.removeAttribute("data-attachment-drop-active");
    }
  };
  return {
    onDragenter: (event: DragEvent) => setActive(event, true),
    onDragleave: (event: DragEvent) => setActive(event, false),
    onDragover: (event: DragEvent) => {
      if (!isFileDrag(event.dataTransfer)) {
        if (!isEditableDropTarget(event)) {
          event.preventDefault();
          if (event.dataTransfer) {
            event.dataTransfer.dropEffect = "none";
          }
        }
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect =
          props.canCompose && !props.suggestionComposer && uploadsEnabled(props.uploadConfig)
            ? "copy"
            : "none";
      }
    },
    onDrop: (event: DragEvent) => {
      if (!isFileDrag(event.dataTransfer)) {
        if (!isEditableDropTarget(event)) {
          event.preventDefault();
        }
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      clearActive(event);
      if (props.canCompose) {
        appendChatAttachmentFiles([...(event.dataTransfer?.files ?? [])], props);
      }
    },
  };
}
