import type { ApplicationConfigCapability } from "../../../app/config.ts";
import { retryControlUiImport } from "../../../app/stale-chunk-reload.ts";
import { t } from "../../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import type { ChatAttachment, ChatGoalDraftMode } from "../../../lib/chat/chat-types.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { showToast } from "../../../lib/toast.ts";
import { uploadsEnabled, uploadsDisabledMessage } from "../../../lib/uploads.ts";
import {
  generateAttachmentId,
  getChatAttachmentDataUrl,
  registerChatAttachmentPayload,
} from "../attachment-payload-store.ts";
import { canAdmitBrowserAnnotation } from "../browser-annotation-admission.ts";
import {
  goalEditAttachmentReads,
  type AttachmentReadSelection,
  type GoalReadSlot,
} from "../chat-goal-attachment-checkpoint.ts";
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
  waitForAttachmentMetadata?: () => Promise<boolean> | undefined;
  attachmentLimits?: ChatAttachmentLimits;
  uploadConfig?: ApplicationConfigCapability;
  readSignal?: AbortSignal;
};

type AttachmentRecoveryBudget = {
  goalMode: () => ChatGoalDraftMode | null | undefined;
  missingAttachments: (ready: readonly ChatAttachment[]) => readonly ChatAttachment[] | undefined;
};

export type ChatAttachmentRead = {
  attachment: ChatAttachment;
  state: "waiting" | "reading" | "ready" | "error";
  errorMessage?: string;
  progress?: number;
  preparation?: "offer" | "compressing";
  compress?: () => void;
  selection?: AttachmentReadSelection;
  cancel?: () => void;
};

function canResumeSelection(
  selection: AttachmentReadSelection | undefined,
): selection is AttachmentReadSelection {
  return Boolean(
    selection?.file || (selection?.acquisitionSignal && !selection.acquisitionSignal.aborted),
  );
}

export class ChatAttachmentReadLifecycle {
  pendingReads = 0;
  revision = 0;
  failureCount = 0;
  private controller = new AbortController();
  private entries: ChatAttachmentRead[] = [];
  private ownerDestination?: ChatAttachmentReadDestination;

  constructor(
    private onChange: () => void,
    private recoveryBudget?: AttachmentRecoveryBudget,
  ) {}

  retarget(
    destination: ChatAttachmentReadDestination,
    notify: () => void,
    recoveryBudget?: AttachmentRecoveryBudget,
  ): void {
    this.onChange = notify;
    this.ownerDestination = destination;
    this.recoveryBudget = recoveryBudget;
    if (this.entries.some(({ state }) => state === "waiting")) {
      queueMicrotask(() => {
        if (this.ownerDestination === destination) {
          this.resumeWaiting(destination);
        }
      });
    }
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

  private retainedAttachments(attachments: readonly ChatAttachment[]): Map<string, ChatAttachment> {
    const goal = this.recoveryBudget?.goalMode();
    const ready = new Map(attachments.map((attachment) => [attachment.id, attachment]));
    if (goal?.action === "edit") {
      for (const original of goal.previousDraft.chatAttachments ?? []) {
        if (!ready.has(original.id)) {
          ready.set(original.id, original);
        }
      }
    }
    return ready;
  }

  annotationAttachments(
    attachments: readonly ChatAttachment[],
    admittingId?: string,
  ): readonly ChatAttachment[] {
    const retained = this.retainedAttachments(attachments);
    for (const attachment of this.recoveryBudget?.missingAttachments([...retained.values()]) ??
      []) {
      retained.set(attachment.id, attachment);
    }
    for (const { attachment } of this.reservations(attachments, admittingId)) {
      retained.set(attachment.id, attachment);
    }
    if (admittingId !== undefined) {
      retained.delete(admittingId);
    }
    return [...retained.values()];
  }

  stagedBytes(
    attachments: readonly ChatAttachment[],
    limits: ChatAttachmentLimits | undefined,
    replacingId?: string,
  ): number {
    const ready = this.retainedAttachments(attachments);
    const missing = this.recoveryBudget
      ? this.recoveryBudget.missingAttachments([...ready.values()])
      : [];
    const missingBytes = missing === undefined ? Infinity : chatAttachmentBatchBytes(missing);
    if (replacingId !== undefined) {
      ready.delete(replacingId);
    }
    const admitted = new Set(ready.keys());
    if (replacingId !== undefined) {
      admitted.add(replacingId);
    }
    let bytes = missingBytes + chatAttachmentBatchBytes([...ready.values()]);
    for (const { attachment, selection } of this.reservations(attachments, replacingId)) {
      if (!admitted.has(attachment.id)) {
        bytes +=
          selection?.reservedBytes ??
          (selection?.file
            ? this.reservation(selection.file, limits, bytes)
            : selection
              ? Infinity
              : attachmentReservationBytes(attachment.sizeBytes ?? 0, attachment.mimeType, limits));
        admitted.add(attachment.id);
      }
    }
    return bytes;
  }

  private reservations(attachments: readonly ChatAttachment[], admittingId?: string) {
    const current = new Map(this.project(attachments).map((entry) => [entry.attachment.id, entry]));
    const goal = this.recoveryBudget?.goalMode();
    const slots = goal?.action === "edit" ? goalEditAttachmentReads.get(goal) : undefined;
    const entries: ChatAttachmentRead[] = [];
    for (const { id, selection } of slots ?? []) {
      const entry = current.get(id);
      current.delete(id);
      if (entry) {
        entries.push(entry);
      } else if (canResumeSelection(selection)) {
        entries.push({
          attachment: this.newAttachment(selection, id),
          state: "waiting",
          selection,
        });
      }
    }
    entries.push(...current.values());
    const position = entries.findIndex(({ attachment }) => attachment.id === admittingId);
    return entries.filter(
      ({ state, selection, attachment }, index) =>
        attachment.id !== admittingId &&
        (state === "reading" ||
          (selection?.reservedBytes !== undefined &&
            (state === "waiting" || slots?.some(({ id }) => id === attachment.id))) ||
          (state === "waiting" && (position < 0 || index < position))),
    );
  }

  updatePending(readSignal: AbortSignal, delta: 1 | -1): void {
    if (this.controller.signal !== readSignal) {
      return;
    }
    this.pendingReads = Math.max(0, this.pendingReads + delta);
    this.notify();
  }

  waitForAdmission(
    selections: readonly AttachmentReadSelection[],
    destination: ChatAttachmentReadDestination,
  ): boolean {
    const owner = this.ownerDestination?.waitForAttachmentMetadata
      ? this.ownerDestination
      : destination;
    const waiting = owner.waitForAttachmentMetadata?.();
    if (!waiting) {
      return false;
    }
    this.ownerDestination = owner;
    this.project(owner.getAttachments());
    for (const selection of selections) {
      this.entries.push({
        attachment: this.newAttachment(selection),
        state: "waiting",
        selection,
      });
    }
    this.pendingReads += selections.length;
    this.notify();
    this.resumeWaiting(owner, waiting);
    return true;
  }

  private newAttachment(
    { file, browserAnnotation }: AttachmentReadSelection,
    id = generateAttachmentId(),
  ): ChatAttachment {
    return {
      id,
      origin: "file",
      mimeType: file?.type || "application/octet-stream",
      fileName: file?.name || undefined,
      sizeBytes: file?.size,
      ...(browserAnnotation ? { browserAnnotation } : {}),
    };
  }

  private reservation(
    file: File,
    limits: ChatAttachmentLimits | undefined,
    stagedBytes: number,
  ): number {
    return attachmentReservationBytes(
      file.size,
      file.type,
      limits,
      file.type.startsWith("video/") ? (limits?.maxBatchBytes ?? Infinity) - stagedBytes : Infinity,
    );
  }

  resumeWaiting(destination = this.ownerDestination, waiting?: Promise<boolean> | null) {
    if (!destination || !this.entries.some(({ state }) => state === "waiting")) {
      return;
    }
    const metadata = waiting === undefined ? destination.waitForAttachmentMetadata?.() : waiting;
    const signal = this.readSignal;
    const resume = (current: boolean) => {
      if (signal.aborted || this.ownerDestination !== destination) {
        return;
      }
      for (const entry of this.entries) {
        const selection = entry.selection;
        if (entry.state !== "waiting" || !selection) {
          continue;
        }
        const { file, browserAnnotation } = selection;
        if (!file) {
          continue;
        }
        const limits = destination.attachmentLimits;
        const ready = destination.getAttachments();
        const bytes = this.stagedBytes(ready, limits, entry.attachment.id);
        if (!current || !Number.isFinite(bytes)) {
          continue;
        }
        const refusal = !uploadsEnabled(destination.uploadConfig)
          ? "chat.attachments.uploadsDisabled"
          : browserAnnotation &&
              !canAdmitBrowserAnnotation(
                this.annotationAttachments(ready, entry.attachment.id),
                browserAnnotation.modelContext,
              )
            ? "chat.composer.browserAnnotationLimit"
            : !admitAttachmentFiles([file], limits, bytes, {
                  resizeImages: !browserAnnotation,
                  compressVideos: !browserAnnotation,
                  notify: false,
                }).length
              ? file.size === 0
                ? "chat.attachments.emptyFile"
                : "chat.attachments.tooLargeToast"
              : undefined;
        if (refusal) {
          this.pendingReads -= 1;
          entry.state = "error";
          entry.errorMessage = refusal;
          const goal = this.recoveryBudget?.goalMode();
          const slot =
            goal && goalEditAttachmentReads.get(goal)?.find(({ id }) => id === entry.attachment.id);
          if (slot) {
            slot.selection = undefined;
          }
          this.failureCount += 1;
          this.notify();
          continue;
        }
        selection.reservedBytes = Math.min(
          selection.reservedBytes ?? Infinity,
          this.reservation(file, limits, bytes),
        );
        entry.state = "reading";
        this.pendingReads -= 1;
        readChatAttachmentFile(file, entry, this, destination);
      }
    };
    if (metadata) {
      void metadata.then(resume);
    } else {
      resume(true);
    }
  }

  private bindAcquisition(entry: ChatAttachmentRead): void {
    const signal = entry.selection?.acquisitionSignal;
    if (!signal || entry.selection?.file) {
      return;
    }
    entry.cancel = listen(signal, "abort", () => this.remove(entry), {
      once: true,
      signal: this.readSignal,
    });
  }

  beginAcquisition(
    destination: ChatAttachmentReadDestination,
    acquisitionSignal: AbortSignal,
  ): ChatAttachmentRead {
    this.ownerDestination ??= destination;
    this.project(destination.getAttachments());
    const selection: AttachmentReadSelection = { acquisitionSignal };
    const entry: ChatAttachmentRead = {
      attachment: this.newAttachment(selection),
      state: "reading",
      selection,
    };
    this.entries.push(entry);
    this.bindAcquisition(entry);
    this.notify();
    return entry;
  }

  completeAcquisition(entry: ChatAttachmentRead, file: File): void {
    if (!entry.selection) {
      return;
    }
    entry.selection.file = file;
    for (const current of this.entries) {
      if (current.selection === entry.selection) {
        current.cancel?.();
        current.cancel = undefined;
        current.attachment = this.newAttachment(entry.selection, current.attachment.id);
        if (current.state === "reading") {
          current.state = "waiting";
          this.pendingReads += 1;
        }
      }
    }
    this.resumeWaiting();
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
      const reservedBytes = this.reservation(file, limits, total);
      total += reservedBytes;
      return {
        selection: { file, reservedBytes },
        attachment: this.newAttachment({ file }),
        state: "reading",
      };
    });
    this.entries.push(...entries);
    this.notify();
    return entries;
  }

  checkpoint(attachments: readonly ChatAttachment[]): GoalReadSlot[] {
    return this.project(attachments).map((entry) => ({
      id: entry.attachment.id,
      selection: entry.selection,
    }));
  }

  restoreCheckpoint(
    slots: readonly GoalReadSlot[],
    attachments: ChatAttachment[],
    originals: ReadonlySet<string>,
    props: ChatAttachmentReadDestination,
  ): ChatAttachment[] {
    const ready = new Map(attachments.map((attachment) => [attachment.id, attachment]));
    const current = new Map(this.project(attachments).map((entry) => [entry.attachment.id, entry]));
    let restored = 0;
    const select = (id: string) => {
      const entry = current.get(id);
      current.delete(id);
      return entry ?? [];
    };
    const prior = slots.flatMap(({ id, selection }): ChatAttachmentRead | ChatAttachmentRead[] => {
      if (current.has(id)) {
        return select(id);
      }
      if (!canResumeSelection(selection) || !uploadsEnabled(props.uploadConfig)) {
        return [];
      }
      restored += 1;
      const entry: ChatAttachmentRead = {
        attachment: this.newAttachment(selection, id),
        state: "waiting",
        selection,
      };
      this.bindAcquisition(entry);
      return entry;
    });
    this.entries = [
      ...attachments.filter(({ id }) => originals.has(id)).flatMap(({ id }) => select(id)),
      ...prior,
      ...current.values(),
    ];
    const ordered = this.entries.flatMap(({ attachment }) => ready.get(attachment.id) ?? []);
    if (restored) {
      this.pendingReads += restored;
      this.ownerDestination = props;
      const waiting = !Number.isFinite(this.stagedBytes(attachments, props.attachmentLimits))
        ? props.waitForAttachmentMetadata?.()
        : undefined;
      this.resumeWaiting(props, waiting ?? null);
    }
    return ordered;
  }

  project(attachments: readonly ChatAttachment[]): readonly ChatAttachmentRead[] {
    const current = new Map(attachments.map((attachment) => [attachment.id, attachment]));
    this.entries = this.entries.filter((entry) => {
      const attachment = current.get(entry.attachment.id);
      if (attachment) {
        entry.attachment = attachment;
        current.delete(attachment.id);
      }
      return entry.selection !== undefined || attachment !== undefined;
    });
    for (const attachment of current.values()) {
      const missing =
        !getChatAttachmentDataUrl(attachment) &&
        !attachment.selectionAnnotation &&
        !attachment.workContext;
      this.entries.push({
        attachment,
        state: missing ? "error" : "ready",
        ...(missing ? { errorMessage: "chat.attachments.savedFileUnavailable" } : {}),
      });
    }
    return this.entries;
  }

  reconcileRestoredOrder(attachments: readonly ChatAttachment[]): void {
    const previous = this.entries;
    const ids = new Set(attachments.map(({ id }) => id));
    const ready = new Map(
      this.project(attachments)
        .filter((entry) => ids.has(entry.attachment.id))
        .map((entry) => [entry.attachment.id, entry]),
    );
    const ordered = attachments.flatMap(({ id }) => ready.get(id) ?? []);
    const oldReady = new Set(previous.filter((entry) => ids.has(entry.attachment.id)));
    const positions = new Map(ordered.map((entry, index) => [entry, index]));
    const firstSurvivor = ordered.findIndex((entry) => oldReady.has(entry));
    const slots = new Map<number, ChatAttachmentRead[]>();
    let slot = firstSurvivor < 0 ? ordered.length : firstSurvivor;
    for (const entry of previous) {
      if (entry.selection && !positions.has(entry)) {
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
    entry.selection = undefined;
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
    if (
      !destination ||
      !entry.selection ||
      !this.entries.includes(entry) ||
      entry.state !== "error"
    ) {
      return false;
    }
    const stagedBytes = this.stagedBytes(destination.getAttachments(), limits, entry.attachment.id);
    if (admitAttachmentFiles([file], limits, stagedBytes, { compressVideos: true }).length === 0) {
      return false;
    }
    entry.selection.reservedBytes = this.reservation(file, limits, stagedBytes);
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
    if (entry.state === "waiting" && this.entries.includes(entry)) {
      this.pendingReads -= 1;
    }
    this.entries = this.entries.filter((candidate) => candidate !== entry);
    entry.cancel?.();
    entry.cancel = undefined;
    this.notify();
  }

  retireBrowserAnnotations(): void {
    for (const entry of this.entries) {
      if (entry.state !== "ready" && entry.attachment.browserAnnotation) {
        this.remove(entry);
      }
    }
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
      prepared.size > (entry.selection?.reservedBytes ?? Infinity) ||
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
  const videoLimit = entry.selection?.reservedBytes ?? props.attachmentLimits?.maxBytes;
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
