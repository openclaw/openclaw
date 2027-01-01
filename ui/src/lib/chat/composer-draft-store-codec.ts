import { asOptionalObjectRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import { isSessionPermissionMode } from "../protocol-validators.generated/session-input.js";
import {
  attachmentBlob,
  isStoredAttachmentData,
  type StoredAttachment,
} from "./attachment-storage.ts";
import type {
  DurableComposerDraft,
  DurableComposerDraftScope,
  DurableQuestionDraft,
} from "./chat-types.ts";
import {
  isChatGoalDraftMode,
  readPreviousInput,
  restoreGoalDraft,
  type StoredGoalDraft,
} from "./goal-draft.ts";
import { readHumanMentions } from "./human-mentions.ts";
import { isRecordingTarget } from "./recording-target.ts";
import { isChatReplyTarget } from "./reply-target.ts";
import { readChatSelectionAnnotation } from "./selection-annotation.ts";

export const DRAFT_EXPIRY_MS = 7 * 24 * 60 * 60 * 1_000;

export type StoredDurableComposerDraft = Omit<
  DurableComposerDraft,
  "goalMode" | "attachments" | "goalAttachments"
> &
  StoredGoalDraft &
  DurableComposerDraftScope & {
    attachments: StoredAttachment[];
    goalAttachments?: StoredAttachment[];
    key: string;
    ownerKey: string;
    updatedAt: number;
    writeId: string;
    pendingDictationIds?: readonly string[];
  };

function isStoredAttachment(value: unknown): value is StoredAttachment {
  const attachment = asOptionalObjectRecord(value);
  return (
    attachment !== undefined &&
    isStoredAttachmentData(attachment.blob) &&
    typeof attachment.mimeType === "string" &&
    (attachment.recordedAudio === undefined || attachment.recordedAudio === true) &&
    (attachment.recordingTarget === undefined ||
      (attachment.recordedAudio === true && isRecordingTarget(attachment.recordingTarget))) &&
    (attachment.recordingRevision === undefined ||
      (attachment.recordedAudio === true && typeof attachment.recordingRevision === "string")) &&
    (attachment.origin === undefined ||
      attachment.origin === "paste" ||
      attachment.origin === "file")
  );
}

function isQuestionDraft(value: unknown): value is DurableQuestionDraft {
  if (!value || typeof value !== "object") {
    return false;
  }
  // SAFETY: Only validation reads this view; all draft fields and nested answers are checked below.
  const draft = value as Partial<DurableQuestionDraft>;
  return (
    typeof draft.itemId === "string" &&
    typeof draft.signature === "string" &&
    typeof draft.edited === "boolean" &&
    (draft.dismissed === undefined || typeof draft.dismissed === "boolean") &&
    (draft.reopenedAfterBoundary === undefined ||
      typeof draft.reopenedAfterBoundary === "string") &&
    Array.isArray(draft.answers) &&
    draft.answers.every(
      (answer) =>
        answer &&
        typeof answer === "object" &&
        typeof answer.freeText === "string" &&
        isStringArray(answer.selected),
    )
  );
}

export function parseStoredDraft(value: unknown): StoredDurableComposerDraft | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  // SAFETY: IDB data is untrusted; every required record field is validated below.
  const record = value as Partial<StoredDurableComposerDraft>;
  if (
    typeof record.key !== "string" ||
    typeof record.ownerKey !== "string" ||
    typeof record.gatewayOwner !== "string" ||
    typeof record.recoveryScope !== "string" ||
    typeof record.scopeKey !== "string" ||
    typeof record.updatedAt !== "number" ||
    typeof record.writeId !== "string" ||
    typeof record.text !== "string" ||
    (record.goalMode !== undefined && !isChatGoalDraftMode(record.goalMode)) ||
    (record.replyTarget !== undefined && !isChatReplyTarget(record.replyTarget)) ||
    typeof record.revision !== "number" ||
    !Number.isSafeInteger(record.revision) ||
    record.revision < 0 ||
    !Array.isArray(record.attachments) ||
    !record.attachments.every(isStoredAttachment) ||
    (record.goalAttachments !== undefined &&
      (!Array.isArray(record.goalAttachments) ||
        !record.goalAttachments.every(isStoredAttachment))) ||
    (record.questionDrafts !== undefined &&
      (!Array.isArray(record.questionDrafts) || !record.questionDrafts.every(isQuestionDraft))) ||
    (record.selectionAnnotations !== undefined &&
      (!Array.isArray(record.selectionAnnotations) ||
        !record.selectionAnnotations.every((annotation) =>
          readChatSelectionAnnotation(annotation),
        )))
  ) {
    return null;
  }
  if (
    record.attachmentVersion !== undefined &&
    (typeof record.attachmentVersion !== "string" || !record.attachmentVersion)
  ) {
    record.attachmentVersion = undefined;
  }
  if (record.permissionMode !== undefined && !isSessionPermissionMode(record.permissionMode)) {
    record.permissionMode = undefined;
  }
  if (!isStringArray(record.pendingDictationIds)) {
    record.pendingDictationIds = undefined;
  }
  const selection = record.modelSelection;
  if (
    selection !== undefined &&
    (!selection ||
      typeof selection !== "object" ||
      typeof selection.agentId !== "string" ||
      typeof selection.model !== "string" ||
      typeof selection.thinkingLevel !== "string" ||
      (selection.agentRuntime !== undefined && typeof selection.agentRuntime !== "string") ||
      (selection.cyberAccessProgram !== undefined &&
        selection.cyberAccessProgram !== "standard" &&
        selection.cyberAccessProgram !== "daybreak_blue" &&
        selection.cyberAccessProgram !== "daybreak_red"))
  ) {
    record.modelSelection = undefined;
  } else if (selection) {
    record.modelSelection = {
      agentId: selection.agentId,
      model: selection.model,
      agentRuntime: selection.agentRuntime,
      thinkingLevel: selection.thinkingLevel,
      cyberAccessProgram: selection.cyberAccessProgram,
    };
  }
  record.mentions = readHumanMentions(record.text, record.mentions);
  record.previousInput = readPreviousInput(record.goalMode, record.previousInput);
  // SAFETY: the complete stored shape and every attachment payload were validated above.
  return record as StoredDurableComposerDraft;
}

export function isActiveDraft(
  record: StoredDurableComposerDraft,
  purpose: "presence" | "retention",
): boolean {
  return Boolean(
    record.text ||
    record.goalMode ||
    record.replyTarget ||
    record.attachments.length > 0 ||
    record.questionDrafts?.length ||
    record.selectionAnnotations?.length ||
    (purpose === "retention" && (record.modelSelection || record.permissionMode)),
  );
}

function restoreStoredDraft(
  current: StoredDurableComposerDraft,
): DurableComposerDraft & { writeId: string } {
  const blobs = new Map<ArrayBuffer | Blob, Blob>();
  const readStoredAttachment = ({ blob, ...metadata }: StoredAttachment) => {
    const restored = blobs.get(blob) ?? attachmentBlob(blob, metadata.mimeType);
    blobs.set(blob, restored);
    return { ...metadata, blob: restored };
  };
  return {
    revision: current.revision,
    ...(current.attachmentVersion !== undefined
      ? { attachmentVersion: current.attachmentVersion }
      : {}),
    writeId: current.writeId,
    text: current.text,
    ...(current.mentions?.length ? { mentions: current.mentions } : {}),
    ...(current.goalMode ? { goalMode: restoreGoalDraft(current) } : {}),
    ...(current.replyTarget ? { replyTarget: current.replyTarget } : {}),
    ...(current.modelSelection ? { modelSelection: current.modelSelection } : {}),
    ...(current.permissionMode ? { permissionMode: current.permissionMode } : {}),
    attachments: current.attachments.map(readStoredAttachment),
    ...(current.goalAttachments
      ? { goalAttachments: current.goalAttachments.map(readStoredAttachment) }
      : {}),
    ...(current.questionDrafts?.length ? { questionDrafts: current.questionDrafts } : {}),
    ...(current.selectionAnnotations?.length
      ? { selectionAnnotations: current.selectionAnnotations }
      : {}),
  };
}

export function storedDraftResult(current: StoredDurableComposerDraft | null) {
  if (!current || !isActiveDraft(current, "retention")) {
    return {
      status: "not-found" as const,
      ...(current ? { revision: current.revision, writeId: current.writeId } : {}),
      ...(current?.pendingDictationIds?.length
        ? { pendingDictationIds: current.pendingDictationIds }
        : {}),
    };
  }
  return {
    status: "found" as const,
    ...(current.pendingDictationIds?.length
      ? { pendingDictationIds: current.pendingDictationIds }
      : {}),
    draft: restoreStoredDraft(current),
  };
}
