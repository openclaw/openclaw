import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { Check } from "typebox/value";
import type { VaultAccess } from "./access.js";
import { resolveExcerptUpload } from "./attachments.js";
import type { BatchInput } from "./ingestion-contract.js";
import type { LoadedRecord } from "./model.js";
import { requestId as requestIdSchema, type Receipt } from "./mutation-contract.js";
import { PublicationFiles } from "./publication-files.js";
import { publicationRequestId } from "./publication-request-id.js";
import {
  type ConversationPlan,
  ConversationInventory,
  ConversationPlanInput,
  FinishConversationInput,
  REMEMBER_EXCERPT_MAX_BYTES,
  REMEMBER_ATTRIBUTION_MAX_CHARS,
} from "./remember-contract.js";
import { planRemember, claimPayload } from "./remember.js";
import { exactLookup, withdrawnIds, eligible } from "./retrieval.js";
import { StorageIngestion } from "./storage-ingestion.js";
import type { StorageTables } from "./storage-tables.js";
import {
  blocked,
  canonical,
  scopeKey,
  type JournalPlan,
  type Plan,
  type Row,
} from "./storage-types.js";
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

function checkpointInput(
  checkpoint?: LoadedRecord,
  body = checkpoint?.body ?? "",
  title = checkpoint?.title ?? conversationCheckpointTitle,
) {
  return {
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
  };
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
    root,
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
        if (cursor && (!match || cursor.through > match.cursor.through)) {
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
  rows: number[];
};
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

function historySourceOwned(sourcePath: string, agentId: string) {
  const parts = /^sessions\/(?:([^/]+)\/)?([^/]+)$/u.exec(sourcePath);
  return Boolean(
    parts &&
    parts[2] !== "." &&
    parts[2] !== ".." &&
    !/[\\\t\r\n\0]/u.test(sourcePath) &&
    (!parts[1] || parts[1] === agentId),
  );
}

export type ConversationSourceWindow = {
  revision: string;
  start: number;
  end: number;
  prefixHash: string;
  complete: boolean;
};

export type HistoryPublicationSource = { requestId: string; agentId: string; sourcePath: string };

type PublishedHistoryWindow = {
  through: number;
  sourceWindow: NonNullable<NonNullable<Plan["conversationWindow"]>["sourceWindow"]>;
};
type HistoryProgress = {
  published?: PublishedHistoryWindow;
  sources?: Record<string, PublishedHistoryWindow>;
  pendingRequestId?: string;
};

function historyProgress(
  db: DatabaseSync,
  access: VaultAccess,
  sourcePath?: string,
): HistoryProgress {
  const sql = getNodeSqliteKysely<StorageTables>(db);
  let latest = sql
    .selectFrom("mutations")
    .select((eb) => eb.fn.max<number>("rowid").as("rowid"))
    .where("scope", "=", scopeKey(access.scope))
    .where("state", "=", "published")
    .where((eb) => eb.fn<string>("json_extract", [eb.ref("plan"), eb.val("$.actor")]), "=", "agent")
    .where(
      (eb) => eb.fn<string>("json_extract", [eb.ref("plan"), eb.val("$.agentId")]),
      "=",
      access.agentId,
    )
    .where(
      (eb) =>
        eb.fn<string | null>("json_extract", [
          eb.ref("plan"),
          eb.val("$.conversationWindow.sourceWindow"),
        ]),
      "is not",
      null,
    )
    .groupBy((eb) =>
      eb.fn<string>("json_extract", [eb.ref("plan"), eb.val("$.conversationWindow.sessionKey")]),
    );
  if (sourcePath !== undefined) {
    latest = latest.where(
      (eb) =>
        eb.fn<string>("json_extract", [eb.ref("plan"), eb.val("$.conversationWindow.sessionKey")]),
      "=",
      sourcePath,
    );
  }
  const rows = executeSqliteQuerySync(
    db,
    sql
      .selectFrom("mutations")
      .select(["request", "scope", "state"])
      .select((eb) => [
        eb.fn<string | null>("json_extract", [eb.ref("plan"), eb.val("$.actor")]).as("actor"),
        eb.fn<string | null>("json_extract", [eb.ref("plan"), eb.val("$.agentId")]).as("agentId"),
        eb
          .fn<string | null>("json_extract", [eb.ref("plan"), eb.val("$.conversationWindow")])
          .as("conversation"),
      ])
      .where((eb) => eb.or([eb("state", "!=", "published"), eb("rowid", "in", latest)])),
  ).rows;
  const progress: HistoryProgress = {};
  for (const row of rows) {
    const window: Plan["conversationWindow"] = row.conversation
      ? JSON.parse(row.conversation)
      : undefined;
    if (
      row.scope !== scopeKey(access.scope) ||
      row.agentId !== access.agentId ||
      row.actor !== "agent" ||
      !window?.sourceWindow ||
      !historySourceOwned(window.sessionKey, access.agentId) ||
      (sourcePath !== undefined && window.sessionKey !== sourcePath)
    ) {
      throw blocked();
    }
    if (row.state === "published") {
      const published = {
        through: window.through,
        sourceWindow: window.sourceWindow,
      };
      if (sourcePath === undefined) {
        (progress.sources ??= {})[window.sessionKey] = published;
      } else {
        progress.published = published;
      }
    } else if (row.state === "accepted" && !progress.pendingRequestId) {
      progress.pendingRequestId = row.request;
    } else {
      throw blocked();
    }
  }
  return progress;
}

export class StorageConversations extends StorageIngestion {
  historyPublicationSource(
    access: VaultAccess,
    requestId: string,
  ): HistoryPublicationSource | undefined {
    access.assertCurrent();
    return this.store.withDatabase((db) => {
      const row = this.row(db, scopeKey(access.scope), requestId);
      if (!row || row.state !== "accepted") {
        return undefined;
      }
      const plan: JournalPlan = JSON.parse(row.plan);
      if ("bulk" in plan || "duplicateOnly" in plan || !plan.conversationWindow?.sourceWindow) {
        return undefined;
      }
      const sourcePath = plan.conversationWindow.sessionKey;
      if (
        access.scope.visibility !== "private" ||
        plan.actor !== "agent" ||
        plan.agentId !== access.agentId ||
        !historySourceOwned(sourcePath, access.agentId)
      ) {
        throw new Error("History recovery requires its original agent's private destination.");
      }
      return { requestId, agentId: access.agentId, sourcePath };
    });
  }

  resumePublication(access: VaultAccess, requestId: string, source?: HistoryPublicationSource) {
    const saved = this.historyPublicationSource(access, requestId);
    if (
      saved &&
      (source?.requestId !== saved.requestId ||
        source.agentId !== saved.agentId ||
        source.sourcePath !== saved.sourcePath)
    ) {
      throw new Error("History recovery requires current permission for its original source.");
    }
    return this.resume(access, requestId);
  }

  async historyImportProgress(access: VaultAccess) {
    access.assertCurrent();
    if (access.scope.visibility !== "private") {
      throw new Error("History progress requires this agent's private source.");
    }
    await this.initialize(access);
    const progress = this.store.withDatabase((db) => {
      const saved = historyProgress(db, access);
      if (!saved.pendingRequestId) {
        this.identity(db, new PublicationFiles(this.config.root));
      }
      return saved;
    });
    if (!progress.pendingRequestId) {
      if (!this.config.writesEnabled) {
        throw new Error("Knowledge writes are disabled.");
      }
      await this.run(access, async (vault) => {
        const data = await vault.scan();
        const withdrawn = this.store.withDatabase((db) =>
          withdrawnIds(db, this.retrievalBinding(access)),
        );
        await this.prepare(
          vault,
          { requestId: randomUUID(), ...checkpointInput(conversationCheckpoint(data, withdrawn)) },
          "page",
          access,
          "agent",
        );
      });
    }
    return progress;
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
    sourceWindow?: ConversationSourceWindow,
    lessonAttributions?: string[],
  ): Promise<Receipt & { alreadyPublished?: true; checkpointReceipt?: Receipt }> {
    if (
      !Check(FinishConversationInput, input) ||
      access.scope.visibility !== "private" ||
      (input.sessionKey.startsWith("agent:") &&
        !input.sessionKey.startsWith(`agent:${access.agentId}:`)) ||
      (sourceWindow &&
        (!historySourceOwned(input.sessionKey, access.agentId) ||
          !/^[a-f0-9]{64}$/u.test(sourceWindow.prefixHash) ||
          !sourceWindow.revision ||
          sourceWindow.revision.length > 512 ||
          !Number.isSafeInteger(sourceWindow.start) ||
          !Number.isSafeInteger(sourceWindow.end) ||
          sourceWindow.start < 0 ||
          sourceWindow.end < sourceWindow.start ||
          typeof sourceWindow.complete !== "boolean" ||
          (sourceWindow.start === sourceWindow.end &&
            (!sourceWindow.complete || input.lessons.length !== 0)))) ||
      (lessonAttributions !== undefined &&
        (!sourceWindow ||
          !Array.isArray(lessonAttributions) ||
          lessonAttributions.length !== input.lessons.length ||
          lessonAttributions.some(
            (attribution) =>
              typeof attribution !== "string" ||
              !attribution.trim() ||
              attribution.length > REMEMBER_ATTRIBUTION_MAX_CHARS,
          ))) ||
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
      ...(sourceWindow
        ? [sourceWindow.start, sourceWindow.end, sourceWindow.prefixHash, sourceWindow.complete]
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
    const intent = digest(
      canonical({
        operation: "finishConversation",
        input,
        ...(sourceWindow ? { sourceWindow } : {}),
        ...(lessonAttributions ? { lessonAttributions } : {}),
      }),
    );
    const when = new Date(input.through).toISOString();
    const attribution =
      input.sessionKey +
      " through " +
      when +
      (sourceWindow
        ? " (revision " +
          sourceWindow.revision +
          ", rendered offsets " +
          sourceWindow.start +
          "–" +
          sourceWindow.end +
          ")"
        : "");
    const attributions = lessonAttributions?.map((lesson) => attribution + "; " + lesson);
    if (attributions?.some((value) => value.length > REMEMBER_ATTRIBUTION_MAX_CHARS)) {
      throw new Error("History lesson attribution exceeds the retained evidence limit.");
    }
    await this.initialize(access);
    const prior = this.store.withDatabase((db) => this.row(db, scope, requestId));
    if (prior && sourceWindow) {
      this.checkReplay(prior, intent);
    }
    let published: (Receipt & { alreadyPublished: true }) | undefined;
    if (publishedWindow(prior, access.agentId, input.sessionKey, input.through)) {
      const original = this.mutation(access, requestId).receipt;
      if (original?.state === "published") {
        published = { ...original, alreadyPublished: true };
      }
    }
    if (published && (sourceWindow || recoverOnly || listedAt === undefined)) {
      return published;
    }
    if (recoverOnly) {
      throw new Error("No published receipt is available for this covered window.");
    }
    if (prior && !published) {
      this.checkReplay(prior, intent);
      return this.resume(access, requestId);
    }
    this.assertReadable();
    const { parts, excerpts, fingerprint } = await this.run(access, async (vault) => {
      const data = await vault.scan();
      return this.store.withDatabase((db) => {
        if (sourceWindow) {
          const progress = historyProgress(db, access, input.sessionKey);
          if (progress.pendingRequestId) {
            throw blocked();
          }
          if ((progress.published?.sourceWindow.end ?? 0) !== sourceWindow.start) {
            throw new Error("History continuation changed; refresh saved progress.");
          }
        }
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
          const initialId = publicationRequestId(
            canonical([
              sourceWindow ? "history-excerpt" : "conversation-excerpt",
              requestId,
              intent,
              n,
            ]),
          );
          const { id, pending } = sourceWindow
            ? { id: initialId, pending: false }
            : resolveExcerptUpload(db, this.config.root, scope, initialId);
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
    const match = sourceWindow ? undefined : parts.locate(input.sessionKey);
    const cursor = match?.cursor;
    let checkpoint = sourceWindow ? parts.root : (match?.page ?? parts.last)?.note;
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
    if (!sourceWindow && !published && cursor?.through === input.through) {
      throw new Error("No published receipt is available for this covered window.");
    }
    if (!sourceWindow && cursor && cursor.through > input.through) {
      throw new Error("The checkpoint already covers a newer source window.");
    }
    const row = [input.sessionKey, when, listedAt ?? "", requestId].join("\t");
    if (cursor) {
      for (const index of cursor.rows.slice(1).toReversed()) {
        lines.splice(index, 1);
      }
      lines[cursor.rows[0]!] = row;
    }
    let body = sourceWindow
      ? previous
      : cursor
        ? lines.join("\n")
        : previous + (previous && !previous.endsWith("\n") ? "\n" : "") + row + "\n";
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
        input: checkpointInput(checkpoint, body, title),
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
    const artifacts: Record<string, string> = {};
    const uploads = sourceWindow
      ? excerpts.map(({ lesson, id, n }) => {
          const bytes = Buffer.from(lesson.excerpt);
          const text = bytes.toString("utf8");
          const path = `artifacts/${id}/excerpt.txt`;
          artifacts[path] = text;
          return {
            evidence: {
              path,
              sha256: digest(text),
              size: bytes.length,
              filename: "excerpt.txt",
              mediaType: "text/plain",
              attribution: attributions?.[n] ?? attribution,
            },
          };
        })
      : await this.attachMany(
          excerpts.map(({ lesson, id, n }) => ({
            requestId: id,
            filename: "excerpt.txt",
            mediaType: "text/plain",
            attribution: attributions?.[n] ?? attribution,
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
          attributions?.[n] ?? attribution,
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
        artifacts,
        conversationWindow: {
          sessionKey: input.sessionKey,
          through: input.through,
          ...(sourceWindow
            ? {
                sourceWindow: {
                  end: sourceWindow.end,
                  prefixHash: sourceWindow.prefixHash,
                  complete: sourceWindow.complete,
                },
              }
            : {}),
        },
      },
    );
  }
}
