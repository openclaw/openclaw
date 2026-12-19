import { resolveChatAttachmentFrameBudgetBytes } from "../../../../../src/shared/chat-attachment-frame-budget.ts";
import type { GatewayHelloOk } from "../../../api/gateway.ts";
import { t } from "../../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import type { ChatAttachment } from "../../../lib/chat/chat-types.ts";
import { openExternalUrlSafe } from "../../../lib/open-external-url.ts";
import { showToast } from "../../../lib/toast.ts";
import { getChatAttachmentDataUrl } from "../attachment-payload-store.ts";
import { isPastedTextAttachment } from "../pasted-text-card.ts";
import { canResizeChatAttachment } from "./chat-attachment-image.ts";

registerChatComposerEnglish();

export type ChatAttachmentLimits = {
  maxBytes: number;
  maxImageBytes: number;
  maxBatchBytes: number;
};

type ChatAttachmentHelloPolicy = NonNullable<GatewayHelloOk["policy"]>;

const limitsByPolicy = new WeakMap<ChatAttachmentHelloPolicy, ChatAttachmentLimits>();

export function resolveChatAttachmentLimits(
  policy: ChatAttachmentHelloPolicy | undefined,
): ChatAttachmentLimits | undefined {
  if (!policy?.attachments) {
    return undefined;
  }
  let limits = limitsByPolicy.get(policy);
  if (!limits) {
    limits = {
      ...policy.attachments,
      maxBatchBytes: resolveChatAttachmentFrameBudgetBytes(policy.maxPayload ?? Infinity),
    };
    limitsByPolicy.set(policy, limits);
  }
  return limits;
}

export function admitAttachmentFiles(
  candidates: readonly File[],
  limits: ChatAttachmentLimits | undefined,
  stagedBytes: number,
  options: {
    resizeImages?: boolean;
    compressVideos?: boolean;
    notify?: boolean;
    availableDraftBytes?: number;
  } = {},
): File[] {
  const admitted: File[] = [];
  const empty: File[] = [];
  const oversized: File[] = [];
  let total = stagedBytes;
  let availableDraftBytes = options.availableDraftBytes ?? Infinity;
  let draftFull = false;
  for (const file of candidates) {
    const compressible = options.compressVideos && file.type.startsWith("video/");
    const reservation = attachmentReservationBytes(
      file.size,
      file.type,
      limits,
      compressible ? (limits?.maxBatchBytes ?? Infinity) - total : Infinity,
    );
    if (file.size === 0) {
      empty.push(file);
    } else if (
      limits &&
      (reservation <= 0 ||
        (file.size > reservation &&
          !compressible &&
          !(options.resizeImages && canResizeChatAttachment(file))) ||
        total + reservation > limits.maxBatchBytes)
    ) {
      oversized.push(file);
    } else if (reservation > availableDraftBytes) {
      draftFull = true;
    } else {
      admitted.push(file);
      total += reservation;
      availableDraftBytes -= reservation;
    }
  }
  if (options.notify !== false && (oversized.length > 0 || empty.length > 0)) {
    showToast({
      message: t(
        oversized.length ? "chat.attachments.tooLargeToast" : "chat.attachments.emptyFile",
      ),
      placement: "top-center",
      severity: "error",
    });
  }
  if (draftFull && options.notify !== false) {
    showDraftAttachmentBudgetRefusal();
  }
  return admitted;
}

export function showDraftAttachmentBudgetRefusal(): void {
  showToast({
    message: t("chat.attachments.goalDraftFull"),
    actionLabel: t("common.learnMore"),
    onAction: () =>
      openExternalUrlSafe(
        "https://docs.openclaw.ai/web/control-ui/sessions-and-sidebar#saved-draft-files",
      ),
    placement: "top-center",
    severity: "error",
  });
}

export function attachmentReservationBytes(
  sizeBytes: number,
  mimeType: string,
  limits: ChatAttachmentLimits | undefined,
  availableBytes = Infinity,
): number {
  const ceiling = mimeType.startsWith("image/") ? limits?.maxImageBytes : limits?.maxBytes;
  return Math.max(0, Math.min(sizeBytes, ceiling ?? Infinity, availableBytes));
}

function attachmentBytes(attachment: ChatAttachment): number {
  const size = attachment.sizeBytes;
  if (typeof size === "number" && Number.isFinite(size) && size >= 0) {
    return size;
  }
  const dataUrl = getChatAttachmentDataUrl(attachment);
  const start = dataUrl?.indexOf(",") ?? -1;
  if (!dataUrl || start < 0 || !/^data:[^,]*;base64$/i.test(dataUrl.slice(0, start))) {
    return 0;
  }
  let length = 0;
  let padding = 0;
  const whitespace = /\s/;
  for (let index = start + 1; index < dataUrl.length; index++) {
    const char = dataUrl.charAt(index);
    if (whitespace.test(char)) {
      continue;
    }
    length += 1;
    padding = char === "=" ? padding + 1 : 0;
  }
  return Math.max(0, Math.floor((length * 3) / 4) - padding);
}

export function chatDraftAttachmentBytes(
  attachments: readonly ChatAttachment[],
  originals: readonly ChatAttachment[],
): number {
  const activeIds = new Set(attachments.map(({ id, draftId }) => draftId ?? id));
  return (
    attachments.reduce((total, attachment) => total + attachmentBytes(attachment), 0) +
    originals.reduce(
      (total, attachment) =>
        total +
        (activeIds.has(attachment.draftId ?? attachment.id) ? 0 : attachmentBytes(attachment)),
      0,
    )
  );
}

export function chatAttachmentBatchBytes(attachments: readonly ChatAttachment[]): number {
  return attachments.reduce(
    (total, attachment) =>
      isPastedTextAttachment(attachment) ? total : total + attachmentBytes(attachment),
    0,
  );
}

export function attachmentBatchRejection(
  attachments: readonly ChatAttachment[],
  policy: ChatAttachmentHelloPolicy | undefined,
): string | undefined {
  const limits = resolveChatAttachmentLimits(policy);
  if (!limits) {
    return undefined;
  }
  let total = 0;
  const oversized = attachments.filter((attachment) => {
    const size = attachmentBytes(attachment);
    const ceiling = attachment.mimeType.startsWith("image/")
      ? limits.maxImageBytes
      : limits.maxBytes;
    if (size > ceiling || total + size > limits.maxBatchBytes) {
      return true;
    }
    total += size;
    return false;
  });
  return oversized.length > 0
    ? t("chat.attachments.tooLarge", {
        names: oversized
          .slice(0, 3)
          .map((attachment) => {
            const name = attachment.fileName ?? "";
            return name.trim() ? name : t("chat.attachments.attachedFile");
          })
          .join(", "),
        more: oversized.length > 3 ? ` +${oversized.length - 3}` : "",
      })
    : undefined;
}
