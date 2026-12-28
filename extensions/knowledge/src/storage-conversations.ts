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
        const keys = new Set([line.split("\t", 1)[0]!, ...checkpointTokens(line)]);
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
      type Location = { page: (typeof pages)[number]; cursor: ConversationCursor };
      let match: Location | undefined;
      const locations: Location[] = [];
      let skippedAt = -Infinity;
      for (const page of pages) {
        const positions = page.byKey.get(key) ?? [];
        const colon = page.byKey.get(key + ":");
        const period = page.byKey.get(key + ".");
        if (!positions.length && !colon && !period) {
          continue;
        }
        const parsed = checkpointCursor(
          page.lines,
          key,
          colon || period
            ? [...new Set([...positions, ...(colon ?? []), ...(period ?? [])])].toSorted(
                (a, b) => a - b,
              )
            : positions,
        );
        skippedAt = Math.max(skippedAt, parsed.skippedAt);
        const { cursor } = parsed;
        if (!cursor) {
          continue;
        }
        if (!match || cursor.through > match.cursor.through) {
          match = { page, cursor };
          locations.length = 0;
          locations.push(match);
        } else if (cursor.through === match.cursor.through) {
          locations.push({ page, cursor });
          match = {
            page: match.page,
            cursor: mergeCursorActivity(match.cursor, cursor),
          };
        }
      }
      if (skippedAt > (match?.cursor.through ?? -Infinity)) {
        throw ambiguousCheckpoint(key);
      }
      return match && { ...match, locations };
    },
  };
}

type ConversationCursor = {
  through: number;
  listedAt?: number;
  requestId?: string;
  rows: number[];
};
const checkpointStamp =
  /\b(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}| UTC)?|\d{13})\b/giu;

function qualifiedStamp(date: string) {
  return /^\d{13}$|(?:Z|[+-]\d{2}:?\d{2}| UTC)$/iu.test(date);
}

function ambiguousCheckpoint(key: string) {
  return new Error(
    "The saved checkpoint for " +
      key +
      " is ambiguous. Preserve its last learned time and put that key and its ISO timestamp on one row before continuing.",
  );
}

function mergeCursorActivity(
  first: ConversationCursor,
  other: ConversationCursor,
): ConversationCursor {
  const listedAt = Math.max(first.listedAt ?? -Infinity, other.listedAt ?? -Infinity);
  return {
    ...first,
    requestId: first.requestId ?? other.requestId,
    ...(Number.isFinite(listedAt) ? { listedAt } : {}),
  };
}

function checkpointCursor(lines: string[], key: string, positions: number[]) {
  let cursor: ConversationCursor | undefined;
  let mentioned = false;
  let skippedAt = -Infinity;
  for (const index of positions) {
    const line = lines[index]!;
    if (!line.includes(key)) {
      continue;
    }
    const [column, stamp, activity, receiptId] = line.split("\t");
    const tabTime = Date.parse(stamp ?? "");
    let entry: ConversationCursor;
    if (column === key && Number.isFinite(tabTime)) {
      entry = {
        through: tabTime,
        rows: [index],
        ...(activity && Number.isSafeInteger(Number(activity))
          ? { listedAt: Number(activity) }
          : {}),
        ...(receiptId && Check(requestIdSchema, receiptId) ? { requestId: receiptId } : {}),
      };
    } else {
      const tokens = checkpointTokens(line);
      const matchesKey = (token: string) =>
        token === key || token === key + ":" || token === key + ".";
      if (!tokens.some(matchesKey)) {
        continue;
      }
      const remaining = line.replaceAll(key, "");
      const unlearned = /\b(?:skipped|unread|failed|not (?:read|learned|processed))\b/iu.test(
        remaining,
      );
      if (tokens.some((token) => token.startsWith("agent:") && !matchesKey(token))) {
        mentioned = true;
        continue;
      }
      const timestamps = (text: string) =>
        text.match(checkpointStamp)?.filter((date) => unlearned || qualifiedStamp(date));
      let dates = timestamps(remaining);
      const rows = [index];
      const next = lines[index + 1];
      if (!dates?.length && next) {
        const field = next.replace(checkpointStamp, "").replace(/[\s|`"'*_:=—–-]/gu, "");
        if (
          /^(?:through|cursor|timestamp|(?:last)?(?:learned|read|processed|message)(?:at|time|timestamp)?)?$/iu.test(
            field,
          )
        ) {
          dates = timestamps(next);
          if (dates?.length) {
            rows.push(index + 1);
          }
        }
      }
      if (!dates?.length) {
        const continuation = next && !next.includes("agent:") && /\d/u.test(next);
        mentioned ||= !unlearned || /\d/u.test(remaining) || Boolean(continuation);
        continue;
      }
      const stamps = new Set(
        dates.map((date) =>
          /^\d+$/u.test(date) ? Number(date) : qualifiedStamp(date) ? Date.parse(date) : Number.NaN,
        ),
      );
      if (unlearned) {
        for (const time of stamps) {
          if (Number.isFinite(time)) {
            skippedAt = Math.max(skippedAt, time);
          } else {
            mentioned = true;
          }
        }
        continue;
      }
      const [through] = stamps;
      if (stamps.size !== 1 || through === undefined || !Number.isFinite(through)) {
        throw ambiguousCheckpoint(key);
      }
      entry = { through, rows };
    }
    if (cursor && cursor.through !== entry.through) {
      throw ambiguousCheckpoint(key);
    }
    if (cursor) {
      const rows = [...cursor.rows, ...entry.rows];
      cursor = { ...mergeCursorActivity(cursor, entry), rows };
    } else {
      cursor = entry;
    }
  }
  if (!cursor && mentioned) {
    throw ambiguousCheckpoint(key);
  }
  return { cursor, skippedAt };
}

function publishedWindow(
  row: Row | undefined,
  agentId: string,
  sessionKey: string,
  through: number,
) {
  if (row?.state !== "published") {
    return false;
  }
  const plan: Plan = JSON.parse(row.plan);
  return (
    plan.agentId === agentId &&
    plan.conversationWindow?.sessionKey === sessionKey &&
    plan.conversationWindow.through === through
  );
}

export class StorageConversations extends StorageIngestion {
  async planConversations(
    input: ConversationPlanInput | import("typebox").Static<typeof ConversationInventory>,
    access: VaultAccess,
  ) {
    const scheduled = "batchLimit" in input;
    if (
      !(scheduled ? Check(ConversationInventory, input) : Check(ConversationPlanInput, input)) ||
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
        if (
          cursor &&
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
            const { requestId, through } = cursor;
            const recoverBoundary =
              requestId &&
              this.store.withDatabase((db) =>
                publishedWindow(
                  this.row(db, scopeKey(access.scope), requestId),
                  access.agentId,
                  sessionKey,
                  through,
                ),
              );
            previousCursors.push({
              sessionKey,
              through,
              ...(recoverBoundary ? { recoverBoundary: true } : {}),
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
  ): Promise<Receipt & { alreadyPublished?: true; checkpointReceipt?: Receipt }> {
    if (
      !Check(FinishConversationInput, input) ||
      access.scope.visibility !== "private" ||
      (input.sessionKey.startsWith("agent:") &&
        !input.sessionKey.startsWith(`agent:${access.agentId}:`)) ||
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
    ]);
    const hex = digest(source);
    const requestId = [
      hex.slice(0, 8),
      hex.slice(8, 12),
      "8" + hex.slice(13, 16),
      "a" + hex.slice(17, 20),
      hex.slice(20, 32),
    ].join("-");
    const intent = digest(canonical({ operation: "finishConversation", input }));
    await this.initialize(access);
    const prior = this.store.withDatabase((db) => this.row(db, scope, requestId));
    let published: (Receipt & { alreadyPublished: true }) | undefined;
    if (publishedWindow(prior, access.agentId, input.sessionKey, input.through)) {
      const original = this.mutation(access, requestId).receipt;
      if (original?.state === "published") {
        published = { ...original, alreadyPublished: true };
      }
    }
    if (
      published &&
      (recoverOnly ||
        listedAt === undefined ||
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
    if (
      published &&
      cursor &&
      (cursor.through > input.through ||
        (cursor.through === input.through &&
          (cursor.requestId !== requestId || cursor.listedAt === listedAt)))
    ) {
      return published;
    }
    if (!published && cursor?.through === input.through) {
      throw new Error("No published receipt is available for this covered window.");
    }
    if (cursor && cursor.through > input.through) {
      throw new Error("The checkpoint already covers a newer source window.");
    }
    const row = [input.sessionKey, when, listedAt ?? "", requestId].join("\t");
    if (cursor) {
      for (const index of cursor.rows.slice(1).toReversed()) {
        lines.splice(index, 1);
      }
      lines[cursor.rows[0]!] = row;
    }
    let body = cursor
      ? lines.join("\n")
      : previous + (previous && !previous.endsWith("\n") ? "\n" : "") + row + "\n";
    let title = checkpoint?.title ?? conversationCheckpointTitle;
    if (body.length > 10_000 && body.length > previous.length) {
      const last = parts.last;
      const tail = last?.note.body.trimEnd() ?? "";
      if (
        last &&
        last.note !== checkpoint &&
        !last.byKey.has(input.sessionKey) &&
        tail.length + row.length + 2 <= 10_000
      ) {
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
      if (match && listedAt !== undefined) {
        for (const { page, cursor: saved } of match.locations) {
          if (
            page.note === checkpoint ||
            saved.listedAt === undefined ||
            saved.listedAt <= listedAt
          ) {
            continue;
          }
          const updated = [...page.lines];
          for (const index of saved.rows) {
            const fields = updated[index]!.split("\t");
            if (fields[0] === input.sessionKey && Number(fields[2]) > listedAt) {
              fields[2] = String(listedAt);
              updated[index] = fields.join("\t");
            }
          }
          const { id, revision, hash } = page.note;
          items.push({
            key: "activity" + items.length,
            kind: "page",
            input: {
              id,
              title: page.note.title,
              type: "note",
              body: updated.join("\n"),
              expectedRevision: revision,
              expectedHash: hash,
            },
          });
        }
      }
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
      { intent, conversationWindow: { sessionKey: input.sessionKey, through: input.through } },
    );
  }
}
