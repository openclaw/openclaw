import { isDeepStrictEqual } from "node:util";
import type {
  WorkboardArtifact,
  WorkboardAttachment,
  WorkboardCard,
  WorkboardMetadata,
  WorkboardNotification,
  WorkboardProof,
  WorkboardReviewLink,
  WorkboardReviewRequest,
} from "@openclaw/workboard-contract";
import type { PersistedWorkboardAttachment } from "./persistence-types.js";
import { assertCanMutateClaimedCard, cardRunId, cardSessionKey } from "./store-card-helpers.js";
import {
  MAX_CARD_ARTIFACTS,
  MAX_CARD_ATTACHMENTS,
  MAX_CARD_PROOF,
  MAX_CARD_WORKER_LOGS,
} from "./store-constants.js";
import { WorkboardCoreStore } from "./store-core.js";
import type {
  WorkboardArtifactInput,
  WorkboardAttachmentInput,
  WorkboardMutationScope,
  WorkboardProofInput,
  WorkboardProtocolViolationInput,
  WorkboardReviewRequestMutationResult,
  WorkboardReviewRequestResolveInput,
  WorkboardReviewRequestUpsertInput,
  WorkboardWorkerLogInput,
} from "./store-inputs.js";
import {
  capText,
  clearDiagnostics,
  normalizeArtifact,
  normalizeAttachmentInput,
  normalizeBoundedString,
  normalizeProofInput,
  workerLogEntry,
} from "./store-normalizers.js";
import {
  resolveWorkboardReviewRequest,
  upsertWorkboardReviewRequest,
} from "./store-review-requests.js";
import { appendCardNotification, finishRun } from "./store-status-write.js";

export class WorkboardEnrichmentStore extends WorkboardCoreStore {
  protected appendNotification(
    metadata: WorkboardMetadata | undefined,
    now: number,
    notification: Omit<WorkboardNotification, "id" | "createdAt" | "sequence">,
  ): WorkboardNotification[] {
    return appendCardNotification(metadata, now, this.nextNotificationSequence(now), notification);
  }

  async addProof(
    id: string,
    input: WorkboardProofInput,
    scope?: WorkboardMutationScope,
  ): Promise<WorkboardCard> {
    return await this.addEvidence(id, scope, normalizeProofInput(input, Date.now()));
  }

  async addProofWithArtifact(
    id: string,
    proofInput: WorkboardProofInput,
    artifactInput: WorkboardArtifactInput,
    scope?: WorkboardMutationScope,
  ): Promise<WorkboardCard> {
    const now = Date.now();
    const proof = normalizeProofInput(proofInput, now);
    const artifact = normalizeArtifact({ ...artifactInput, createdAt: now });
    if (!artifact) {
      throw new Error("artifact url or path is required.");
    }
    return await this.addEvidence(id, scope, proof, artifact);
  }

  async addArtifact(
    id: string,
    input: WorkboardArtifactInput,
    scope?: WorkboardMutationScope,
  ): Promise<WorkboardCard> {
    const artifact = normalizeArtifact({ ...input, createdAt: Date.now() });
    if (!artifact) {
      throw new Error("artifact url or path is required.");
    }
    return await this.addEvidence(id, scope, undefined, artifact);
  }

  private addEvidence(
    id: string,
    scope: WorkboardMutationScope | undefined,
    proof?: WorkboardProof,
    artifact?: WorkboardArtifact,
  ): Promise<WorkboardCard> {
    return this.updateMetadata(
      id,
      (existing) => {
        assertCanMutateClaimedCard(existing, scope);
        const metadata = { ...clearDiagnostics(existing.metadata, ["missing_proof"]) };
        if (proof) {
          metadata.proof = [...(metadata.proof ?? []), proof].slice(-MAX_CARD_PROOF);
        }
        if (artifact) {
          metadata.artifacts = [...(metadata.artifacts ?? []), artifact].slice(-MAX_CARD_ARTIFACTS);
        }
        return metadata;
      },
      { preserveProofId: proof?.id },
    );
  }

  async addAttachment(
    id: string,
    input: WorkboardAttachmentInput,
    scope?: WorkboardMutationScope,
    assertCurrent?: () => void,
  ): Promise<WorkboardCard> {
    return await this.enqueueMutation(async () => {
      const existing = await this.requireCard(id);
      assertCanMutateClaimedCard(existing, scope);
      const now = Date.now();
      const { attachment, contentBase64 } = normalizeAttachmentInput(id, input, now);
      // Blob storage and metadata publication are separate accepted writes. Each
      // needs live upload authority; rejection cleanup must not require it.
      await this.withMutationAuthority(
        () =>
          this.attachmentStore.register(attachment.id, {
            version: 1,
            attachment,
            contentBase64,
          }),
        assertCurrent,
      );
      try {
        const updated = await this.withMutationAuthority(
          async () =>
            this.updateCard(existing, {
              metadata: {
                ...clearDiagnostics(existing.metadata, ["missing_proof"]),
                attachments: [...(existing.metadata?.attachments ?? []), attachment].slice(
                  -MAX_CARD_ATTACHMENTS,
                ),
              },
            }),
          assertCurrent,
        );
        if (!updated.metadata?.attachments?.some((entry) => entry.id === attachment.id)) {
          throw new Error("attachment metadata was trimmed before it could be indexed.");
        }
        return updated;
      } catch (error) {
        await this.attachmentStore.delete(attachment.id);
        throw error;
      }
    });
  }

  async listAttachments(id: string): Promise<{
    card: WorkboardCard;
    attachments: WorkboardAttachment[];
  }> {
    const card = await this.requireCard(id);
    return { card, attachments: card.metadata?.attachments ?? [] };
  }

  async getAttachment(id: string): Promise<PersistedWorkboardAttachment | undefined> {
    const attachmentId = id.trim();
    return await this.attachmentStore.lookup(attachmentId);
  }

  async deleteAttachment(
    cardId: string,
    attachmentId: string,
    scope?: WorkboardMutationScope,
  ): Promise<WorkboardCard> {
    return await this.enqueueMutation(async () => {
      const existing = await this.requireCard(cardId);
      assertCanMutateClaimedCard(existing, scope);
      const attachments = existing.metadata?.attachments ?? [];
      if (!attachments.some((attachment) => attachment.id === attachmentId)) {
        throw new Error(`attachment not found: ${attachmentId}`);
      }
      await this.attachmentStore.delete(attachmentId);
      return await this.updateCard(existing, {
        metadata: {
          ...existing.metadata,
          attachments: attachments.filter((attachment) => attachment.id !== attachmentId),
        },
      });
    });
  }

  async addWorkerLog(
    id: string,
    input: WorkboardWorkerLogInput,
    scope?: WorkboardMutationScope,
  ): Promise<WorkboardCard> {
    const now = Date.now();
    const message = normalizeBoundedString(input.message, undefined, 800, "worker log message");
    if (!message) {
      throw new Error("worker log message is required.");
    }
    const log = workerLogEntry(input, message, now);
    return await this.updateMetadata(id, (existing) => {
      assertCanMutateClaimedCard(existing, scope);
      return {
        ...existing.metadata,
        workerLogs: [...(existing.metadata?.workerLogs ?? []), log].slice(-MAX_CARD_WORKER_LOGS),
      };
    });
  }

  async recordProtocolViolation(
    id: string,
    input: WorkboardProtocolViolationInput = {},
    scope?: WorkboardMutationScope,
  ): Promise<WorkboardCard> {
    return await this.enqueueMutation(async () => {
      const card = await this.requireCard(id);
      assertCanMutateClaimedCard(card, scope);
      const now = Date.now();
      const detail =
        normalizeBoundedString(input.detail, undefined, 800, "protocol violation detail") ??
        "Worker stopped without completing or blocking the card.";
      const log = workerLogEntry({ ...input, level: "error" }, detail, now);
      const { sessionKey, runId } = log;
      const finished = finishRun(card, "blocked", now, detail);
      const notifications = this.appendNotification(card.metadata, now, {
        kind: "failed",
        message: capText(detail, 240) ?? "Worker protocol violation.",
        ...(sessionKey || cardSessionKey(card)
          ? { sessionKey: sessionKey ?? cardSessionKey(card) }
          : {}),
        ...(runId || cardRunId(card) ? { runId: runId ?? cardRunId(card) } : {}),
      });
      return await this.updateCard(
        card,
        {
          ...finished,
          status: card.status === "done" ? card.status : "blocked",
          metadata: {
            ...finished.metadata,
            workerLogs: [...(card.metadata?.workerLogs ?? []), log].slice(-MAX_CARD_WORKER_LOGS),
            workerProtocol: {
              state: "violated",
              updatedAt: now,
              detail,
            },
            notifications,
          },
        },
        { actor: scope ?? null },
      );
    });
  }

  /**
   * Upsert one review request through the card's own field family, keyed by the document
   * id (or the explicit entry id). An identical replay skips the write entirely: no
   * `updatedAt` bump and no event. The entry keeps its own open/done status here, and the
   * card's own status is never touched.
   */
  async upsertReviewRequest(
    id: string,
    input: WorkboardReviewRequestUpsertInput,
    scope?: WorkboardMutationScope,
    controlUiBasePath?: string,
  ): Promise<WorkboardReviewRequestMutationResult> {
    const now = Date.now();
    return await this.enqueueMutation(async () => {
      let changed = false;
      let entry: WorkboardReviewRequest | undefined;
      const card = await this.updateMetadataDirect(id, (existing) => {
        assertCanMutateClaimedCard(existing, scope);
        const upserted = upsertWorkboardReviewRequest(
          existing.metadata?.reviewRequests,
          input,
          now,
          controlUiBasePath,
        );
        changed = upserted.changed;
        entry = upserted.entry;
        if (!upserted.changed) {
          return undefined;
        }
        return { ...existing.metadata, reviewRequests: upserted.entries };
      });
      return { card, changed, ...(entry ? { entry } : {}) };
    });
  }

  /**
   * Resolve one review request by entry id or document id: `status` moves its own
   * open/done lifecycle (`done` stamps `completedAt`, `open` clears it), `remove: true`
   * drops it. An identical replay skips the write. The card's status is never touched.
   */
  async resolveReviewRequest(
    id: string,
    input: WorkboardReviewRequestResolveInput,
    scope?: WorkboardMutationScope,
  ): Promise<WorkboardReviewRequestMutationResult> {
    const now = Date.now();
    return await this.enqueueMutation(async () => {
      let changed = false;
      let entry: WorkboardReviewRequest | undefined;
      const card = await this.updateMetadataDirect(id, (existing) => {
        assertCanMutateClaimedCard(existing, scope);
        const resolved = resolveWorkboardReviewRequest(
          existing.metadata?.reviewRequests,
          input,
          now,
        );
        changed = resolved.changed;
        entry = resolved.entry;
        if (!resolved.changed) {
          return undefined;
        }
        return { ...existing.metadata, reviewRequests: resolved.entries };
      });
      return { card, changed, ...(entry ? { entry } : {}) };
    });
  }

  /**
   * Writes the named review-link state onto one attachment. An identical replay skips
   * the write, its `updatedAt` bump and its event; the card's own status is never
   * touched. Used by the OpenReview sync (add path and backfill), never by card patches.
   */
  async setAttachmentReview(
    id: string,
    attachmentId: string,
    review: WorkboardReviewLink,
    scope?: WorkboardMutationScope,
  ): Promise<WorkboardCardReviewLinkWrite> {
    return await this.enqueueMutation(async () => {
      let changed = false;
      const card = await this.updateMetadataDirect(id, (existing) => {
        assertCanMutateClaimedCard(existing, scope);
        const attachments = existing.metadata?.attachments ?? [];
        const index = attachments.findIndex((attachment) => attachment.id === attachmentId);
        if (index < 0) {
          throw new Error(`attachment not found: ${attachmentId}`);
        }
        const current = attachments[index]!;
        if (isDeepStrictEqual(current.review, review)) {
          return undefined;
        }
        changed = true;
        const next = [...attachments];
        next[index] = { ...current, review };
        return { ...existing.metadata, attachments: next };
      });
      return { card, changed };
    });
  }

  /** Same write as `setAttachmentReview`, for one path artifact. */
  async setArtifactReview(
    id: string,
    artifactId: string,
    review: WorkboardReviewLink,
    scope?: WorkboardMutationScope,
  ): Promise<WorkboardCardReviewLinkWrite> {
    return await this.enqueueMutation(async () => {
      let changed = false;
      const card = await this.updateMetadataDirect(id, (existing) => {
        assertCanMutateClaimedCard(existing, scope);
        const artifacts = existing.metadata?.artifacts ?? [];
        const index = artifacts.findIndex((artifact) => artifact.id === artifactId);
        if (index < 0) {
          throw new Error(`artifact not found: ${artifactId}`);
        }
        const current = artifacts[index]!;
        if (isDeepStrictEqual(current.review, review)) {
          return undefined;
        }
        changed = true;
        const next = [...artifacts];
        next[index] = { ...current, review };
        return { ...existing.metadata, artifacts: next };
      });
      return { card, changed };
    });
  }
}

/**
 * One review-link write's outcome. `changed: false` is the replay: nothing was
 * written, so the card keeps its `updatedAt` and no event was appended.
 */
export type WorkboardCardReviewLinkWrite = {
  card: WorkboardCard;
  changed: boolean;
};
