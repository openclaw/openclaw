import type { ApplicationConfigCapability } from "../../../app/config.ts";
import { retryControlUiImport } from "../../../app/stale-chunk-reload.ts";
import { t } from "../../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import type { ChatAttachment } from "../../../lib/chat/chat-types.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { showToast } from "../../../lib/toast.ts";
import { uploadsEnabled, uploadsDisabledMessage } from "../../../lib/uploads.ts";
import {
  generateAttachmentId,
  registerChatAttachmentPayload,
} from "../attachment-payload-store.ts";
import {
  admitAttachmentFiles,
  attachmentReservationBytes,
  chatAttachmentBatchBytes,
  type ChatAttachmentLimits,
} from "./chat-attachment-admission.ts";
import { resizeChatAttachmentImage } from "./chat-attachment-image.ts";

registerChatComposerEnglish();

const CHAT_ATTACHMENT_READ_TIMEOUT_MS = 15_000;

type ChatAttachmentReadDestination = {
  getAttachments: () => ChatAttachment[];
  onAttachmentsChange: (attachments: ChatAttachment[]) => void;
  onPendingReadsChange?: (delta: 1 | -1) => void;
};

export type ChatAttachmentRead = {
  attachment: ChatAttachment;
  state: "reading" | "ready" | "error";
  errorMessage?: string;
  progress?: number;
  preparation?: "offer" | "compressing";
  compress?: () => void;
  reservedBytes?: number;
  cancel?: () => void;
  restore?: (order: readonly string[], originalIds: ReadonlySet<string>) => void;
};

export class ChatAttachmentReadLifecycle {
  pendingReads = 0;
  revision = 0;
  failureCount = 0;
  private controller = new AbortController();
  private entries: ChatAttachmentRead[] = [];
  private ownerDestination?: ChatAttachmentReadDestination;

  constructor(private onChange: () => void) {}

  retarget(destination: ChatAttachmentReadDestination, notify: () => void): void {
    this.onChange = notify;
    this.ownerDestination = destination;
  }

  get destination(): ChatAttachmentReadDestination | undefined {
    return this.ownerDestination;
  }

  private notify(): void {
    this.revision += 1;
    this.onChange();
  }

  get readSignal(): AbortSignal {
    return this.controller.signal;
  }

  get videoPreparationStatus(): { message: string; busy: boolean } | undefined {
    if (this.entries.some((entry) => entry.preparation === "offer")) {
      return { message: t("chat.attachments.compressionRequired"), busy: false };
    }
    if (this.entries.some((entry) => entry.preparation === "compressing")) {
      return { message: t("chat.attachments.compressingVideo"), busy: true };
    }
    return undefined;
  }

  pendingBytes(limits: ChatAttachmentLimits | undefined): number {
    return this.entries.reduce(
      (total, entry) =>
        total +
        (entry.state === "reading"
          ? (entry.reservedBytes ??
            attachmentReservationBytes(
              entry.attachment.sizeBytes ?? 0,
              entry.attachment.mimeType,
              limits,
            ))
          : 0),
      0,
    );
  }

  updatePending(readSignal: AbortSignal, delta: 1 | -1): void {
    if (this.controller.signal !== readSignal) {
      return;
    }
    this.pendingReads = Math.max(0, this.pendingReads + delta);
    this.notify();
  }

  begin(
    files: readonly File[],
    attachments: ChatAttachment[],
    destination: ChatAttachmentReadDestination,
    limits?: ChatAttachmentLimits,
    stagedBytes = 0,
  ): ChatAttachmentRead[] {
    this.ownerDestination ??= destination;
    this.project(attachments);
    let total = stagedBytes;
    const entries = files.map((file): ChatAttachmentRead => {
      const reservedBytes = attachmentReservationBytes(
        file.size,
        file.type,
        limits,
        file.type.startsWith("video/") ? (limits?.maxBatchBytes ?? Infinity) - total : Infinity,
      );
      total += reservedBytes;
      return {
        reservedBytes,
        attachment: {
          id: generateAttachmentId(),
          origin: "file",
          mimeType: file.type || "application/octet-stream",
          fileName: file.name || undefined,
          sizeBytes: file.size,
        },
        state: "reading",
      };
    });
    this.entries.push(...entries);
    this.notify();
    return entries;
  }

  project(attachments: readonly ChatAttachment[]): readonly ChatAttachmentRead[] {
    const current = new Map(attachments.map((attachment) => [attachment.id, attachment]));
    this.entries = this.entries.filter((entry) => {
      const attachment = current.get(entry.attachment.id);
      if (attachment) {
        entry.attachment = attachment;
        current.delete(attachment.id);
      }
      return entry.state !== "ready" || attachment !== undefined;
    });
    for (const attachment of current.values()) {
      this.entries.push({ attachment, state: "ready" });
    }
    return this.entries;
  }

  reconcileRestoredOrder(attachments: readonly ChatAttachment[]): void {
    const previous = this.entries;
    const ready = new Map(
      this.project(attachments)
        .filter((entry) => entry.state === "ready")
        .map((entry) => [entry.attachment.id, entry]),
    );
    const ordered = attachments.flatMap(({ id }) => ready.get(id) ?? []);
    const oldReady = new Set(previous.filter((entry) => entry.state === "ready"));
    const positions = new Map(ordered.map((entry, index) => [entry, index]));
    const firstSurvivor = ordered.findIndex((entry) => oldReady.has(entry));
    const slots = new Map<number, ChatAttachmentRead[]>();
    let slot = firstSurvivor < 0 ? ordered.length : firstSurvivor;
    for (const entry of previous) {
      if (entry.state !== "ready") {
        const reserved = slots.get(slot);
        if (reserved) {
          reserved.push(entry);
        } else {
          slots.set(slot, [entry]);
        }
      } else {
        const position = positions.get(entry);
        if (position !== undefined) {
          slot = Math.max(slot, position + 1);
        }
      }
    }
    this.entries = [
      ...ordered.flatMap((entry, index) => [...(slots.get(index) ?? []), entry]),
      ...(slots.get(ordered.length) ?? []),
    ];
  }

  complete(entry: ChatAttachmentRead): void {
    if (!this.entries.includes(entry)) {
      return;
    }
    entry.state = "ready";
    entry.preparation = undefined;
    entry.compress = undefined;
    entry.cancel = undefined;
    entry.restore = undefined;
    this.notify();
  }

  fail(entry: ChatAttachmentRead): boolean {
    if (!this.entries.includes(entry)) {
      return false;
    }
    this.failureCount += 1;
    this.remove(entry);
    return true;
  }

  failCompression(entry: ChatAttachmentRead, message: string, retry: () => void): void {
    if (!this.entries.includes(entry)) {
      return;
    }
    this.failureCount += 1;
    entry.state = "error";
    entry.errorMessage = message;
    entry.preparation = undefined;
    entry.compress = retry;
    entry.cancel = undefined;
    this.notify();
  }

  retry(entry: ChatAttachmentRead, file: File, limits?: ChatAttachmentLimits): boolean {
    const destination = this.ownerDestination;
    if (!destination || !this.entries.includes(entry) || entry.state !== "error") {
      return false;
    }
    const stagedBytes =
      chatAttachmentBatchBytes(destination.getAttachments()) + this.pendingBytes(limits);
    if (admitAttachmentFiles([file], limits, stagedBytes, { compressVideos: true }).length === 0) {
      return false;
    }
    entry.reservedBytes = attachmentReservationBytes(
      file.size,
      file.type,
      limits,
      (limits?.maxBatchBytes ?? Infinity) - stagedBytes,
    );
    entry.state = "reading";
    entry.errorMessage = undefined;
    entry.compress = undefined;
    entry.progress = undefined;
    this.notify();
    return true;
  }

  updateProgress(entry: ChatAttachmentRead, fraction: number): void {
    if (!this.entries.includes(entry) || entry.state !== "reading") {
      return;
    }
    entry.progress = fraction;
    this.notify();
  }

  remove(entry: ChatAttachmentRead): void {
    this.entries = this.entries.filter((candidate) => candidate !== entry);
    entry.cancel?.();
    entry.cancel = undefined;
    this.notify();
  }

  restore(
    entry: ChatAttachmentRead,
    order: readonly string[],
    originalIds: ReadonlySet<string>,
  ): boolean {
    if (!this.ownerDestination || this.entries.includes(entry) || entry.state === "ready") {
      return false;
    }
    entry.state = "reading";
    entry.errorMessage = undefined;
    entry.progress = undefined;
    const at = order.indexOf(entry.attachment.id);
    const lookup = (id: string) =>
      this.entries.findIndex((candidate) => candidate.attachment.id === id);
    const next = order
      .slice(at + 1)
      .map(lookup)
      .find((index) => index >= 0);
    const previous = order
      .slice(0, at)
      .toReversed()
      .map(lookup)
      .find((index) => index >= 0);
    const fallback = this.entries.findIndex(
      (candidate) => !originalIds.has(candidate.attachment.id),
    );
    this.entries.splice(
      next ??
        (previous !== undefined ? previous + 1 : fallback < 0 ? this.entries.length : fallback),
      0,
      entry,
    );
    this.notify();
    return true;
  }

  abortReads(): void {
    const controller = this.controller;
    this.controller = new AbortController();
    this.entries = [];
    this.pendingReads = 0;
    controller.abort();
    this.ownerDestination = undefined;
    this.notify();
  }
}

export function readChatAttachmentFile(
  file: File,
  entry: ChatAttachmentRead,
  reads: ChatAttachmentReadLifecycle,
  props: {
    readSignal?: AbortSignal;
    attachmentLimits?: ChatAttachmentLimits;
    uploadConfig?: ApplicationConfigCapability;
  },
): void {
  const lifecycleSignal = reads.readSignal;
  const signal = props.readSignal ?? lifecycleSignal;
  if (signal.aborted) {
    reads.remove(entry);
    return;
  }
  entry.restore = (order, originalIds) => {
    if (!signal.aborted && !lifecycleSignal.aborted && reads.restore(entry, order, originalIds)) {
      readChatAttachmentFile(file, entry, reads, props);
    }
  };
  const reader = new FileReader();
  let preparedFile = file;
  const preparation = new AbortController();
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = (outcome: "error" | "aborted") => {
    finish(outcome);
    try {
      reader.abort();
    } catch {}
  };
  const finish = (
    outcome: "ready" | "error" | "aborted",
    failureMessage = "chat.attachments.readFailed",
    retryCompression?: () => void,
  ) => {
    if (settled) {
      return;
    }
    settled = true;
    preparation.abort();
    clearTimeout(timer);
    timer = undefined;
    entry.cancel = undefined;
    entry.compress = undefined;
    const destination = reads.destination;
    if (outcome === "ready" && !uploadsEnabled(props.uploadConfig)) {
      if (reads.fail(entry)) {
        showToast({
          message: uploadsDisabledMessage(),
          placement: "top-center",
          severity: "error",
        });
      }
    } else if (
      outcome === "ready" &&
      destination &&
      typeof reader.result === "string" &&
      !signal.aborted
    ) {
      const completedAttachment = registerChatAttachmentPayload({
        attachment: { ...entry.attachment, fileName: preparedFile.name },
        dataUrl: reader.result,
        file: preparedFile,
      });
      const ready = [...destination.getAttachments(), completedAttachment];
      const readyIds = new Set(ready.map(({ id }) => id));
      destination.onAttachmentsChange(
        reads
          .project(ready)
          .filter(({ attachment }) => readyIds.has(attachment.id))
          .map(({ attachment }) => attachment),
      );
      reads.complete(entry);
    } else if (outcome === "aborted" || signal.aborted) {
      reads.remove(entry);
    } else if (retryCompression) {
      reads.failCompression(entry, failureMessage, retryCompression);
    } else if (reads.fail(entry)) {
      showToast({ message: t(failureMessage), placement: "top-center", severity: "error" });
    }
    reads.destination?.onPendingReadsChange?.(-1);
  };
  const abort = () => cancel("aborted");
  const onTimeout = () => cancel("error");
  const setProcessing = (processing: boolean) => {
    clearTimeout(timer);
    timer =
      processing && !settled ? setTimeout(onTimeout, CHAT_ATTACHMENT_READ_TIMEOUT_MS) : undefined;
  };
  entry.cancel = abort;
  const listenerOptions = { signal: preparation.signal };
  listen(signal, "abort", abort, { ...listenerOptions, once: true });
  listen(reader, "error", () => finish("error"), listenerOptions);
  listen(reader, "abort", () => finish("aborted"), listenerOptions);
  listen(reader, "load", () => finish("ready"), listenerOptions);
  listen(
    reader,
    "progress",
    (event) => {
      if (!settled && event.lengthComputable && event.total > 0) {
        reads.updateProgress(entry, Math.min(1, Math.max(0, event.loaded / event.total)));
        if (timer !== undefined) {
          setProcessing(true);
        }
      }
    },
    listenerOptions,
  );
  reads.destination?.onPendingReadsChange?.(1);
  setProcessing(true);
  const readPreparedFile = (prepared: File) => {
    if (settled) {
      return;
    }
    if (
      prepared.size > (entry.reservedBytes ?? Infinity) ||
      admitAttachmentFiles([prepared], props.attachmentLimits, 0, { notify: false }).length === 0
    ) {
      finish(
        "error",
        prepared.size === 0
          ? "chat.attachments.readFailed"
          : file.type.startsWith("video/")
            ? "chat.attachments.compressionTooLarge"
            : "chat.attachments.tooLargeToast",
      );
      return;
    }
    preparedFile = prepared;
    entry.attachment = {
      ...entry.attachment,
      mimeType: prepared.type || "application/octet-stream",
      sizeBytes: prepared.size,
    };
    setProcessing(true);
    try {
      reader.readAsDataURL(prepared);
    } catch {
      finish("error");
    }
  };
  const videoLimit = entry.reservedBytes ?? props.attachmentLimits?.maxBytes;
  const imageLimit = props.attachmentLimits?.maxImageBytes;
  if (videoLimit !== undefined && file.type.startsWith("video/") && file.size > videoLimit) {
    setProcessing(false);
    entry.preparation = "offer";
    entry.compress = () => {
      if (settled || preparation.signal.aborted || !entry.compress) {
        return;
      }
      entry.compress = undefined;
      entry.preparation = "compressing";
      reads.updateProgress(entry, 0);
      void retryControlUiImport(() => import("./chat-attachment-video.ts"))
        .then(({ compressChatAttachmentVideo }) =>
          compressChatAttachmentVideo(file, videoLimit, preparation.signal, (progress) =>
            reads.updateProgress(entry, Math.max(entry.progress ?? 0, progress * 0.95)),
          ),
        )
        .then(readPreparedFile, (error: unknown) => {
          const reason = error instanceof Error ? error.message : "failed";
          const message =
            reason === "unsupported"
              ? "chat.attachments.compressionUnsupported"
              : reason === "too-large"
                ? "chat.attachments.compressionTooLarge"
                : "chat.attachments.compressionFailed";
          finish("error", message, () => {
            if (
              signal.aborted ||
              !uploadsEnabled(props.uploadConfig) ||
              !reads.retry(entry, file, props.attachmentLimits)
            ) {
              return;
            }
            readChatAttachmentFile(file, entry, reads, props);
            entry.compress?.();
          });
        });
    };
    reads.updateProgress(entry, 0);
  } else if (imageLimit !== undefined && file.type.startsWith("image/") && file.size > imageLimit) {
    void resizeChatAttachmentImage(file, imageLimit, preparation.signal, setProcessing).then(
      readPreparedFile,
      () => finish("error"),
    );
  } else {
    readPreparedFile(file);
  }
}
