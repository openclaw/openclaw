import { randomUUID } from "node:crypto";
import { Check } from "typebox/value";
import type { VaultAccess } from "./access.js";
import { resolveExcerptUpload } from "./attachments.js";
import {
  checkpointTitle,
  conversationCheckpoints,
  partPrefix,
} from "./conversation-checkpoints.js";
import type { BatchInput } from "./ingestion-contract.js";
import { requestId as requestIdSchema, type Receipt } from "./mutation-contract.js";
import { publicationRequestId } from "./publication-request-id.js";
import {
  type ConversationPlan,
  ConversationInventory,
  ConversationPlanInput,
  FinishConversationInput,
  REMEMBER_EXCERPT_MAX_BYTES,
} from "./remember-contract.js";
import { planRemember, claimPayload } from "./remember.js";
import { exactLookup, withdrawnIds, eligible } from "./retrieval.js";
import { StorageIngestion } from "./storage-ingestion.js";
import { canonical, scopeKey, type Plan, type Row } from "./storage-types.js";
import { digest } from "./vault.js";

function conversationCheckpoint(data: Parameters<typeof exactLookup>[0], withdrawn: Set<string>) {
  const found = exactLookup(data, { query: checkpointTitle, kind: "page" }, withdrawn);
  const checkpoint = data.records.find((r) => r.id === found.hits[0]?.record.id);
  if (
    found.outcome === "ambiguous" ||
    (checkpoint && (checkpoint.title !== checkpointTitle || checkpoint.type !== "note"))
  ) {
    throw new Error("The conversation checkpoint does not resolve to one exact note.");
  }
  return checkpoint;
}

function checkpointParts(data: Parameters<typeof exactLookup>[0], withdrawn: Set<string>) {
  const root = conversationCheckpoint(data, withdrawn);
  const parts = new Map<number, NonNullable<typeof root>>();
  if (root) {
    parts.set(1, root);
  }
  for (const note of eligible(data, withdrawn, false)) {
    if (note.kind !== "page" || !note.title.startsWith(partPrefix)) {
      continue;
    }
    const n = Number(note.title.slice(partPrefix.length));
    if (!Number.isSafeInteger(n) || n < 2 || note.title !== partPrefix + n) {
      continue;
    }
    if (parts.has(n) || note.type !== "note") {
      throw new Error("Ambiguous conversation checkpoint part.");
    }
    parts.set(n, note);
  }
  return parts;
}

function refreshIntent(requestId: string, listedAt: number) {
  return digest(canonical(["refreshConversation", requestId, listedAt]));
}

function publishedWindow(
  row: Row | undefined,
  agentId: string,
  sessionKey: string,
  through: number,
  partialBefore?: number,
  coveredFrom?: number,
) {
  if (row?.state !== "published") {
    return false;
  }
  const plan: Plan = JSON.parse(row.plan);
  return (
    plan.agentId === agentId &&
    plan.conversationWindow?.sessionKey === sessionKey &&
    plan.conversationWindow.through === through &&
    plan.conversationWindow.partialBefore === partialBefore &&
    plan.conversationWindow.coveredFrom === coveredFrom
  );
}

export class StorageConversations extends StorageIngestion {
  private windowId(
    agentId: string,
    sessionKey: string,
    through: number,
    partialBefore?: number,
    coveredFrom?: number,
  ) {
    const source = canonical([
      "finishConversation",
      this.config.vaultId,
      agentId,
      sessionKey,
      through,
      ...(partialBefore !== undefined
        ? ["partial", partialBefore]
        : coveredFrom !== undefined
          ? ["since", coveredFrom]
          : []),
    ]);
    const hex = digest(source);
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      "8" + hex.slice(13, 16),
      "a" + hex.slice(17, 20),
      hex.slice(20, 32),
    ].join("-");
  }

  private checkpoints(
    data: Parameters<typeof exactLookup>[0],
    withdrawn: Set<string>,
    access: VaultAccess,
    listed: ReadonlySet<string>,
  ) {
    return conversationCheckpoints(
      checkpointParts(data, withdrawn),
      {
        windowId: (key, through, coveredFrom) =>
          this.windowId(access.agentId, key, through, undefined, coveredFrom),
        confirmsRefresh: (refreshId, requestId, listedAt) => {
          if (!Check(requestIdSchema, refreshId)) {
            return false;
          }
          const row = this.store.withDatabase((db) =>
            this.row(db, scopeKey(access.scope), refreshId),
          );
          return row?.state === "published" && row.intent === refreshIntent(requestId, listedAt);
        },
      },
      listed,
    );
  }

  async planConversations(
    input:
      | (ConversationPlanInput & { requiredAfter?: number })
      | import("typebox").Static<typeof ConversationInventory>,
    access: VaultAccess,
  ) {
    const scheduled = "batchLimit" in input;
    const requiredAfter =
      typeof input.requiredAfter === "number" && Number.isSafeInteger(input.requiredAfter)
        ? input.requiredAfter
        : undefined;
    const planPayload = scheduled ? input : { sources: input.sources };
    if (
      !(scheduled
        ? Check(ConversationInventory, planPayload)
        : Check(ConversationPlanInput, planPayload)) ||
      access.scope.visibility !== "private"
    ) {
      throw new Error("Expected scoped conversation candidates and a private checkpoint.");
    }
    this.assertReadable();
    return this.run(access, async (vault) => {
      const data = await vault.scan();
      const withdrawn = this.store.withDatabase((db) =>
        withdrawnIds(db, this.retrievalBinding(access)),
      );
      const resolve = this.checkpoints(
        data,
        withdrawn,
        access,
        new Set(input.sources.map((source) => source.sessionKey)),
      );
      const previousCursors: NonNullable<ConversationPlan["previousCursors"]> = [];
      const pending: string[] = [],
        covered: ConversationPlan["covered"] = [];
      const priority = new Map<string, number>();
      for (const source of input.sources) {
        const { sessionKey, updatedAt } = source;
        if (
          sessionKey.startsWith("agent:") &&
          !sessionKey.startsWith("agent:" + access.agentId + ":")
        ) {
          throw new Error("A selected source belongs to another agent.");
        }
        const { cursor, coveredRequestId } = resolve(sessionKey);
        const scopeCovered =
          cursor?.coveredFrom === undefined ||
          (requiredAfter !== undefined && requiredAfter >= cursor.coveredFrom);
        if (
          cursor &&
          cursor.partialBefore === undefined &&
          scopeCovered &&
          (cursor.listedAt === undefined
            ? cursor.through >= updatedAt
            : cursor.listedAt === updatedAt)
        ) {
          covered.push({
            sessionKey,
            updatedAt,
            through: cursor.through,
            ...(coveredRequestId ? { requestId: coveredRequestId } : {}),
          });
        } else {
          if (scheduled) {
            const createdAt =
              "createdAt" in source && typeof source.createdAt === "number"
                ? source.createdAt
                : updatedAt;
            priority.set(sessionKey, cursor?.listedAt ?? cursor?.through ?? createdAt);
          }
          pending.push(sessionKey);
          if (cursor) {
            const { requestId, through, partialBefore, resumeAfter, coveredFrom } = cursor;
            const recoverBoundary =
              partialBefore === undefined &&
              scopeCovered &&
              requestId &&
              this.store.withDatabase((db) =>
                publishedWindow(
                  this.row(db, scopeKey(access.scope), requestId),
                  access.agentId,
                  sessionKey,
                  through,
                  undefined,
                  coveredFrom,
                ),
              );
            previousCursors.push({
              sessionKey,
              through,
              ...(recoverBoundary ? { recoverBoundary: true } : {}),
              ...(partialBefore !== undefined ? { partialBefore } : {}),
              ...(resumeAfter !== undefined ? { resumeAfter } : {}),
              ...(coveredFrom !== undefined ? { coveredFrom } : {}),
            });
          }
        }
      }
      const ordered = scheduled
        ? pending.toSorted((a, b) => priority.get(a)! - priority.get(b)! || a.localeCompare(b))
        : pending;
      return { pending: ordered, covered, ...(previousCursors.length ? { previousCursors } : {}) };
    });
  }
  async finishConversation(
    input: FinishConversationInput,
    access: VaultAccess,
    listedAt?: number,
    recoverOnly = false,
    truncatedCount?: number,
    partialBefore?: number,
    coveredFrom?: number,
    checkpointKeys: readonly string[] = [],
  ): Promise<Receipt & { alreadyPublished?: true; checkpointReceipt?: Receipt }> {
    const isPartial = input.partial === true;
    if (
      !Check(FinishConversationInput, input) ||
      access.scope.visibility !== "private" ||
      (input.sessionKey.startsWith("agent:") &&
        !input.sessionKey.startsWith(`agent:${access.agentId}:`)) ||
      (isPartial &&
        (partialBefore === undefined ||
          !Number.isSafeInteger(partialBefore) ||
          partialBefore < 0 ||
          partialBefore > input.through)) ||
      (!isPartial && partialBefore !== undefined) ||
      (coveredFrom !== undefined &&
        (isPartial ||
          !Number.isSafeInteger(coveredFrom) ||
          coveredFrom < 0 ||
          coveredFrom > input.through)) ||
      input.lessons.some(
        (lesson) =>
          !lesson.text.trim() ||
          !lesson.excerpt.trim() ||
          Buffer.byteLength(lesson.excerpt) > REMEMBER_EXCERPT_MAX_BYTES,
      )
    ) {
      throw new Error(
        "Expected a private, fully read conversation window of this agent with cited lessons.",
      );
    }
    const scope = scopeKey(access.scope);
    const requestId = this.windowId(
      access.agentId,
      input.sessionKey,
      input.through,
      partialBefore,
      coveredFrom,
    );
    const normalizedInput =
      input.partial === false
        ? { sessionKey: input.sessionKey, through: input.through, lessons: input.lessons }
        : input;
    const intent = digest(
      canonical({
        operation: "finishConversation",
        input: normalizedInput,
        ...(partialBefore !== undefined ? { partialBefore } : {}),
        ...(coveredFrom !== undefined ? { coveredFrom } : {}),
      }),
    );
    await this.initialize(access);
    const prior = this.store.withDatabase((db) => this.row(db, scope, requestId));
    let published: (Receipt & { alreadyPublished: true }) | undefined;
    if (
      publishedWindow(
        prior,
        access.agentId,
        input.sessionKey,
        input.through,
        partialBefore,
        coveredFrom,
      )
    ) {
      const original = this.mutation(access, requestId).receipt;
      if (original?.state === "published") {
        published = { ...original, alreadyPublished: true };
      }
    }
    if (
      published &&
      (recoverOnly ||
        listedAt === undefined ||
        isPartial ||
        (input.lessons.length > 0 && prior?.intent === intent))
    ) {
      return published;
    }
    if (recoverOnly) {
      throw new Error("No published receipt is available for this covered window.");
    }
    if (prior && !published) {
      this.checkReplay(prior, intent);
      return this.resume(access, requestId);
    }
    const when = new Date(input.through).toISOString();
    const attribution = input.sessionKey + " through " + when;
    this.assertReadable();
    const { resolve, excerpts, fingerprint } = await this.run(access, async (vault) => {
      const data = await vault.scan();
      return this.store.withDatabase((db) => {
        const withdrawn = withdrawnIds(db, this.retrievalBinding(access));
        const plan = published
          ? []
          : planRemember(
              data,
              eligible(data, withdrawn, false),
              { items: input.lessons, attribution },
              withdrawn,
            );
        const pendingExcerpts = plan.flatMap((item, n) => {
          const { id, pending } = resolveExcerptUpload(
            db,
            this.config.root,
            scope,
            publicationRequestId(canonical(["conversation-excerpt", requestId, intent, n])),
          );
          const duplicate = item.duplicateOf || item.sameAs !== undefined;
          if (duplicate && !pending) {
            return [];
          }
          return [
            { id, pending, lesson: input.lessons[n]!, item: duplicate ? undefined : item, n },
          ];
        });
        return {
          resolve: this.checkpoints(
            data,
            withdrawn,
            access,
            new Set([...checkpointKeys, input.sessionKey]),
          ),
          excerpts: pendingExcerpts,
          fingerprint: data.ontology?.fingerprint,
        };
      });
    });
    if (!fingerprint) {
      throw new Error("The ontology is unavailable; nothing was learned.");
    }
    const { cursor, write } = resolve(input.sessionKey);
    const partialWidensCompleted =
      cursor?.coveredFrom !== undefined &&
      partialBefore !== undefined &&
      partialBefore < cursor.coveredFrom;
    const widensCoverage =
      cursor?.coveredFrom !== undefined &&
      (partialBefore !== undefined
        ? partialWidensCompleted
        : coveredFrom === undefined || coveredFrom < cursor.coveredFrom);
    if (
      published &&
      cursor &&
      cursor.partialBefore === undefined &&
      !widensCoverage &&
      (cursor.through > input.through ||
        (cursor.through === input.through &&
          (cursor.requestId !== requestId || cursor.listedAt === listedAt)))
    ) {
      return published;
    }
    if (cursor && cursor.partialBefore !== undefined) {
      if (cursor.through > input.through) {
        throw new Error("The checkpoint already covers a newer source window.");
      }
      if (partialBefore !== undefined && partialBefore >= cursor.partialBefore) {
        throw new Error("The checkpoint already covers this partial source window.");
      }
    } else {
      if (!published && !widensCoverage && cursor?.through === input.through) {
        throw new Error("No published receipt is available for this covered window.");
      }
      if (cursor && cursor.through > input.through) {
        throw new Error("The checkpoint already covers a newer source window.");
      }
    }
    const effectiveTruncatedCount =
      truncatedCount ?? (cursor?.through === input.through ? cursor.truncatedCount : undefined);
    const resumeAfter =
      partialBefore === undefined
        ? undefined
        : partialWidensCompleted
          ? undefined
          : cursor?.partialBefore !== undefined
            ? cursor.resumeAfter
            : cursor?.through;
    const refreshId = published && listedAt !== undefined ? randomUUID() : undefined;
    const items: BatchInput["items"] = [
      {
        key: "checkpoint",
        kind: "page",
        input: {
          type: "note",
          ...write(input.through, listedAt, requestId, refreshId, effectiveTruncatedCount, {
            partialBefore,
            resumeAfter,
            coveredFrom,
          }),
        },
      },
    ];
    if (published && refreshId && listedAt !== undefined) {
      const refreshed = await this.batch(
        {
          requestId: refreshId,
          expectedVaultId: this.config.vaultId,
          expectedOntologyFingerprint: fingerprint,
          items,
        },
        access,
        "agent",
        { intent: refreshIntent(requestId, listedAt) },
      );
      return refreshed.state === "published"
        ? { ...published, checkpointReceipt: refreshed }
        : refreshed;
    }
    const uploads = await this.attachMany(
      excerpts.map(({ lesson, id }) => ({
        requestId: id,
        filename: "excerpt.txt",
        mediaType: "text/plain",
        attribution,
        offset: 0,
        final: true,
        data: Buffer.from(lesson.excerpt).toString("base64"),
      })),
      access,
      new Map(excerpts.filter((entry) => entry.pending).map(({ id }) => [id, randomUUID()])),
    );
    for (const [index, { lesson, item, n }] of excerpts.entries()) {
      if (!item) {
        continue;
      }
      const upload = uploads[index]!;
      if (!upload.evidence) {
        throw new Error("The conversation excerpt was not retained; no checkpoint was published.");
      }
      items.push({
        key: "lesson" + n,
        kind: "claim",
        input: claimPayload(
          lesson,
          item,
          { ...upload.evidence, start_line: 1, end_line: lesson.excerpt.split(/\r?\n/).length },
          attribution,
        ),
      });
    }
    return this.batch(
      {
        requestId,
        expectedVaultId: this.config.vaultId,
        expectedOntologyFingerprint: fingerprint,
        items,
      },
      access,
      "agent",
      {
        intent,
        conversationWindow: {
          sessionKey: input.sessionKey,
          through: input.through,
          ...(partialBefore !== undefined ? { partialBefore } : {}),
          ...(coveredFrom !== undefined ? { coveredFrom } : {}),
        },
      },
    );
  }
}
