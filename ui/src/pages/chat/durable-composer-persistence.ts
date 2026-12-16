import { readChatWorkContext } from "../../../../src/chat/work-context.js";
import { readBlobAsDataUrl } from "../../lib/blob-data-url.ts";
import type {
  ChatAttachment,
  ChatGoalDraftMode,
  DurableComposerDraftAttachment,
} from "../../lib/chat/chat-types.ts";
import type {
  DurableComposerDraft,
  DurableComposerDraftScope,
  writeDurableComposerDraft,
} from "../../lib/chat/composer-draft-store.runtime.ts";
import { readChatSelectionAnnotation } from "../../lib/chat/selection-annotation.ts";
import {
  generateAttachmentId,
  getChatAttachmentBlob,
  snapshotChatAttachments,
} from "./attachment-payload-store.ts";

export type DurableChatComposerSnapshot = Omit<
  DurableComposerDraft,
  "attachments" | "questionDrafts"
> &
  Parameters<typeof writeDurableComposerDraft>[2] & {
    scope: DurableComposerDraftScope;
    storedAttachments: DurableComposerDraftAttachment[] | null;
  };

type RestoreBaseline = {
  scope: DurableComposerDraftScope;
  latestRevision: number;
  attachmentVersion?: string;
  goalMode?: ChatGoalDraftMode;
  signature: string;
};

type RestoredDraft = Pick<
  DurableComposerDraft,
  "revision" | "attachmentVersion" | "text" | "mentions" | "goalMode" | "replyTarget"
> & {
  attachments: ChatAttachment[];
  writeId?: string;
};

const reportedStorageOwners = new Set<string>();

let durableComposerStore: Promise<typeof import("../../lib/chat/composer-draft-store.runtime.ts")>;
export const loadDurableComposerStore = () =>
  (durableComposerStore ??= import("../../lib/chat/composer-draft-store.runtime.ts"));

export function durableComposerScopeIdentity(scope: DurableComposerDraftScope): string {
  return JSON.stringify([scope.gatewayOwner, scope.recoveryScope, scope.scopeKey]);
}

export function reportDurableComposerStorageError(
  scope: DurableComposerDraftScope,
  onStorageError: () => void,
) {
  const owner = JSON.stringify([scope.gatewayOwner, scope.recoveryScope]);
  if (reportedStorageOwners.has(owner)) {
    return;
  }
  reportedStorageOwners.add(owner);
  onStorageError();
}

export function captureDurableChatAttachments(
  attachments: readonly ChatAttachment[],
  cache = true,
): DurableComposerDraftAttachment[] | null {
  const stored: DurableComposerDraftAttachment[] = [];
  for (const attachment of attachments) {
    const blob = getChatAttachmentBlob(attachment, cache);
    if (!blob) {
      return null;
    }
    stored.push({
      blob,
      mimeType: attachment.mimeType,
      ...(attachment.origin ? { origin: attachment.origin } : {}),
      ...(attachment.fileName ? { fileName: attachment.fileName } : {}),
      ...(typeof attachment.sizeBytes === "number" ? { sizeBytes: attachment.sizeBytes } : {}),
      ...(attachment.browserAnnotation ? { browserAnnotation: attachment.browserAnnotation } : {}),
      ...(attachment.selectionAnnotation
        ? { selectionAnnotation: attachment.selectionAnnotation }
        : {}),
      ...(attachment.workContext ? { workContext: attachment.workContext } : {}),
    });
  }
  return stored;
}

export async function hydrateDurableComposerAttachments(
  stored: readonly DurableComposerDraftAttachment[],
): Promise<ChatAttachment[]> {
  const restored = await Promise.all(
    stored.map(async ({ blob, selectionAnnotation, ...metadata }) => {
      if (metadata.workContext !== undefined && !readChatWorkContext(metadata.workContext)) {
        return undefined;
      }
      const annotation = readChatSelectionAnnotation(selectionAnnotation);
      const source =
        blob.type === metadata.mimeType ? blob : blob.slice(0, blob.size, metadata.mimeType);
      return {
        ...metadata,
        id: generateAttachmentId(),
        ...(annotation ? { selectionAnnotation: annotation } : {}),
        dataUrl: await readBlobAsDataUrl(source),
      };
    }),
  );
  return restored.filter((attachment) => attachment !== undefined);
}

export async function writeDurableComposerSnapshot(snapshot: DurableChatComposerSnapshot) {
  const { writeDurableComposerDraft } = await loadDurableComposerStore();
  const payloadUnavailable = snapshot.storedAttachments === null;
  const preserveText = !payloadUnavailable || snapshot.consumeDictation !== undefined;
  const result = await writeDurableComposerDraft(
    snapshot.scope,
    {
      revision: snapshot.revision,
      ...(snapshot.attachmentVersion !== undefined
        ? { attachmentVersion: snapshot.attachmentVersion }
        : {}),
      text: preserveText ? snapshot.text : "",
      ...(snapshot.mentions?.length && preserveText ? { mentions: snapshot.mentions } : {}),
      ...(snapshot.goalMode ? { goalMode: snapshot.goalMode } : {}),
      ...(snapshot.replyTarget ? { replyTarget: snapshot.replyTarget } : {}),
      ...(snapshot.modelSelection ? { modelSelection: snapshot.modelSelection } : {}),
      ...(snapshot.permissionMode ? { permissionMode: snapshot.permissionMode } : {}),
      attachments: snapshot.storedAttachments ?? [],
      ...(snapshot.goalAttachmentCheckpoint && !payloadUnavailable
        ? { goalAttachmentCheckpoint: snapshot.goalAttachmentCheckpoint }
        : {}),
    },
    {
      expectedRevision: snapshot.expectedRevision,
      ...(snapshot.expectedWriteId ? { expectedWriteId: snapshot.expectedWriteId } : {}),
      ...(snapshot.expectedWriteIds?.length ? { expectedWriteIds: snapshot.expectedWriteIds } : {}),
      writeId: snapshot.writeId,
      ...(snapshot.consumeDictation ? { consumeDictation: snapshot.consumeDictation } : {}),
    },
  );
  return { result, payloadUnavailable };
}

export class DurableChatComposerPersistence {
  private restoreGeneration = 0;
  private restoredScopeKey = "";
  restoring: Promise<void> = Promise.resolve();

  constructor(
    private readonly onStorageError: (operation: "save" | "restore") => void,
    private readonly onConflict: () => void,
  ) {}

  private reportSaveError(scope: DurableComposerDraftScope) {
    reportDurableComposerStorageError(scope, () => this.onStorageError("save"));
  }

  resetRestoreScope() {
    this.restoreGeneration += 1;
    this.restoredScopeKey = "";
  }

  async persist(snapshot: DurableChatComposerSnapshot) {
    const { result, payloadUnavailable } = await writeDurableComposerSnapshot(snapshot);
    if (payloadUnavailable) {
      this.reportSaveError(snapshot.scope);
    }
    if (result.status === "storage-failed" || result.status === "payload-too-large") {
      this.reportSaveError(snapshot.scope);
    } else if (result.status === "conflict") {
      this.resetRestoreScope();
      this.onConflict();
    }
    return (
      !payloadUnavailable &&
      (result.status === "persisted" || result.status === "payload-too-large")
    );
  }

  async retire(scope: DurableComposerDraftScope, minimumRevision: number) {
    this.resetRestoreScope();
    const { retireDurableComposerDraft } = await loadDurableComposerStore();
    const result = await retireDurableComposerDraft(scope, minimumRevision);
    if (result.status === "storage-failed") {
      this.reportSaveError(scope);
    }
  }

  restore(
    scope: DurableComposerDraftScope,
    prepare: () => Omit<RestoreBaseline, "scope"> & {
      onCurrentWins: (storedRevision: number) => void;
    },
    current: () => { scope: DurableComposerDraftScope | null; signature: string; revision: number },
    apply: (draft: RestoredDraft) => void,
  ) {
    const scopeIdentity = durableComposerScopeIdentity(scope);
    if (this.restoredScopeKey === scopeIdentity) {
      return;
    }
    const { onCurrentWins, ...prepared } = prepare();
    const baseline = { scope, ...prepared };
    this.restoredScopeKey = scopeIdentity;
    const generation = ++this.restoreGeneration;
    const isCurrent = () => {
      const active = current();
      return (
        generation === this.restoreGeneration &&
        active.scope?.gatewayOwner === baseline.scope.gatewayOwner &&
        active.scope.recoveryScope === baseline.scope.recoveryScope &&
        active.scope.scopeKey === baseline.scope.scopeKey &&
        active.signature === baseline.signature &&
        active.revision === baseline.latestRevision
      );
    };
    this.restoring = (async () => {
      const { readDurableComposerDraft, prepareDurableComposerRecovery } =
        await loadDurableComposerStore();
      if (baseline.scope.scopeKey.startsWith("chat:v3:")) {
        const recovery = await prepareDurableComposerRecovery(baseline.scope);
        if (recovery.status === "storage-failed") {
          return;
        }
      }
      const result = await readDurableComposerDraft(baseline.scope);
      if (result.status === "storage-failed") {
        if (isCurrent()) {
          this.onStorageError("restore");
        }
        return;
      }
      const revision = result.status === "found" ? result.draft.revision : result.revision;
      const draft = result.status === "found" ? result.draft : undefined;
      const attachmentVersion = draft?.attachmentVersion ?? draft?.writeId;
      const sameAttachments =
        draft &&
        baseline.attachmentVersion !== undefined &&
        baseline.attachmentVersion === attachmentVersion;
      const localGoal = baseline.goalMode;
      const storedGoal = draft?.goalMode;
      const originalIds =
        localGoal?.action === "edit" ? localGoal.previousDraft.chatAttachmentIds : undefined;
      const storedIds =
        storedGoal?.action === "edit" ? storedGoal.previousDraft.chatAttachmentIds : undefined;
      const sameGoalCheckpoint = Boolean(
        localGoal?.action === "edit" &&
        storedGoal?.action === "edit" &&
        localGoal.previousDraft.chatAttachments === undefined &&
        localGoal.goalId === storedGoal.goalId &&
        localGoal.sessionId === storedGoal.sessionId &&
        draft?.goalAttachmentCheckpoint &&
        originalIds?.length &&
        originalIds.length === storedIds?.length &&
        originalIds.every((id, index) => id === storedIds?.[index]),
      );
      if (
        revision === undefined ||
        (revision < baseline.latestRevision && !sameAttachments && !sameGoalCheckpoint)
      ) {
        if (isCurrent()) {
          onCurrentWins(revision ?? 0);
        }
        return;
      }
      let attachments: ChatAttachment[] = [];
      if (draft) {
        try {
          attachments = await hydrateDurableComposerAttachments(draft.attachments);
        } catch {
          if (isCurrent()) {
            this.onStorageError("restore");
          }
          return;
        }
      }
      if (!isCurrent()) {
        return;
      }
      let goalMode = draft?.goalMode;
      const checkpoint = draft?.goalAttachmentCheckpoint;
      if (
        goalMode?.action === "edit" &&
        checkpoint &&
        attachments.length === draft?.attachments.length
      ) {
        goalMode = {
          ...goalMode,
          previousDraft: {
            ...goalMode.previousDraft,
            chatAttachments: snapshotChatAttachments(
              checkpoint.original.map((index) => attachments[index]!),
            ),
            chatAttachmentIds:
              goalMode.previousDraft.chatAttachmentIds ??
              checkpoint.original.map((index) => attachments[index]!.id),
          },
        };
        attachments = attachments.slice(0, checkpoint.visible);
      } else if (goalMode?.action === "edit") {
        const original = goalMode.previousDraft.chatAttachmentIds === undefined ? attachments : [];
        goalMode = {
          ...goalMode,
          previousDraft: {
            ...goalMode.previousDraft,
            chatAttachments: snapshotChatAttachments(original),
            chatAttachmentIds:
              goalMode.previousDraft.chatAttachmentIds ?? original.map(({ id }) => id),
          },
        };
      }
      if (revision < baseline.latestRevision && !sameAttachments && sameGoalCheckpoint) {
        attachments = [];
      }
      apply({
        revision,
        writeId: result.status === "found" ? result.draft.writeId : result.writeId,
        attachmentVersion,
        text: draft ? draft.text : "",
        ...(draft?.mentions ? { mentions: draft.mentions } : {}),
        ...(goalMode ? { goalMode } : {}),
        ...(draft?.replyTarget ? { replyTarget: draft.replyTarget } : {}),
        attachments,
      });
    })();
  }
}
