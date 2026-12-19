import { readChatWorkContext } from "../../../../src/chat/work-context.js";
import { readBlobAsDataUrl } from "../../lib/blob-data-url.ts";
import type { StoredAttachment } from "../../lib/chat/attachment-storage.ts";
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
  getChatAttachmentStorageData,
} from "./attachment-payload-store.ts";
import { chatAttachmentPayloadSignature, readChatAttachmentSelection } from "./composer-draft.ts";

export type DurableChatComposerSnapshot = Omit<
  DurableComposerDraft,
  "attachments" | "questionDrafts" | "goalPreviousAttachments"
> &
  Parameters<typeof writeDurableComposerDraft>[2] & {
    scope: DurableComposerDraftScope;
    storedAttachments: StoredAttachment[] | null;
    storedGoalPreviousAttachments?: Array<number | StoredAttachment> | null;
  };

type RestoreBaseline = {
  scope: DurableComposerDraftScope;
  latestRevision: number;
  attachmentVersion?: string;
  goalMode?: ChatGoalDraftMode;
  snapshot?: Pick<
    DurableChatComposerSnapshot,
    "storedAttachments" | "storedGoalPreviousAttachments"
  >;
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

function captureDurableChatAttachment(attachment: ChatAttachment): StoredAttachment | null {
  const blob = getChatAttachmentStorageData(attachment);
  if (!blob) {
    return null;
  }
  return {
    blob,
    draftId: attachment.draftId ?? attachment.id,
    mimeType: attachment.mimeType,
    ...(attachment.origin ? { origin: attachment.origin } : {}),
    ...(attachment.fileName ? { fileName: attachment.fileName } : {}),
    ...(typeof attachment.sizeBytes === "number" ? { sizeBytes: attachment.sizeBytes } : {}),
    ...(attachment.browserAnnotation ? { browserAnnotation: attachment.browserAnnotation } : {}),
    ...(attachment.selectionAnnotation
      ? { selectionAnnotation: attachment.selectionAnnotation }
      : {}),
    ...(attachment.workContext ? { workContext: attachment.workContext } : {}),
  };
}

export function captureDurableChatAttachments(
  attachments: readonly ChatAttachment[],
): StoredAttachment[] | null {
  const stored: StoredAttachment[] = [];
  for (const attachment of attachments) {
    getChatAttachmentBlob(attachment);
    const entry = captureDurableChatAttachment(attachment);
    if (!entry) {
      return null;
    }
    stored.push(entry);
  }
  return stored;
}

export function captureDurableGoalPreviousAttachments(
  goalMode: ChatGoalDraftMode | null | undefined,
  attachments: readonly ChatAttachment[],
  previous?: DurableChatComposerSnapshot,
): Array<number | StoredAttachment> | null | undefined {
  if (goalMode?.action !== "edit" || !goalMode.previousDraft.chatAttachments) {
    return undefined;
  }
  const originals = goalMode.previousDraft.chatAttachments;
  const previousStored =
    previous?.goalMode?.action === "edit" &&
    previous.goalMode.previousDraft.chatAttachments === originals
      ? previous.storedGoalPreviousAttachments
      : undefined;
  const indices = new Map(attachments.map(({ id, draftId }, index) => [draftId ?? id, index]));
  const stored: Array<number | StoredAttachment> = [];
  for (const [index, original] of originals.entries()) {
    const previousEntry = previousStored?.[index];
    const previousPayload =
      typeof previousEntry === "number"
        ? previous?.storedAttachments?.[previousEntry]
        : previousEntry;
    const entry =
      indices.get(original.draftId ?? original.id) ??
      previousPayload ??
      captureDurableChatAttachment(original);
    if (entry === null) {
      return null;
    }
    stored.push(entry);
  }
  return stored;
}

async function hydrateDurableComposerAttachment({
  blob,
  selectionAnnotation,
  ...metadata
}: StoredAttachment): Promise<ChatAttachment | undefined> {
  if (metadata.workContext !== undefined && !readChatWorkContext(metadata.workContext)) {
    return undefined;
  }
  const annotation = readChatSelectionAnnotation(selectionAnnotation);
  const payload = "type" in blob ? blob : new Blob([blob], { type: metadata.mimeType });
  const source =
    payload.type === metadata.mimeType
      ? payload
      : payload.slice(0, payload.size, metadata.mimeType);
  return {
    ...metadata,
    id: generateAttachmentId(),
    ...(annotation ? { selectionAnnotation: annotation } : {}),
    dataUrl: await readBlobAsDataUrl(source),
  };
}

export async function hydrateDurableComposerAttachments(
  stored: readonly DurableComposerDraftAttachment[],
): Promise<ChatAttachment[]> {
  const restored = await Promise.all(stored.map(hydrateDurableComposerAttachment));
  return restored.filter((attachment) => attachment !== undefined);
}

export async function writeDurableComposerSnapshot(snapshot: DurableChatComposerSnapshot) {
  const { writeDurableComposerDraft } = await loadDurableComposerStore();
  const payloadUnavailable =
    snapshot.storedAttachments === null || snapshot.storedGoalPreviousAttachments === null;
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
      goalPreviousAttachments: payloadUnavailable
        ? undefined
        : (snapshot.storedGoalPreviousAttachments ?? undefined),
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
  restorePending = false;
  restoreStatus: "ready" | "pending" | "failed" = "ready";
  restoring: Promise<void> = Promise.resolve();

  constructor(
    private readonly onStorageError: (operation: "save" | "restore") => void,
    private readonly onConflict: () => void,
    private readonly onRestoreChanged: () => void = () => {},
  ) {}

  private reportSaveError(scope: DurableComposerDraftScope) {
    reportDurableComposerStorageError(scope, () => this.onStorageError("save"));
  }

  private setRestorePending(pending: boolean) {
    if (this.restorePending === pending) {
      return;
    }
    this.restorePending = pending;
    this.onRestoreChanged();
  }

  resetRestoreScope() {
    this.restoreGeneration += 1;
    this.restoredScopeKey = "";
    this.restoreStatus = "ready";
    this.setRestorePending(false);
  }

  async persist(snapshot: DurableChatComposerSnapshot) {
    if (
      this.restoredScopeKey === durableComposerScopeIdentity(snapshot.scope) &&
      this.restoreStatus !== "ready"
    ) {
      return false;
    }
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
    let storedRevision: number | undefined;
    this.restoreStatus = "pending";
    this.setRestorePending(baseline.goalMode?.action === "edit");
    const ownsRestore = () => {
      const active = current();
      return (
        generation === this.restoreGeneration &&
        active.scope?.gatewayOwner === baseline.scope.gatewayOwner &&
        active.scope.recoveryScope === baseline.scope.recoveryScope &&
        active.scope.scopeKey === baseline.scope.scopeKey
      );
    };
    const isCurrent = () => {
      const active = current();
      return (
        ownsRestore() &&
        active.signature === baseline.signature &&
        active.revision === baseline.latestRevision
      );
    };
    const failed = () => {
      if (ownsRestore()) {
        this.restoreStatus = "failed";
        this.onStorageError("restore");
      }
    };
    this.restoring = (async () => {
      const { readDurableComposerDraft, prepareDurableComposerRecovery } =
        await loadDurableComposerStore();
      if (baseline.scope.scopeKey.startsWith("chat:v3:")) {
        const recovery = await prepareDurableComposerRecovery(baseline.scope);
        if (recovery.status === "storage-failed") {
          failed();
          return;
        }
      }
      const result = await readDurableComposerDraft(baseline.scope);
      if (result.status === "storage-failed") {
        failed();
        return;
      }
      const revision = result.status === "found" ? result.draft.revision : result.revision;
      storedRevision = revision;
      const draft = result.status === "found" ? result.draft : undefined;
      const attachmentVersion = draft?.attachmentVersion ?? draft?.writeId;
      const sameAttachments =
        draft &&
        baseline.attachmentVersion !== undefined &&
        baseline.attachmentVersion === attachmentVersion;
      const newerTab = revision !== undefined && revision < baseline.latestRevision;
      let goalMode = newerTab ? baseline.goalMode : draft?.goalMode;
      if (isCurrent()) {
        this.setRestorePending(goalMode?.action === "edit");
      }
      const activeSelection = newerTab
        ? readChatAttachmentSelection(baseline.attachmentVersion)
        : undefined;
      const originalSelection =
        goalMode?.action === "edit"
          ? readChatAttachmentSelection(goalMode.previousDraft.attachmentSignature)
          : undefined;
      if (
        revision === undefined ||
        (newerTab && (!draft || (!activeSelection && !originalSelection && !sameAttachments)))
      ) {
        if (isCurrent()) {
          this.restoreStatus = "ready";
          onCurrentWins(revision ?? 0);
        }
        return;
      }
      let attachments: ChatAttachment[] = [];
      if (draft || (newerTab && baseline.snapshot)) {
        try {
          const stored = draft?.attachments ?? [];
          const originals =
            draft?.goalPreviousAttachments?.flatMap((entry) =>
              typeof entry === "number" ? [stored[entry]!] : [entry],
            ) ?? [];
          const local = newerTab ? baseline.snapshot : undefined;
          const localActive = local?.storedAttachments ?? [];
          const localOriginals =
            local?.storedGoalPreviousAttachments?.flatMap((entry) =>
              typeof entry === "number"
                ? localActive[entry]
                  ? [localActive[entry]]
                  : []
                : [entry],
            ) ?? [];
          const available = new Map(
            [...stored, ...originals, ...localActive, ...localOriginals].map((entry) => [
              entry.draftId ?? entry,
              entry,
            ]),
          );
          const select = (ids: string[]) =>
            ids.flatMap((id) => {
              const entry = available.get(id);
              return entry ? [entry] : [];
            });
          const active = activeSelection
            ? select(activeSelection)
            : !newerTab || sameAttachments
              ? stored
              : localActive;
          const previous = originalSelection
            ? select(originalSelection)
            : !newerTab
              ? originals
              : sameAttachments && draft?.goalMode?.action !== "edit"
                ? active
                : [];
          const hydrated = new Map(
            await Promise.all(
              [...new Set([...active, ...previous].map((entry) => entry.draftId ?? entry))].map(
                async (key) =>
                  [key, await hydrateDurableComposerAttachment(available.get(key)!)] as const,
              ),
            ),
          );
          const restore = (entries: StoredAttachment[]) =>
            entries.flatMap((entry) => {
              const restored = hydrated.get(entry.draftId ?? entry);
              return restored ? [restored] : [];
            });
          attachments = restore(active);
          if (goalMode?.action === "edit") {
            goalMode = {
              ...goalMode,
              previousDraft: { ...goalMode.previousDraft, chatAttachments: restore(previous) },
            };
          }
        } catch {
          failed();
          return;
        }
      }
      if (!isCurrent()) {
        return;
      }
      this.restoreStatus = "ready";
      apply({
        revision,
        writeId: result.status === "found" ? result.draft.writeId : result.writeId,
        attachmentVersion:
          (!newerTab || sameAttachments) && !readChatAttachmentSelection(attachmentVersion)
            ? attachmentVersion
            : chatAttachmentPayloadSignature(attachments),
        text: draft ? draft.text : "",
        ...(draft?.mentions ? { mentions: draft.mentions } : {}),
        ...(goalMode ? { goalMode } : {}),
        ...(draft?.replyTarget ? { replyTarget: draft.replyTarget } : {}),
        attachments,
      });
    })()
      .catch(failed)
      .finally(() => {
        if (generation === this.restoreGeneration) {
          this.setRestorePending(false);
          if (this.restoreStatus === "pending" && ownsRestore()) {
            const revision = current().revision;
            if (
              revision > baseline.latestRevision &&
              (storedRevision === undefined || revision >= storedRevision)
            ) {
              this.resetRestoreScope();
              this.onConflict();
            } else {
              this.restoreStatus = "ready";
            }
          }
        }
      });
  }
}
