import { readChatWorkContext } from "../../../../src/chat/work-context.js";
import { readBlobAsDataUrl } from "../../lib/blob-data-url.ts";
import type {
  ChatAttachment,
  ComposerAttachmentManifest,
  DurableComposerDraftAttachment,
} from "../../lib/chat/chat-types.ts";
import { durableComposerAttachmentId } from "../../lib/chat/composer-attachment-manifest.ts";
import type {
  DurableComposerDraft,
  DurableComposerDraftScope,
  writeDurableComposerDraft,
} from "../../lib/chat/composer-draft-store.runtime.ts";
import { readChatSelectionAnnotation } from "../../lib/chat/selection-annotation.ts";
import {
  generateAttachmentId,
  getChatAttachmentBlob,
  chatAttachmentDraftId,
  rememberChatAttachmentDraftPayload,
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
  tabRevision: number;
  attachmentVersion?: string;
  attachmentManifest?: ComposerAttachmentManifest;
  unresolvedAttachments: boolean;
  signature: string;
  inputGeneration: number;
};

export type RestoredComposerInput = Pick<
  DurableComposerDraft,
  "text" | "mentions" | "goalMode" | "replyTarget"
>;

type RestoredDraft = Pick<
  DurableComposerDraft,
  "revision" | "attachmentVersion" | "attachmentManifest" | "goalMode"
> & {
  attachments: ChatAttachment[];
  input?: RestoredComposerInput;
  preserveInput?: boolean;
  committedWriteId?: string;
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
  includeDraftIds = false,
): DurableComposerDraftAttachment[] | null {
  const stored: DurableComposerDraftAttachment[] = [];
  for (const attachment of attachments) {
    const blob = getChatAttachmentBlob(attachment);
    if (!blob) {
      return null;
    }
    stored.push({
      blob,
      ...(includeDraftIds ? { draftId: chatAttachmentDraftId(attachment) } : {}),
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
  writeId?: string,
): Promise<ChatAttachment[]> {
  const restored = await Promise.all(
    stored.map(async (attachment, index) => {
      const { blob, selectionAnnotation, draftId, ...metadata } = attachment;
      if (metadata.workContext !== undefined && !readChatWorkContext(metadata.workContext)) {
        return undefined;
      }
      const annotation = readChatSelectionAnnotation(selectionAnnotation);
      const source =
        blob.type === metadata.mimeType ? blob : blob.slice(0, blob.size, metadata.mimeType);
      const hydrated = {
        ...metadata,
        id: generateAttachmentId(),
        ...(annotation ? { selectionAnnotation: annotation } : {}),
        dataUrl: await readBlobAsDataUrl(source),
      };
      const identity =
        writeId === undefined ? draftId : durableComposerAttachmentId(attachment, index, writeId);
      return identity ? rememberChatAttachmentDraftPayload(hydrated, identity, blob) : hydrated;
    }),
  );
  return restored.filter((attachment) => attachment !== undefined);
}

export async function writeDurableComposerSnapshot(snapshot: DurableChatComposerSnapshot) {
  const { writeDurableComposerDraft } = await loadDurableComposerStore();
  const payloadUnavailable = snapshot.storedAttachments === null;
  const preserveText =
    !payloadUnavailable ||
    snapshot.attachmentManifest !== undefined ||
    snapshot.consumeDictation !== undefined;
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
      ...(snapshot.attachmentManifest ? { attachmentManifest: snapshot.attachmentManifest } : {}),
    },
    {
      expectedRevision: snapshot.expectedRevision,
      ...(snapshot.expectedWriteId ? { expectedWriteId: snapshot.expectedWriteId } : {}),
      ...(snapshot.expectedWriteIds?.length ? { expectedWriteIds: snapshot.expectedWriteIds } : {}),
      writeId: snapshot.writeId,
      ...(snapshot.preserveAttachments
        ? { preserveAttachments: true, replaceAttachmentIds: snapshot.replaceAttachmentIds }
        : {}),
      ...(snapshot.consumeDictation ? { consumeDictation: snapshot.consumeDictation } : {}),
    },
  );
  return { result, payloadUnavailable };
}

export class DurableChatComposerPersistence {
  private restoreScope?: {
    identity: string;
    pending: boolean;
    metadata: ReturnType<typeof Promise.withResolvers<boolean | "unavailable">>;
    tabRevision: number;
    earlyWrite?: Promise<boolean>;
    earlyAttachmentIds?: string[];
    fence?: { expectedRevision: number; expectedWriteId: string };
  };
  private unavailableScope?: string;
  restoring: Promise<"unavailable" | void> = Promise.resolve();

  constructor(
    private readonly onStorageError: (operation: "save" | "restore") => void,
    private readonly onConflict: () => void,
  ) {}

  private reportSaveError(scope: DurableComposerDraftScope) {
    reportDurableComposerStorageError(scope, () => this.onStorageError("save"));
  }

  resetRestoreScope() {
    this.restoreScope?.metadata.resolve(false);
    this.restoreScope = undefined;
    this.unavailableScope = undefined;
  }

  metadataUnavailable(scope: DurableComposerDraftScope): boolean {
    return this.unavailableScope === durableComposerScopeIdentity(scope);
  }

  waitForMetadata(scope: DurableComposerDraftScope): Promise<boolean | "unavailable"> | undefined {
    return this.isRestoring(scope) ? this.restoreScope?.metadata.promise : undefined;
  }

  isRestoring(scope: DurableComposerDraftScope): boolean {
    return (
      this.restoreScope?.pending === true &&
      this.restoreScope.identity === durableComposerScopeIdentity(scope)
    );
  }

  pendingRestoreFence(scope: DurableComposerDraftScope) {
    return this.isRestoring(scope) ? this.restoreScope?.fence : undefined;
  }

  persistBeforeMetadata(snapshot: DurableChatComposerSnapshot): Promise<boolean> | undefined {
    const admission = this.restoreScope;
    if (
      !admission ||
      !this.isRestoring(snapshot.scope) ||
      (!snapshot.storedAttachments?.length && !admission.earlyWrite)
    ) {
      return undefined;
    }
    const write = () => {
      const fence = admission.fence ?? { expectedRevision: admission.tabRevision };
      return this.persist(
        {
          ...snapshot,
          ...fence,
          ...(snapshot.attachmentManifest === undefined
            ? {
                preserveAttachments: true,
                replaceAttachmentIds:
                  snapshot.storedAttachments === null ? undefined : admission.earlyAttachmentIds,
              }
            : {}),
        },
        admission,
      );
    };
    const writing = admission.earlyWrite ? admission.earlyWrite.then(write) : write();
    admission.earlyWrite = writing;
    return writing;
  }

  async persist(
    snapshot: DurableChatComposerSnapshot,
    earlyAdmission?: DurableChatComposerPersistence["restoreScope"],
  ) {
    const admission = earlyAdmission ?? this.restoreScope;
    const fence = earlyAdmission ? earlyAdmission.fence : this.pendingRestoreFence(snapshot.scope);
    const { result, payloadUnavailable } = await writeDurableComposerSnapshot(snapshot);
    if (
      admission &&
      (earlyAdmission || (this.restoreScope === admission && fence !== undefined)) &&
      fence === admission.fence &&
      fence?.expectedWriteId === snapshot.expectedWriteId &&
      (result.status === "persisted" || result.status === "payload-too-large")
    ) {
      admission.fence = { expectedRevision: snapshot.revision, expectedWriteId: snapshot.writeId };
      if (earlyAdmission && !payloadUnavailable && result.status === "persisted") {
        admission.earlyAttachmentIds = snapshot.storedAttachments?.flatMap(
          ({ draftId }) => draftId ?? [],
        );
      }
    }
    if (payloadUnavailable) {
      this.reportSaveError(snapshot.scope);
    }
    if (result.status === "storage-failed" || result.status === "payload-too-large") {
      this.reportSaveError(snapshot.scope);
    } else if (result.status === "conflict" && !snapshot.preserveAttachments) {
      this.resetRestoreScope();
      this.onConflict();
    }
    return !payloadUnavailable && result.status === "persisted";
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
      onCurrentWins: (storedRevision: number, storedWriteId?: string) => void;
      onAttachmentsFound: (found: {
        version: string;
        manifest?: ComposerAttachmentManifest;
        editing: boolean;
        input?: RestoredComposerInput;
        attachments: ReadonlyMap<string, ChatAttachment>;
      }) => { writeId: string; settling: Promise<boolean> } | undefined;
    },
    current: () => {
      scope: DurableComposerDraftScope | null;
      signature: string;
      inputGeneration: number;
      revision: number;
      unresolvedAttachments: boolean;
    },
    apply: (draft: RestoredDraft) => void,
  ) {
    const scopeIdentity = durableComposerScopeIdentity(scope);
    if (this.restoreScope?.identity === scopeIdentity) {
      return;
    }
    const { onCurrentWins, onAttachmentsFound, ...prepared } = prepare();
    const baseline = { scope, ...prepared };
    const admission: NonNullable<DurableChatComposerPersistence["restoreScope"]> = {
      identity: scopeIdentity,
      pending: true,
      tabRevision: baseline.tabRevision,
      metadata: Promise.withResolvers<boolean | "unavailable">(),
    };
    this.resetRestoreScope();
    this.restoreScope = admission;
    const ownsRestore = (active: ReturnType<typeof current>) =>
      this.restoreScope === admission &&
      active.scope?.gatewayOwner === baseline.scope.gatewayOwner &&
      active.scope.recoveryScope === baseline.scope.recoveryScope &&
      active.scope.scopeKey === baseline.scope.scopeKey;
    const isCurrent = (active: ReturnType<typeof current>) =>
      ownsRestore(active) &&
      (active.unresolvedAttachments ||
        (active.signature === baseline.signature && active.revision === baseline.latestRevision));
    const restoreFailed = () => {
      if (this.restoreScope === admission) {
        const report = ownsRestore(current());
        if (report) {
          admission.metadata.resolve("unavailable");
        }
        this.resetRestoreScope();
        if (report) {
          this.unavailableScope = scopeIdentity;
          this.onStorageError("restore");
        }
      }
    };
    this.restoring = (async (): Promise<"unavailable" | undefined> => {
      const { readDurableComposerDraft, prepareDurableComposerRecovery } =
        await loadDurableComposerStore();
      if (baseline.scope.scopeKey.startsWith("chat:v3:")) {
        const recovery = await prepareDurableComposerRecovery(baseline.scope);
        if (recovery.status === "storage-failed") {
          restoreFailed();
          return "unavailable";
        }
      }
      const result = await readDurableComposerDraft(baseline.scope);
      if (result.status === "storage-failed") {
        restoreFailed();
        return "unavailable";
      }
      await admission.earlyWrite;
      const revision = result.status === "found" ? result.draft.revision : result.revision;
      const draft = result.status === "found" ? result.draft : undefined;
      const observed = current();
      if (!ownsRestore(observed)) {
        return undefined;
      }
      const hasAttachments = Boolean(draft?.attachments.length || draft?.goalAttachments?.length);
      const attachmentVersion = draft?.attachmentVersion ?? draft?.writeId;
      const legacyIds =
        draft?.attachments.map((attachment, index) =>
          durableComposerAttachmentId(attachment, index, draft.writeId),
        ) ?? [];
      const attachmentManifest = draft?.attachmentManifest ?? {
        visible: legacyIds,
        ...(draft?.goalMode?.action === "edit" ? { original: legacyIds } : {}),
      };
      const matchingAttachments =
        draft &&
        baseline.attachmentVersion !== undefined &&
        baseline.attachmentVersion === attachmentVersion;
      const admitted =
        draft &&
        (matchingAttachments ||
          (baseline.unresolvedAttachments &&
            baseline.attachmentManifest === undefined &&
            baseline.attachmentVersion === undefined));
      if (admitted && draft && (admission.fence?.expectedRevision ?? 0) <= draft.revision) {
        admission.fence = { expectedRevision: draft.revision, expectedWriteId: draft.writeId };
      }
      const admittedInput =
        admitted &&
        draft &&
        hasAttachments &&
        attachmentVersion !== undefined &&
        observed.unresolvedAttachments &&
        observed.inputGeneration === baseline.inputGeneration &&
        draft.revision >= baseline.latestRevision
          ? draft
          : undefined;
      const stored = draft ? [...draft.attachments, ...(draft.goalAttachments ?? [])] : [];
      const receipt =
        hasAttachments && draft && attachmentVersion !== undefined
          ? onAttachmentsFound({
              version: attachmentVersion,
              manifest: admitted ? attachmentManifest : undefined,
              editing: draft.goalMode?.action === "edit",
              input: admittedInput,
              attachments: new Map(
                stored.map((attachment, index) => {
                  const id = durableComposerAttachmentId(attachment, index, draft.writeId);
                  return [
                    id,
                    {
                      id,
                      mimeType: attachment.mimeType,
                      fileName: attachment.fileName,
                      origin: attachment.origin,
                      sizeBytes: attachment.blob.size,
                      browserAnnotation: attachment.browserAnnotation,
                    },
                  ];
                }),
              ),
            })
          : undefined;
      const active = current();
      const writeId = result.status === "found" ? result.draft.writeId : result.writeId;
      if (
        !baseline.attachmentManifest &&
        (revision === undefined ||
          (revision < baseline.latestRevision &&
            !matchingAttachments &&
            (!active.unresolvedAttachments ||
              (baseline.unresolvedAttachments && baseline.attachmentVersion !== undefined))))
      ) {
        if (isCurrent(active)) {
          const fence = admission.fence;
          onCurrentWins(
            fence?.expectedRevision ?? revision ?? 0,
            fence?.expectedWriteId ?? writeId,
          );
          admission.metadata.resolve(true);
        }
        return undefined;
      }
      if (!isCurrent(active)) {
        return undefined;
      }
      if (hasAttachments) {
        admission.metadata.resolve(true);
      }
      let attachments: ChatAttachment[] = [];
      const requested = baseline.attachmentManifest;
      if (
        draft &&
        !(
          draft.revision < active.revision &&
          requested &&
          requested.visible.length === 0 &&
          !requested.original?.length
        )
      ) {
        try {
          attachments = await hydrateDurableComposerAttachments(stored, draft.writeId);
        } catch {
          restoreFailed();
          return undefined;
        }
      }
      const committedWriteId = receipt && (await receipt.settling) ? receipt.writeId : undefined;
      const hydrated = current();
      if (!isCurrent(hydrated)) {
        return undefined;
      }
      apply({
        revision: revision ?? 0,
        preserveInput:
          baseline.latestRevision > (revision ?? 0) ||
          (hydrated.revision !== baseline.latestRevision &&
            hydrated.inputGeneration !==
              (admittedInput ? active.inputGeneration : baseline.inputGeneration)),
        writeId,
        committedWriteId,
        attachmentVersion,
        attachmentManifest,
        ...(admittedInput ? {} : { input: draft ?? { text: "" } }),
        ...(draft?.goalMode ? { goalMode: draft.goalMode } : {}),
        attachments,
      });
      admission.metadata.resolve(true);
      return undefined;
    })().finally(() => {
      admission.pending = false;
      admission.metadata.resolve(false);
    });
  }
}
