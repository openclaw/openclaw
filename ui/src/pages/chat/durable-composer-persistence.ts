import { readBlobAsDataUrl } from "../../lib/blob-data-url.ts";
import type { ChatAttachment, DurableComposerDraftAttachment } from "../../lib/chat/chat-types.ts";
import type {
  DurableComposerDraft,
  DurableComposerDraftScope,
  writeDurableComposerDraft,
} from "../../lib/chat/composer-draft-store.runtime.ts";
import { readChatSelectionAnnotation } from "../../lib/chat/selection-annotation.ts";
import { generateAttachmentId, getChatAttachmentBlob } from "./attachment-payload-store.ts";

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
  signature: string;
};

type RestoredDraft = Pick<
  DurableComposerDraft,
  "revision" | "attachmentVersion" | "text" | "mentions" | "goalMode" | "replyTarget"
> & {
  attachments: ChatAttachment[];
};

const reportedStorageOwners = new Set<string>();

// Reuse the settled promise so later persistence operations retain their existing ordering.
let durableComposerStore: Promise<typeof import("../../lib/chat/composer-draft-store.runtime.ts")>;
const loadDurableComposerStore = () =>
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
): DurableComposerDraftAttachment[] | null {
  const stored: DurableComposerDraftAttachment[] = [];
  for (const attachment of attachments) {
    const blob = getChatAttachmentBlob(attachment);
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
    });
  }
  return stored;
}

export async function hydrateDurableComposerAttachments(
  stored: readonly DurableComposerDraftAttachment[],
): Promise<ChatAttachment[]> {
  // No registry or URL ownership until the complete batch reaches a live owner.
  return Promise.all(
    stored.map(async ({ blob, selectionAnnotation, ...metadata }) => {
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
}

export async function writeDurableComposerSnapshot(snapshot: DurableChatComposerSnapshot) {
  const { writeDurableComposerDraft } = await loadDurableComposerStore();
  const payloadUnavailable = snapshot.storedAttachments === null;
  const result = await writeDurableComposerDraft(
    snapshot.scope,
    {
      revision: snapshot.revision,
      ...(snapshot.attachmentVersion !== undefined
        ? { attachmentVersion: snapshot.attachmentVersion }
        : {}),
      text: payloadUnavailable ? "" : snapshot.text,
      ...(snapshot.mentions?.length && !payloadUnavailable ? { mentions: snapshot.mentions } : {}),
      ...(snapshot.goalMode ? { goalMode: snapshot.goalMode } : {}),
      ...(snapshot.replyTarget ? { replyTarget: snapshot.replyTarget } : {}),
      ...(snapshot.modelSelection ? { modelSelection: snapshot.modelSelection } : {}),
      ...(snapshot.permissionMode ? { permissionMode: snapshot.permissionMode } : {}),
      attachments: snapshot.storedAttachments ?? [],
    },
    {
      expectedRevision: snapshot.expectedRevision,
      ...(snapshot.expectedWriteId ? { expectedWriteId: snapshot.expectedWriteId } : {}),
      ...(snapshot.expectedWriteIds?.length ? { expectedWriteIds: snapshot.expectedWriteIds } : {}),
      writeId: snapshot.writeId,
    },
  );
  return { result, payloadUnavailable };
}

export class DurableChatComposerPersistence {
  private restoreGeneration = 0;
  private restoredScopeKey = "";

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
    // Start every CAS write before page teardown. IndexedDB readwrite ordering and
    // draft revisions serialize snapshots without delaying attachment writes behind text.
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
    refresh = false,
  ): Promise<boolean> | undefined {
    const scopeIdentity = durableComposerScopeIdentity(scope);
    const refreshing = this.restoredScopeKey === scopeIdentity;
    if (refreshing && !refresh) {
      return undefined;
    }
    // Capture edits before storage yields so a newer edit invalidates this baseline.
    const { onCurrentWins, ...prepared } = prepare();
    const baseline = { scope, ...prepared };
    this.restoredScopeKey = scopeIdentity;
    // A foreground refresh must not cancel the initial hydration of this same scope.
    const generation = refreshing ? this.restoreGeneration : ++this.restoreGeneration;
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
    return (async () => {
      const { readDurableComposerDraft, prepareDurableComposerRecovery } =
        await loadDurableComposerStore();
      if (!refreshing && baseline.scope.scopeKey.startsWith("chat:v3:")) {
        const recovery = await prepareDurableComposerRecovery(baseline.scope);
        if (recovery.status === "storage-failed") {
          // The recovery panel reports this access failure. No draft write was attempted.
          return false;
        }
      }
      const result = await readDurableComposerDraft(baseline.scope);
      if (result.status === "storage-failed") {
        if (isCurrent()) {
          this.onStorageError("restore");
        }
        return false;
      }
      const revision = result.status === "found" ? result.draft.revision : result.revision;
      const superseded = revision !== undefined && revision > baseline.latestRevision;
      if (refreshing && !superseded) {
        return false;
      }
      const draft = result.status === "found" ? result.draft : undefined;
      const attachmentVersion = draft?.attachmentVersion ?? draft?.writeId;
      // A synchronous caption can outlive its IDB write without changing the saved files.
      const sameAttachments =
        draft &&
        baseline.attachmentVersion !== undefined &&
        baseline.attachmentVersion === attachmentVersion;
      if (revision === undefined || (revision < baseline.latestRevision && !sameAttachments)) {
        if (isCurrent()) {
          onCurrentWins(revision ?? 0);
        }
        return false;
      }
      let attachments: ChatAttachment[] = [];
      if (draft) {
        try {
          attachments = await hydrateDurableComposerAttachments(draft.attachments);
        } catch {
          if (isCurrent()) {
            this.onStorageError("restore");
          }
          return superseded;
        }
      }
      if (!isCurrent()) {
        return superseded;
      }
      apply({
        revision,
        attachmentVersion,
        text: draft ? draft.text : "",
        ...(draft?.mentions ? { mentions: draft.mentions } : {}),
        ...(draft?.goalMode ? { goalMode: draft.goalMode } : {}),
        ...(draft?.replyTarget ? { replyTarget: draft.replyTarget } : {}),
        attachments,
      });
      return superseded;
    })();
  }
}
