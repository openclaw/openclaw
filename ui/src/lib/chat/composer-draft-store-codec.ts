import { isStringArray } from "@openclaw/normalization-core/record-coerce";
import { isSessionPermissionMode } from "../protocol-validators.generated/session-input.js";
import type {
  DurableComposerDraft,
  DurableComposerDraftAttachment,
  DurableComposerDraftScope,
  DurableQuestionDraft,
} from "./chat-types.ts";
import { readComposerAttachmentManifest } from "./composer-attachment-manifest.ts";
import { isChatGoalDraftMode, readPreviousInput, type StoredGoalDraft } from "./goal-draft.ts";
import { readHumanMentions } from "./human-mentions.ts";
import { isChatReplyTarget } from "./reply-target.ts";
import { readChatSelectionAnnotation } from "./selection-annotation.ts";

export type StoredDurableComposerDraft = Omit<DurableComposerDraft, "goalMode"> &
  StoredGoalDraft &
  DurableComposerDraftScope & {
    key: string;
    ownerKey: string;
    updatedAt: number;
    writeId: string;
    goalAttachmentCheckpoint?: { visible: number; original: number[] };
    pendingDictationIds?: readonly string[];
  };

function isStoredAttachment(value: unknown): value is DurableComposerDraftAttachment {
  if (!value || typeof value !== "object") {
    return false;
  }
  // SAFETY: IDB data is untrusted; every consumed field is validated below.
  const attachment = value as Partial<DurableComposerDraftAttachment>;
  return (
    attachment.blob instanceof Blob &&
    typeof attachment.mimeType === "string" &&
    (attachment.draftId === undefined || typeof attachment.draftId === "string") &&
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
  record.attachmentManifest = readComposerAttachmentManifest(record.attachmentManifest);
  const checkpoint = record.goalAttachmentCheckpoint;
  if (
    checkpoint !== undefined &&
    (record.goalMode?.action !== "edit" ||
      !checkpoint ||
      typeof checkpoint !== "object" ||
      !Number.isSafeInteger(checkpoint.visible) ||
      checkpoint.visible < 0 ||
      checkpoint.visible > record.attachments.length ||
      !Array.isArray(checkpoint.original) ||
      !checkpoint.original.every(
        (index) => Number.isSafeInteger(index) && index >= 0 && index < record.attachments!.length,
      ) ||
      new Set(checkpoint.original).size !== checkpoint.original.length)
  ) {
    record.goalAttachmentCheckpoint = undefined;
  }
  record.previousInput = readPreviousInput(record.goalMode, record.previousInput);
  // SAFETY: the complete stored shape and every attachment payload were validated above.
  return record as StoredDurableComposerDraft;
}
