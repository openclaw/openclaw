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
const partialPrefix = "segment-v1:";
function segmentKey(key: string) {
  return partialPrefix + Buffer.from(key).toString("base64url");
}
const partPrefix = `${conversationCheckpointTitle} · Part `;
function checkpointParts(
  data: Parameters<typeof exactLookup>[0],
  withdrawn: Set<string>,
  verifiedCompletion: (key: string, cursor: ConversationCursor) => boolean,
) {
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
      let match: { page: (typeof pages)[number]; cursor: ConversationCursor } | undefined;
      let partial: typeof match;
      const encoded = segmentKey(key);
      for (const page of pages) {
        const incomplete = page.byKey.get(encoded);
        if (incomplete) {
          const cursor = segmentCursor(page.lines, encoded, incomplete);
          partial = { page, cursor: partial ? { ...cursor, invalid: true } : cursor };
        }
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
        if (cursor && (!match || cursor.through > match.cursor.through)) {
          match = { page, cursor };
        }
      }
      if (match && partial) {
        if (!partial.cursor.invalid && verifiedCompletion(key, match.cursor)) {
          if (match.page !== partial.page) {
            return { ...match, obsolete: partial };
          }
          match.cursor.rows = [...match.cursor.rows, ...partial.cursor.rows].toSorted(
            (a, b) => a - b,
          );
          return match;
        }
        partial.cursor.invalid = true;
      }
      return partial ?? match;
    },
  };
}

type ConversationCursor = {
  through: number;
  forward?: string;
  invalid?: boolean;
  listedAt?: number;
  requestId?: string;
  rows: number[];
};
function segmentCursor(lines: string[], key: string, rows: number[]): ConversationCursor {
  const [column, stamp, activity, requestId, forward, extra] = lines[rows[0]!]!.split("\t");
  const through = Number.parseInt(stamp?.slice(8) ?? "", 36);
  if (
    rows.length !== 1 ||
    column !== key ||
    activity !== "" ||
    extra !== undefined ||
    !Number.isSafeInteger(through) ||
    through < 0 ||
    stamp !== `segment:${through.toString(36)}` ||
    !Check(requestIdSchema, requestId) ||
    !forward
  ) {
    return { rows, through: 0, forward: "", invalid: true };
  }
  return { rows, through, requestId, forward };
}

const checkpointStamp =
  /\b(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}| UTC)|\d{13})\b/giu;

function checkpointCursor(
  lines: string[],
  key: string,
  positions: number[],
): ConversationCursor | undefined {
  let cursor: ConversationCursor | undefined;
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

type ConversationSegment = {
  from?: string;
  expectedRequestId?: string;
  next?: string;
  through?: number;
  retire?: true;
};

function conversationRequestId(
  vaultId: string,
  agentId: string,
  sessionKey: string,
  through: number,
  segment?: ConversationSegment,
) {
  const source = canonical([
    "finishConversation",
    vaultId,
    agentId,
    sessionKey,
    through,
    ...(segment?.retire ? ["retire", segment.from] : segment?.next ? [segment.next] : []),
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
  private verifiedCursor(access: VaultAccess, sessionKey: string, cursor: ConversationCursor) {
    const { requestId, through, forward } = cursor;
    return (
      !cursor.invalid &&
      requestId !== undefined &&
      (forward === undefined ||
        requestId ===
          conversationRequestId(this.config.vaultId, access.agentId, sessionKey, through, {
            next: forward,
          })) &&
      this.store.withDatabase((db) =>
        publishedWindow(
          this.row(db, scopeKey(access.scope), requestId),
          access.agentId,
          sessionKey,
          through,
        ),
      )
    );
  }

  private checkpointParts(
    data: Parameters<typeof exactLookup>[0],
    withdrawn: Set<string>,
    access: VaultAccess,
  ) {
    return checkpointParts(
      data,
      withdrawn,
      (key, cursor) =>
        cursor.requestId ===
          conversationRequestId(this.config.vaultId, access.agentId, key, cursor.through) &&
        this.verifiedCursor(access, key, cursor),
    );
  }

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
      const parts = this.checkpointParts(data, withdrawn, access);
      const segments: {
        sessionKey: string;
        forward: string;
        through: number;
        requestId?: string;
        invalid?: boolean;
      }[] = [];
      const previousCursors: NonNullable<ConversationPlan["previousCursors"]> = [];
      const pending: string[] = [],
        covered: ConversationPlan["covered"] = [];
      let filteredCount = 0;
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
          scheduled &&
          cursor?.through === 0 &&
          cursor.forward === `filtered:${updatedAt}` &&
          this.verifiedCursor(access, sessionKey, cursor)
        ) {
          filteredCount++;
          continue;
        }
        if (
          cursor &&
          cursor.forward === undefined &&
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
            const recoverBoundary = this.verifiedCursor(access, sessionKey, cursor);
            if (cursor.forward !== undefined) {
              segments.push({
                sessionKey,
                through,
                forward: cursor.forward,
                ...(recoverBoundary ? { requestId } : { invalid: true }),
              });
              continue;
            }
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
      return {
        pending: ordered,
        ...(filteredCount ? { filteredCount } : {}),
        covered,
        ...(segments.length ? { segments } : {}),
        ...(previousCursors.length ? { previousCursors } : {}),
      };
    });
  }
  async finishConversation(
    request: FinishConversationInput,
    access: VaultAccess,
    listedAt?: number,
    recoverOnly = false,
    segment?: ConversationSegment,
  ): Promise<Receipt & { alreadyPublished?: true; checkpointReceipt?: Receipt }> {
    if (
      !Check(FinishConversationInput, request) ||
      access.scope.visibility !== "private" ||
      (request.sessionKey.startsWith("agent:") &&
        !request.sessionKey.startsWith(`agent:${access.agentId}:`)) ||
      request.lessons.some(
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
    const input =
      segment?.through !== undefined && segment.through > request.through
        ? { ...request, through: segment.through }
        : request;
    const filtered =
      segment?.retire &&
      input.through === 0 &&
      listedAt !== undefined &&
      !segment.next &&
      !input.lessons.length
        ? `filtered:${listedAt}`
        : undefined;
    const next = filtered ?? segment?.next;
    const requestId = conversationRequestId(
      this.config.vaultId,
      access.agentId,
      input.sessionKey,
      input.through,
      filtered ? { next: filtered } : segment,
    );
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
    if (recoverOnly) {
      if (published) {
        return published;
      }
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
          parts: this.checkpointParts(data, withdrawn, access),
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
    if (cursor?.forward !== undefined && !this.verifiedCursor(access, input.sessionKey, cursor)) {
      throw new Error("No verified receipt for the unfinished segment.");
    }
    if (
      published &&
      !cursor &&
      segment?.retire &&
      segment.from &&
      !segment.next &&
      prior?.intent === intent
    ) {
      return published;
    }
    if (
      published &&
      cursor?.requestId === requestId &&
      cursor.forward === next &&
      (cursor.forward !== undefined || cursor.listedAt === listedAt || listedAt === undefined)
    ) {
      return published;
    }
    if (
      cursor?.forward !== segment?.from ||
      (segment?.expectedRequestId !== undefined && cursor?.requestId !== segment.expectedRequestId)
    ) {
      throw new Error("Segment boundary changed. Replan.");
    }
    if (
      published &&
      !segment &&
      (listedAt === undefined ||
        (cursor &&
          (cursor.through > input.through ||
            (cursor.through === input.through && cursor.requestId !== requestId))))
    ) {
      return published;
    }
    if (!published && !cursor?.forward && cursor?.through === input.through) {
      throw new Error("No published receipt is available for this covered window.");
    }
    if (cursor && !cursor.forward && cursor.through > input.through) {
      throw new Error("The checkpoint already covers a newer source window.");
    }
    if (
      segment?.retire &&
      (!cursor?.forward || cursor.through !== input.through || segment.next || input.lessons.length)
    ) {
      throw new Error("Empty replacement does not match the unfinished segment. Replan.");
    }
    const row = next
      ? [
          segmentKey(input.sessionKey),
          `segment:${input.through.toString(36)}`,
          "",
          requestId,
          next,
        ].join("\t")
      : [input.sessionKey, when, listedAt ?? "", requestId].join("\t");
    if (cursor) {
      for (const index of cursor.rows.slice(1).toReversed()) {
        lines.splice(index, 1);
      }
      if (segment?.retire && !filtered) {
        lines.splice(cursor.rows[0]!, 1);
      } else {
        lines[cursor.rows[0]!] = row;
      }
    }
    let body = cursor
      ? lines.join("\n")
      : previous + (previous && !previous.endsWith("\n") ? "\n" : "") + row + "\n";
    let title = checkpoint?.title ?? conversationCheckpointTitle;
    const obsolete = match && "obsolete" in match ? match.obsolete : undefined;
    if (!cursor?.forward && !obsolete && body.length > 10_000 && body.length > previous.length) {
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
    if (obsolete) {
      const { page, cursor: stale } = obsolete;
      const note = page.note;
      page.lines.splice(stale.rows[0]!, 1);
      items.push({
        key: "obsolete-segment",
        kind: "page",
        input: {
          title: note.title,
          type: "note",
          body: page.lines.join("\n"),
          id: note.id,
          expectedRevision: note.revision,
          expectedHash: note.hash,
        },
      });
    }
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
      { intent, conversationWindow: { sessionKey: input.sessionKey, through: input.through } },
    );
  }
}
