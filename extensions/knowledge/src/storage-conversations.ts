import { randomUUID } from "node:crypto";
import { Check } from "typebox/value";
import type { VaultAccess } from "./access.js";
import { resolveExcerptUpload } from "./attachments.js";
import type { BatchInput } from "./ingestion-contract.js";
import { requestId as requestIdSchema, type Receipt } from "./mutation-contract.js";
import { publicationRequestId } from "./publication-request-id.js";
import {
  type ConversationPlan,
  ConversationPlanInput,
  FinishConversationInput,
  REMEMBER_EXCERPT_MAX_BYTES,
} from "./remember-contract.js";
import { planRemember, claimPayload } from "./remember.js";
import { exactLookup, withdrawnIds, eligible } from "./retrieval.js";
import { StorageIngestion } from "./storage-ingestion.js";
import { canonical, scopeKey, type Plan } from "./storage-types.js";
import { digest } from "./vault.js";

const conversationCheckpointTitle = "Knowledge scribe checkpoint · Learn from conversations";
const checkpointShardLimit = 10_000;
const checkpointPartPrefix = conversationCheckpointTitle + " · Part ";

function checkpointTitle(part: number) {
  return part === 1 ? conversationCheckpointTitle : `${checkpointPartPrefix}${part}`;
}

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

function conversationCheckpoints(data: Parameters<typeof eligible>[0], withdrawn: Set<string>) {
  const shards = new Map<number, (typeof data.records)[number]>();
  const root = conversationCheckpoint(data, withdrawn);
  if (root) {
    shards.set(1, root);
  }
  for (const record of eligible(data, withdrawn, false)) {
    const title = record.title;
    if (!title.startsWith(checkpointPartPrefix)) {
      continue;
    }
    const part = Number(title.slice(checkpointPartPrefix.length));
    if (!Number.isSafeInteger(part) || part < 2 || checkpointTitle(part) !== title) {
      continue;
    }
    if (shards.has(part) || record.type !== "note") {
      throw new Error("The conversation checkpoint shard does not resolve to one exact note.");
    }
    shards.set(part, record);
  }
  return [...shards]
    .toSorted(([a], [b]) => a - b)
    .map(([part, record]) => ({
      part,
      record,
      lines: record.body.split("\n"),
    }));
}

type ConversationCursor = {
  through: number;
  listedAt?: number;
  requestId?: string;
  rows: number[];
};
const checkpointStamp =
  /\b(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}| UTC)|\d{13})\b/giu;

function checkpointCursor(lines: string[], key: string): ConversationCursor | undefined {
  let cursor: ConversationCursor | undefined;
  let mentioned = false;
  const ambiguous = () =>
    new Error(
      "The saved checkpoint for " +
        key +
        " is ambiguous. Preserve its last learned time and put that key and its ISO timestamp on one row before continuing.",
    );
  for (const [index, line] of lines.entries()) {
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
      const tokens = line.split(/[\s|`"'{}()[\],;=*<>—–]+/u);
      const matchesKey = (token: string) =>
        token === key || token === key + ":" || token === key + ".";
      if (!tokens.some(matchesKey)) {
        continue;
      }
      const remaining = line.replaceAll(key, "");
      if (/\b(?:skipped|unread|failed|not (?:read|learned|processed))\b/iu.test(remaining)) {
        continue;
      }
      mentioned = true;
      if (tokens.some((token) => token.startsWith("agent:") && !matchesKey(token))) {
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
      entry = { through, rows };
    }
    if (cursor && cursor.through !== entry.through) {
      throw ambiguous();
    }
    if (cursor) {
      const rows = [...cursor.rows, ...entry.rows];
      cursor = { ...(entry.requestId ? entry : cursor), rows };
    } else {
      cursor = entry;
    }
  }
  if (!cursor && mentioned) {
    throw ambiguous();
  }
  return cursor;
}

function findCursor(shards: ReturnType<typeof conversationCheckpoints>, key: string) {
  let found: { shard: (typeof shards)[number]; cursor: ConversationCursor } | undefined;
  for (const shard of shards) {
    const cursor = checkpointCursor(shard.lines, key);
    if (!cursor) {
      continue;
    }
    if (
      !found ||
      cursor.through > found.cursor.through ||
      (cursor.through === found.cursor.through && (cursor.requestId || !found.cursor.requestId))
    ) {
      found = { shard, cursor };
    }
  }
  return found;
}

function appendRow(body: string, row: string) {
  return body + (body && !body.endsWith("\n") ? "\n" : "") + row + "\n";
}

export class StorageConversations extends StorageIngestion {
  async planConversations(input: ConversationPlanInput, access: VaultAccess) {
    if (!Check(ConversationPlanInput, input) || access.scope.visibility !== "private") {
      throw new Error("Expected scoped conversation candidates and a private checkpoint.");
    }
    return this.run(access, async (vault) => {
      const data = await vault.scan();
      const withdrawn = this.store.withDatabase((db) =>
        withdrawnIds(db, this.retrievalBinding(access)),
      );
      const shards = conversationCheckpoints(data, withdrawn);
      const previousCursors: { sessionKey: string; through: number }[] = [];
      const pending: string[] = [],
        covered: ConversationPlan["covered"] = [];
      for (const { sessionKey, updatedAt } of input.sources) {
        if (
          sessionKey.startsWith("agent:") &&
          !sessionKey.startsWith("agent:" + access.agentId + ":")
        ) {
          throw new Error("A selected source belongs to another agent.");
        }
        const cursor = findCursor(shards, sessionKey)?.cursor;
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
          pending.push(sessionKey);
          if (cursor) {
            previousCursors.push({ sessionKey, through: cursor.through });
          }
        }
      }
      return { pending, covered, ...(previousCursors.length ? { previousCursors } : {}) };
    });
  }
  async finishConversation(
    input: FinishConversationInput,
    access: VaultAccess,
    listedAt?: number,
    recoverOnly = false,
  ): Promise<Receipt & { alreadyPublished?: true }> {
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
    if (prior?.state === "published") {
      const plan: Plan = JSON.parse(prior.plan);
      if (
        plan.agentId === access.agentId &&
        plan.conversationWindow?.sessionKey === input.sessionKey &&
        plan.conversationWindow.through === input.through
      ) {
        const original = this.mutation(access, requestId).receipt;
        if (original?.state === "published") {
          published = { ...original, alreadyPublished: true };
        }
      }
    }
    if (published && (recoverOnly || listedAt === undefined)) {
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
    const { shards, excerpts, fingerprint } = await this.run(access, async (vault) => {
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
          shards: conversationCheckpoints(data, withdrawn),
          excerpts: pendingExcerpts,
          fingerprint: data.ontology?.fingerprint,
        };
      });
    });
    if (!fingerprint) {
      throw new Error("The ontology is unavailable; nothing was learned.");
    }
    const found = findCursor(shards, input.sessionKey);
    const cursor = found?.cursor;
    if (
      published &&
      (cursor?.through !== input.through ||
        cursor.requestId !== requestId ||
        cursor.listedAt === listedAt)
    ) {
      return published;
    }
    if (cursor && cursor.through > input.through) {
      throw new Error("The checkpoint already covers a newer source window.");
    }
    const row = [input.sessionKey, when, listedAt ?? "", requestId].join("\t");
    const last = shards.at(-1);
    let target = found?.shard ?? last;
    let body = appendRow(target?.record.body ?? "", row);
    if (found) {
      const lines = [...found.shard.lines];
      for (const index of found.cursor.rows.slice(1).toReversed()) {
        lines.splice(index, 1);
      }
      lines[found.cursor.rows[0]!] = row;
      body = lines.join("\n");
    }
    if (
      body.length > checkpointShardLimit &&
      (!found || body.length > found.shard.record.body.length)
    ) {
      target = last && !checkpointCursor(last.lines, input.sessionKey) ? last : undefined;
      body = appendRow(target?.record.body ?? "", row);
      if (body.length > checkpointShardLimit) {
        target = undefined;
        body = appendRow("", row);
      }
    }
    const checkpoint = target?.record;
    const title = checkpointTitle(target?.part ?? (last?.part ?? 0) + 1);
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
      return refreshed.state === "published" ? published : refreshed;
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
