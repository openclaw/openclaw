import { randomUUID } from "node:crypto";
import { Check } from "typebox/value";
import type { VaultAccess } from "./access.js";
import { resolveExcerptUpload } from "./attachments.js";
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

const conversationCheckpointTitle = "Knowledge scribe checkpoint · Learn from conversations";
function conversationCheckpoint(data: Parameters<typeof exactLookup>[0], withdrawn: Set<string>) {
  const found = exactLookup(data, { query: conversationCheckpointTitle, kind: "page" }, withdrawn);
  const checkpoint = data.records.find((r) => r.id === found.hits[0]?.record.id);
  if (
    found.outcome === "ambiguous" ||
    (checkpoint && (checkpoint.title !== conversationCheckpointTitle || checkpoint.type !== "note"))
  ) {
    throw new Error("The conversation checkpoint does not resolve to one exact note.");
  }
  return checkpoint;
}

const checkpointTokens = (line: string) => line.split(/[\s|`"'{}()[\],;=*<>—–]+/u);
const partPrefix = `${conversationCheckpointTitle} · Part `;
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
  const pages = [...parts]
    .toSorted(([a], [b]) => b - a)
    .map(([n, note]) => {
      const lines = note.body.split("\n");
      const byKey = new Map<string, number[]>();
      for (const [index, line] of lines.entries()) {
        const firstColumn = line.split("\t", 1)[0]!;
        const keys = new Set([
          firstColumn,
          ...(firstColumn.startsWith("partial:") ? [firstColumn.slice("partial:".length)] : []),
          ...checkpointTokens(line),
        ]);
        for (const key of keys) {
          if (!key) {
            continue;
          }
          const positions = byKey.get(key) ?? [];
          positions.push(index);
          byKey.set(key, positions);
        }
      }
      return { n, note, lines, byKey };
    });
  return {
    last: pages[0],
    locate(key: string) {
      let match: { page: (typeof pages)[number]; cursor: ConversationCursor } | undefined;
      for (const page of pages) {
        const positions = page.byKey.get(key) ?? [];
        const colon = page.byKey.get(key + ":");
        const period = page.byKey.get(key + ".");
        if (!positions.length && !colon && !period) {
          continue;
        }
        const cursor = checkpointCursor(
          page.lines,
          key,
          colon || period
            ? [...new Set([...positions, ...(colon ?? []), ...(period ?? [])])].toSorted(
                (a, b) => a - b,
              )
            : positions,
        );
        if (
          cursor &&
          (!match ||
            cursor.through > match.cursor.through ||
            (cursor.through === match.cursor.through &&
              cursor.partialBefore === undefined &&
              match.cursor.partialBefore !== undefined &&
              !(
                cursor.coveredFrom !== undefined && match.cursor.partialBefore < cursor.coveredFrom
              )))
        ) {
          match = { page, cursor };
        }
      }
      return match;
    },
  };
}

type ConversationCursor = {
  through: number;
  listedAt?: number;
  requestId?: string;
  truncatedCount?: number;
  partialBefore?: number;
  resumeAfter?: number;
  coveredFrom?: number;
  rows: number[];
  completedRows?: number[];
  partialRows?: number[];
};
const checkpointStamp =
  /\b(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}| UTC)|\d{13})\b/giu;

function checkpointCursor(
  lines: string[],
  key: string,
  positions: number[],
): ConversationCursor | undefined {
  let completed: ConversationCursor | undefined;
  let partial: ConversationCursor | undefined;
  let mentioned = false;
  const ambiguous = () =>
    new Error(
      "The saved checkpoint for " +
        key +
        " is ambiguous. Preserve its last learned time and put that key and its ISO timestamp on one row before continuing.",
    );
  for (const index of positions) {
    const line = lines[index]!;
    if (!line.includes(key)) {
      continue;
    }
    const [column, stamp, third, fourth, fifth] = line.split("\t");
    const tabTime = Date.parse(stamp ?? "");
    if (column === `partial:${key}` && Number.isFinite(tabTime)) {
      const partialBefore =
        third && Number.isSafeInteger(Number(third)) ? Number(third) : undefined;
      if (partialBefore === undefined || partialBefore < 0) {
        continue;
      }
      const resumeMatch = /^resume:(\d+)$/u.exec(fifth ?? "");
      const resumeAfter = resumeMatch ? Number(resumeMatch[1]) : undefined;
      const entry: ConversationCursor = {
        through: tabTime,
        rows: [index],
        partialRows: [index],
        partialBefore,
        ...(fourth && Check(requestIdSchema, fourth) ? { requestId: fourth } : {}),
        ...(resumeAfter !== undefined && Number.isSafeInteger(resumeAfter) ? { resumeAfter } : {}),
      };
      if (
        !partial ||
        entry.through > partial.through ||
        (entry.through === partial.through && entry.partialBefore! < partial.partialBefore!)
      ) {
        partial = partial
          ? {
              ...entry,
              rows: [...partial.rows, index],
              partialRows: [...(partial.partialRows ?? partial.rows), index],
            }
          : entry;
      } else {
        partial = {
          ...partial,
          rows: [...partial.rows, index],
          partialRows: [...(partial.partialRows ?? partial.rows), index],
        };
      }
      continue;
    }
    let entry: ConversationCursor;
    if (column === key && Number.isFinite(tabTime)) {
      const metaTokens = (fifth ?? "").split(/\s+/u).filter(Boolean);
      let parsedTruncated: number | undefined;
      let coveredFrom: number | undefined;
      for (const token of metaTokens) {
        const truncatedMatch = /^truncated=(\d+)$/u.exec(token);
        if (truncatedMatch) {
          parsedTruncated = Number(truncatedMatch[1]);
        }
        const sinceMatch = /^since:(\d+)$/u.exec(token);
        if (sinceMatch) {
          coveredFrom = Number(sinceMatch[1]);
        }
      }
      entry = {
        through: tabTime,
        rows: [index],
        completedRows: [index],
        ...(third && Number.isSafeInteger(Number(third)) ? { listedAt: Number(third) } : {}),
        ...(fourth && Check(requestIdSchema, fourth) ? { requestId: fourth } : {}),
        ...(parsedTruncated !== undefined &&
        Number.isSafeInteger(parsedTruncated) &&
        parsedTruncated > 0
          ? { truncatedCount: parsedTruncated }
          : {}),
        ...(coveredFrom !== undefined && Number.isSafeInteger(coveredFrom) ? { coveredFrom } : {}),
      };
    } else {
      const tokens = checkpointTokens(line);
      const matchesKey = (token: string) =>
        token === key || token === key + ":" || token === key + ".";
      if (!tokens.some(matchesKey)) {
        continue;
      }
      mentioned = true;
      if (tokens.some((token) => token.startsWith("agent:") && !matchesKey(token))) {
        continue;
      }
      const remaining = line.replaceAll(key, "");
      if (/\b(?:skipped|unread|failed|not (?:read|learned|processed))\b/iu.test(remaining)) {
        continue;
      }
      let dates = remaining.match(checkpointStamp);
      const rows = [index];
      const next = lines[index + 1];
      if (!dates && next) {
        const field = next.replace(checkpointStamp, "").replace(/[\s|`"'*_:=—–-]/gu, "");
        if (
          /^(?:through|cursor|timestamp|(?:last)?(?:learned|read|processed|message)(?:at|time|timestamp)?)?$/iu.test(
            field,
          )
        ) {
          dates = next.match(checkpointStamp);
          if (dates) {
            rows.push(index + 1);
          }
        }
      }
      if (!dates) {
        continue;
      }
      const stamps = new Set(
        dates.map((date) => (/^\d+$/u.test(date) ? Number(date) : Date.parse(date))),
      );
      const [through] = stamps;
      if (stamps.size !== 1 || through === undefined || !Number.isFinite(through)) {
        throw ambiguous();
      }
      entry = { through, rows, completedRows: rows };
    }
    if (completed && completed.through !== entry.through) {
      throw ambiguous();
    }
    if (completed) {
      const rows = [...completed.rows, ...entry.rows];
      completed = {
        ...(entry.requestId ? entry : completed),
        rows,
        completedRows: rows,
      };
    } else {
      completed = entry;
    }
  }
  if (!completed && !partial && mentioned) {
    throw ambiguous();
  }
  if (completed && partial) {
    const rows = [...completed.rows, ...partial.rows].toSorted((a, b) => a - b);
    const partialWidensCompleted =
      completed.coveredFrom !== undefined && partial.partialBefore! < completed.coveredFrom;
    if (completed.through >= partial.through && !partialWidensCompleted) {
      return {
        ...completed,
        rows,
        completedRows: completed.rows,
        partialRows: partial.rows,
      };
    }
    return {
      ...partial,
      ...(partial.resumeAfter === undefined && !partialWidensCompleted
        ? { resumeAfter: completed.through }
        : {}),
      ...(completed.coveredFrom !== undefined ? { coveredFrom: completed.coveredFrom } : {}),
      ...(completed.through === partial.through && completed.truncatedCount !== undefined
        ? { truncatedCount: completed.truncatedCount }
        : {}),
      rows,
      completedRows: completed.rows,
      partialRows: partial.rows,
    };
  }
  return partial ?? completed;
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
      const parts = checkpointParts(data, withdrawn);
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
        const cursor = parts.locate(sessionKey)?.cursor;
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
            ...(cursor.requestId ? { requestId: cursor.requestId } : {}),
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
    const source = canonical([
      "finishConversation",
      this.config.vaultId,
      access.agentId,
      input.sessionKey,
      input.through,
      ...(partialBefore !== undefined
        ? ["partial", partialBefore]
        : coveredFrom !== undefined
          ? ["since", coveredFrom]
          : []),
    ]);
    const hex = digest(source);
    const requestId = [
      hex.slice(0, 8),
      hex.slice(8, 12),
      "8" + hex.slice(13, 16),
      "a" + hex.slice(17, 20),
      hex.slice(20, 32),
    ].join("-");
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
    if (published && (recoverOnly || listedAt === undefined || isPartial)) {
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
    const { parts, excerpts, fingerprint } = await this.run(access, async (vault) => {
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
          parts: checkpointParts(data, withdrawn),
          excerpts: pendingExcerpts,
          fingerprint: data.ontology?.fingerprint,
        };
      });
    });
    if (!fingerprint) {
      throw new Error("The ontology is unavailable; nothing was learned.");
    }
    const match = parts.locate(input.sessionKey);
    const cursor = match?.cursor;
    let checkpoint = (match?.page ?? parts.last)?.note;
    const previous = checkpoint?.body ?? "";
    const lines = previous.split("\n");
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
    const truncatedNote =
      typeof effectiveTruncatedCount === "number" &&
      Number.isSafeInteger(effectiveTruncatedCount) &&
      effectiveTruncatedCount > 0
        ? `truncated=${effectiveTruncatedCount}`
        : undefined;
    const completedMeta = [
      ...(coveredFrom !== undefined ? [`since:${coveredFrom}`] : []),
      ...(truncatedNote ? [truncatedNote] : []),
    ];
    const resumeAfter =
      partialBefore === undefined
        ? undefined
        : partialWidensCompleted
          ? undefined
          : cursor?.partialBefore !== undefined
            ? cursor.resumeAfter
            : cursor?.through;
    const row =
      partialBefore !== undefined
        ? [
            `partial:${input.sessionKey}`,
            when,
            String(partialBefore),
            requestId,
            ...(resumeAfter !== undefined ? [`resume:${resumeAfter}`] : []),
          ].join("\t")
        : [
            input.sessionKey,
            when,
            listedAt ?? "",
            requestId,
            ...(completedMeta.length ? [completedMeta.join(" ")] : []),
          ].join("\t");
    let body: string;
    if (partialBefore !== undefined) {
      const replaceRows = cursor?.partialRows ?? [];
      if (replaceRows.length > 0) {
        for (const index of replaceRows.slice(1).toReversed()) {
          lines.splice(index, 1);
        }
        lines[replaceRows[0]!] = row;
        body = lines.join("\n");
      } else {
        body = previous + (previous && !previous.endsWith("\n") ? "\n" : "") + row + "\n";
      }
    } else if (cursor) {
      for (const index of cursor.rows.slice(1).toReversed()) {
        lines.splice(index, 1);
      }
      lines[cursor.rows[0]!] = row;
      body = lines.join("\n");
    } else {
      body = previous + (previous && !previous.endsWith("\n") ? "\n" : "") + row + "\n";
    }
    let title = checkpoint?.title ?? conversationCheckpointTitle;
    if (body.length > 10_000 && body.length > previous.length) {
      const last = parts.last;
      const tail = last?.note.body.trimEnd() ?? "";
      if (last && last.note !== checkpoint && tail.length + row.length + 2 <= 10_000) {
        checkpoint = last.note;
        title = checkpoint.title;
        body = `${tail}\n${row}\n`;
      } else {
        checkpoint = undefined;
        title = partPrefix + ((last?.n ?? 1) + 1);
        body = row + "\n";
      }
    }
    const items: BatchInput["items"] = [
      {
        key: "checkpoint",
        kind: "page",
        input: {
          title,
          type: "note",
          body,
          ...(checkpoint
            ? {
                id: checkpoint.id,
                expectedRevision: checkpoint.revision,
                expectedHash: checkpoint.hash,
              }
            : {}),
        },
      },
    ];
    if (published) {
      const refreshed = await this.batch(
        {
          requestId: randomUUID(),
          expectedVaultId: this.config.vaultId,
          expectedOntologyFingerprint: fingerprint,
          items,
        },
        access,
        "agent",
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
