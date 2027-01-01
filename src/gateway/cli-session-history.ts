import { createHash } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readClaudeReplyContent } from "../agents/cli-output-claude-content.js";
import { isToolCallContentType } from "../chat/tool-content.js";
import type {
  ChatHistoryPage,
  ChatHistoryPageParams,
  ChatHistoryMessageParams,
} from "../config/sessions/session-history-types.js";
import { SessionTranscriptProjectionUnavailableError } from "../config/sessions/session-transcript-projection-error.js";
import { registerNodeSqliteDisposeCallback } from "../infra/kysely-sync-cache-state.js";
import { sqlPublicationAnchor, type EngineConnection } from "../infra/sql-connection.js";
import { isSqliteFullError } from "../infra/sqlite-error-diagnostics.js";
import {
  resolveHistoryAnchorPageRange,
  resolveTranscriptPageEnd,
} from "../sessions/transcript-anchor-page.js";
import { createTranscriptDisplaySource } from "../sessions/transcript-display-position.js";
import type { TranscriptReadWindow } from "../sessions/transcript-read-window.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  dropPreSessionStartAnnouncePairs,
  isPreSessionStartAssistantMessage,
} from "./chat-display-projection.history.js";
import { MemoryCliSessionHistoryIndex } from "./cli-session-history-index-memory.js";
import {
  resolveImportedExternalIdentityKey,
  type CliHistoryIndex,
} from "./cli-session-history-index-policy.js";
import { CliSessionHistoryIndex } from "./cli-session-history-index.worker.js";
import {
  resolveClaudeCliHistorySource,
  visitClaudeCliSessionMessages,
} from "./cli-session-history.claude-snapshot.js";
import { resolveClaudeCliHistoryBinding } from "./cli-session-history.claude.js";
import {
  readChatHistoryMessageId,
  readChatHistoryMessageSeq,
  readChatHistoryPaginationKey,
  readIncrementalChatHistoryTail,
} from "./session-history-tail.js";
import { sessionLog } from "./session-log.js";
import {
  filterSessionMessageHistoryVisibility,
  projectReplyPreview,
} from "./session-transcript-read-kernel.js";
import type {
  ReadSessionMessageByIdResult,
  SessionTranscriptPageOptions,
  SessionTranscriptPageReader,
} from "./session-transcript-read.types.js";

export type CliHistoryRevision = {
  database: EngineConnection;
  generation?: string;
  updatedAt: number | null;
  indexedSeq: number;
  leafEventId: string | null;
};
export type CliHistoryReaders = SessionTranscriptPageReader & {
  readHistoryRevision?: () => CliHistoryRevision | Promise<CliHistoryRevision>;
};
type Readers = CliHistoryReaders;
type BlockActivity = { before: unknown[]; after: unknown[] };

function withBlockActivity(message: unknown, activity: BlockActivity | undefined) {
  const row = activity && asOptionalRecord(message);
  return row && Array.isArray(row.content)
    ? { ...row, content: [...activity.before, ...row.content, ...activity.after] }
    : message;
}

type ReadIndex = Pick<
  CliHistoryIndex,
  | "fileBytes"
  | "count"
  | "importedCount"
  | "rows"
  | "message"
  | "ordinal"
  | "localOrdinal"
  | "close"
>;

type CachedIndex = {
  sources: Map<string, string | undefined>;
  activity: Map<number, BlockActivity>;
  database?: EngineConnection;
  key: string;
  index: ReadIndex;
  release: () => void;
  readWindow?: TranscriptReadWindow;
  displaySource?: string;
  leafEventId: string | null;
};
const indexes = new Map<string, CachedIndex>();
const pendingBuilds = new Map<string, Promise<void>>();
const MIN_INDEXES = 8;
const MAX_INDEXES = 32;
const MAX_INDEX_FILE_BYTES = 1024 * 1024 * 1024;

function retire(identity: string): void {
  const cached = indexes.get(identity);
  if (!cached) {
    return;
  }
  indexes.delete(identity);
  cached.release();
  cached.index.close();
}

function nativeAnswerCoverage() {
  const positions = new Map<string, Map<string, number | string>>();
  const restartRuns = new Set<string>();
  const nativeTools = new Map<string, Map<string, { index: number; block: unknown }>>();
  const activity = new Map<number, BlockActivity>();
  const groups = new Map<string, { indices: number[]; whole: string; tail?: string }>();
  const covered = new Map<number, number>();
  const hash = (text: string) => createHash("sha256").update(text, "utf16le");
  let current:
    | {
        responseId: string;
        key: string;
        indices: number[];
        text: string;
        thinking: boolean;
        prefix?: ReturnType<typeof hash>;
      }
    | undefined;
  const flush = (end: number) => {
    if (current && current.indices.length && current.indices[0]! < end) {
      const { indices, text, prefix } = current;
      const tail = hash(text.trimEnd()).digest("hex");
      groups.set(current.key, {
        indices,
        whole: prefix ? prefix.update(text.trimEnd(), "utf16le").digest("hex") : tail,
        tail: current.thinking ? undefined : tail,
      });
    }
    current = undefined;
  };
  return {
    positions,
    restartRuns,
    covered,
    activity,
    flush,
    observe(message: Record<string, unknown>, responseId: string | undefined, index: number) {
      const key = resolveImportedExternalIdentityKey(asOptionalRecord(message["__openclaw"]));
      if (key && message.role === "assistant" && Array.isArray(message.content)) {
        for (const [position, block] of message.content.entries()) {
          const item = asOptionalRecord(block);
          if (typeof item?.id === "string" && isToolCallContentType(item.type)) {
            const tools =
              nativeTools.get(key) ?? new Map<string, { index: number; block: unknown }>();
            tools.set(item.id, { index: position, block });
            nativeTools.set(key, tools);
          }
        }
      }
      if (!responseId || !key || message.role !== "assistant") {
        flush(index - 1);
        return;
      }
      const { text, thinking, supported } = readClaudeReplyContent(message.content);
      if (current?.responseId !== responseId) {
        flush(index - 1);
      }
      if (!supported || !text) {
        if (current && supported && thinking) {
          current.key = key;
        } else {
          flush(index - 1);
        }
        return;
      }
      if (current) {
        current.prefix = current.prefix?.update(current.text, "utf16le") ?? hash(current.text);
        current.key = key;
        current.text = text;
        current.thinking = thinking;
      } else {
        current = { responseId, key, indices: [], text, thinking };
      }
      if (!thinking) {
        current.indices.push(index);
      }
    },
    match(message: unknown, localId: number) {
      const row = asOptionalRecord(message);
      if (row?.role !== "assistant") {
        return;
      }
      const meta = asOptionalRecord(row["__openclaw"]);
      const key = resolveImportedExternalIdentityKey(meta);
      if (meta?.importedFrom === "claude-cli" && typeof meta.cliStreamPosition === "number") {
        if (
          (meta.cliRestart === true || row.stopReason === "aborted") &&
          typeof meta.runId === "string"
        ) {
          restartRuns.add(meta.runId);
        }
        const chain =
          typeof meta.cliSessionId === "string" ? positions.get(meta.cliSessionId) : undefined;
        const uuid = meta.externalId;
        const parent = meta.cliPreviousId ?? meta.cliAssistantId;
        if (chain && typeof uuid === "string" && typeof parent === "string" && !chain.has(uuid)) {
          chain.set(uuid, parent);
        }
        if (key && typeof meta.cliBlockIndex === "number" && Array.isArray(meta.cliToolUseIds)) {
          const before: unknown[] = [];
          const after: unknown[] = [];
          for (const id of meta.cliToolUseIds) {
            const item = typeof id === "string" ? nativeTools.get(key)?.get(id) : undefined;
            if (item) {
              (item.index < meta.cliBlockIndex ? before : after).push(item.block);
            }
          }
          if (before.length || after.length) {
            activity.set(localId + 1, { before, after });
          }
        }
        return;
      }
      const group = key ? groups.get(key) : undefined;
      const source = group && readClaudeReplyContent(row.content);
      if (!group || !source?.text || !source.supported || source.thinking) {
        return;
      }
      const digest = hash(source.text.trimEnd()).digest("hex");
      if (digest === group.whole) {
        for (const index of group.indices) {
          covered.set(index, localId);
        }
      } else if (digest === group.tail) {
        covered.set(group.indices.at(-1)!, localId);
      }
    },
  };
}

function orderRestartHistory(
  index: CliHistoryIndex,
  coverage: ReturnType<typeof nativeAnswerCoverage>,
  currentSession: string,
): ReadIndex {
  if (!coverage.restartRuns.size) {
    return index;
  }
  const rows = index.rows(0, index.count);
  const sessions = new Map<string, number>([[currentSession, Number.POSITIVE_INFINITY]]);
  let unresolvedParents = 0;
  const slots = rows.flatMap((row, slot) => {
    const meta = row.metadata ? asOptionalRecord(JSON.parse(row.metadata)) : undefined;
    const session = meta?.cliSessionId;
    if (typeof session !== "string") {
      return [];
    }
    const chain = coverage.positions.get(session);
    const positionOf = (id: unknown) => {
      let node = typeof id === "string" ? chain?.get(id) : undefined;
      for (let left = chain?.size ?? 0; typeof node === "string" && left > 0; left--) {
        node = chain?.get(node);
      }
      return typeof node === "number" ? node : undefined;
    };
    const position = positionOf(meta?.externalId);
    if (row.local_seq === null) {
      return position === undefined
        ? []
        : [{ slot, session, stream: -1, run: "", anchor: position }];
    }
    const run = meta?.runId;
    const stream = meta?.cliStreamPosition;
    if (typeof run !== "string" || !coverage.restartRuns.has(run) || typeof stream !== "number") {
      return [];
    }
    if (session !== currentSession) {
      sessions.set(session, Math.min(sessions.get(session) ?? row.local_seq, row.local_seq));
    }
    const anchor = positionOf(meta?.cliPreviousId) ?? position ?? positionOf(meta?.cliAssistantId);
    if (anchor === undefined && typeof meta?.cliPreviousId === "string") {
      unresolvedParents++;
      if (chain) {
        return [];
      }
    }
    return [{ slot, session, stream, run, anchor: anchor ?? -1 }];
  });
  if (unresolvedParents) {
    sessionLog.debug("CLI restart history: unresolved parents", { unresolvedParents });
  }
  const sorted = slots.toSorted((a, b) => {
    if (a.run && a.run === b.run) {
      return a.stream - b.stream;
    }
    return (
      (a.session === b.session
        ? 0
        : (sessions.get(a.session) ?? 0) - (sessions.get(b.session) ?? 0)) ||
      a.anchor - b.anchor ||
      Number(Boolean(a.run)) - Number(Boolean(b.run)) ||
      a.slot - b.slot
    );
  });
  const ordered = rows.slice();
  slots.forEach(({ slot }, i) => {
    ordered[slot] = rows[sorted[i]!.slot]!;
  });
  const ordinals = new Map(ordered.map((row, ordinal) => [row.ordinal, ordinal]));
  const translate = (ordinal: number | undefined) =>
    ordinal === undefined ? undefined : ordinals.get(ordinal);
  return {
    fileBytes: index.fileBytes,
    count: index.count,
    importedCount: index.importedCount,
    close: () => index.close(),
    rows: (start, end) =>
      ordered
        .slice(start, end)
        .map((row, offset) => Object.assign({}, row, { ordinal: start + offset })),
    message: (id) => index.message(id),
    ordinal: (id) => translate(index.ordinal(id)),
    localOrdinal: (seq) => translate(index.localOrdinal(seq)),
  };
}

export async function prepareCliSessionHistoryReader(
  params: ChatHistoryPageParams,
  readers: Readers,
  interruptedSessionId?: string,
) {
  try {
    return await prepareReader(params, readers, interruptedSessionId);
  } catch (error) {
    if (params.entry?.incognito || indexes.size <= MIN_INDEXES || !isSqliteFullError(error)) {
      throw error;
    }
    while (indexes.size > MIN_INDEXES) {
      retire(indexes.keys().next().value!);
    }
    return prepareReader(params, readers, interruptedSessionId);
  }
}

async function prepareReader(
  params: ChatHistoryPageParams,
  readers: Readers,
  interruptedSessionId?: string,
) {
  if (params.ignoreCliSessionImports) {
    return undefined;
  }
  const binding =
    resolveClaudeCliHistoryBinding(params.entry) ??
    (interruptedSessionId ? { cliSessionId: interruptedSessionId } : undefined);
  if (!binding || !params.sessionId || !params.storePath) {
    return undefined;
  }
  const readRevision = readers.readHistoryRevision;
  const revision = await readRevision?.();
  const scope = {
    agentId: params.sessionAgentId,
    sessionId: params.sessionId,
    sessionKey: params.canonicalKey,
    storePath: params.storePath,
    sessionEntry: params.entry,
  };
  const provider = normalizeProviderId(params.provider ?? "");
  if (provider && provider !== "claude-cli" && provider !== "anthropic") {
    const tail = await readIncrementalChatHistoryTail({
      entry: params.entry,
      readScope: scope,
      readers,
      effectiveMaxChars: params.effectiveMaxChars,
      max: params.max,
      maxBytes: params.maxHistoryBytes,
      offset: params.offset,
      readOnly: true,
      deferProfileDisplay: true,
      resolveCronJobName: () => undefined,
    });
    if (tail.rawMessages.length) {
      return undefined;
    }
  }
  const native = {
    ...binding,
    projectsDir: params.cliHistoryProjectsDir,
    localSessionId: params.sessionId,
  };
  const identity = JSON.stringify([params.storePath, params.sessionAgentId, params.sessionId]);
  const source = await resolveClaudeCliHistorySource(native);
  const revisionKey = (value: CliHistoryRevision) =>
    JSON.stringify([value.generation, value.updatedAt, value.indexedSeq, value.leafEventId]);
  const localRevision = revision ? revisionKey(revision) : undefined;
  const key = JSON.stringify([localRevision, source?.[1], params.entry?.sessionStartedAt]);
  const nativeFor = (cliSessionId: string) =>
    cliSessionId === native.cliSessionId
      ? native
      : {
          cliSessionId,
          projectsDir: native.projectsDir,
          localSessionId: native.localSessionId,
        };
  let cached = revision?.database ? indexes.get(identity) : undefined;
  if (cached) {
    for (const [session, fingerprint] of cached.sources) {
      if (
        session !== native.cliSessionId &&
        (await resolveClaudeCliHistorySource(nativeFor(session)))?.[1] !== fingerprint
      ) {
        retire(identity);
        cached = undefined;
        break;
      }
    }
  }
  if (cached && (cached.database !== revision?.database || cached.key !== key)) {
    retire(identity);
    cached = undefined;
  }
  const buildKey = revision?.database ? JSON.stringify([identity, key]) : undefined;
  const findPending = () => (buildKey ? pendingBuilds.get(buildKey) : undefined);
  for (let pending = findPending(); !cached && pending; pending = findPending()) {
    await pending;
    const built = indexes.get(identity);
    cached = built?.database === revision?.database && built?.key === key ? built : undefined;
  }
  const assertCurrent = async () => {
    if (!revision || !readRevision) {
      return;
    }
    const current = await readRevision();
    if (current.database !== revision?.database || current.generation !== revision.generation) {
      if (revision?.database) {
        retire(identity);
      }
      throw new SessionTranscriptProjectionUnavailableError(params.sessionId!, "window-changed");
    }
  };
  if (!cached) {
    const index =
      params.entry?.incognito === true
        ? new MemoryCliSessionHistoryIndex()
        : new CliSessionHistoryIndex();
    const build = createDeferredCore();
    if (buildKey) {
      pendingBuilds.set(buildKey, build.promise);
    }
    try {
      const coverage = nativeAnswerCoverage();
      const sources = new Map<string, string | undefined>();
      const importSession = async (session: string) => {
        if (sources.has(session)) {
          return;
        }
        const options = nativeFor(session);
        const input =
          session === native.cliSessionId ? source : await resolveClaudeCliHistorySource(options);
        sources.set(session, input?.[1]);
        if (!input) {
          return;
        }
        const chain = new Map<string, string | number>();
        coverage.positions.set(session, chain);
        const onParent = (id: string, parent: string) => chain.set(id, parent);
        const complete = await visitClaudeCliSessionMessages(
          input[0],
          { ...options, onParent },
          (message, responseId) => {
            const id = asOptionalRecord(message["__openclaw"])?.externalId;
            if (typeof id === "string") {
              chain.set(id, index.importedCount);
            }
            coverage.observe(message, responseId, index.importedCount);
            index.appendImported(message);
          },
          input[2],
        );
        if (!complete) {
          throw new SessionTranscriptProjectionUnavailableError(
            params.sessionId!,
            "window-changed",
          );
        }
        coverage.flush(index.importedCount - 1);
      };
      await importSession(native.cliSessionId);
      let beforeSeq: number | undefined;
      let readWindow: TranscriptReadWindow | undefined;
      let displaySource: string | undefined;
      let activeSource = false;
      let leafEventId = revision?.leafEventId ?? null;
      let boundaryMessage: unknown;
      const localRow = (message: unknown) => {
        const seq = readChatHistoryMessageSeq(message);
        if (seq === undefined) {
          throw new Error("Indexed CLI history requires a canonical source sequence");
        }
        coverage.match(message, seq - 1);
        return { message: withBlockActivity(message, coverage.activity.get(seq)), seq };
      };
      for (;;) {
        const page = await readers.readSessionMessagesPageWithStatsAsync(scope, {
          offset: 0,
          beforeSeq,
          maxMessages: 65,
          maxBytes: 1024 * 1024,
          allowOversizedFirst: true,
          allowResetArchiveFallback: true,
          readOnly: true,
          captureReadWindow: beforeSeq === undefined,
          expectedReadWindow: readWindow,
        });
        await assertCurrent();
        if (page.windowReset) {
          throw new SessionTranscriptProjectionUnavailableError(params.sessionId, "window-changed");
        }
        if (beforeSeq === undefined) {
          readWindow = page.readWindow;
          displaySource = page.displaySource;
          activeSource = page.transcriptSource === "active";
          leafEventId = page.activeLeafEntryId ?? null;
        } else if (page.displaySource !== displaySource) {
          throw new SessionTranscriptProjectionUnavailableError(params.sessionId, "window-changed");
        }
        if (!page.messages.length) {
          break;
        }
        for (const message of page.messages) {
          const meta = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]);
          if (
            meta?.importedFrom === "claude-cli" &&
            typeof meta.cliSessionId === "string" &&
            typeof meta.cliStreamPosition === "number" &&
            (meta.cliRestart === true || asOptionalRecord(message)?.stopReason === "aborted")
          ) {
            await importSession(meta.cliSessionId);
          }
        }
        const oldestMessage = page.messages[0];
        const filtered = dropPreSessionStartAnnouncePairs(
          boundaryMessage === undefined ? page.messages : [...page.messages, boundaryMessage],
          params.entry?.sessionStartedAt,
        );
        index.appendLocal(filtered.filter((message) => message !== oldestMessage).map(localRow));
        boundaryMessage = filtered.includes(oldestMessage) ? oldestMessage : undefined;
        const oldest = readChatHistoryMessageSeq(page.messages[0]);
        if (oldest === undefined || oldest <= 1) {
          break;
        }
        if (beforeSeq !== undefined && oldest >= beforeSeq) {
          throw new Error("CLI history index did not advance");
        }
        beforeSeq = oldest;
        await yieldToEventLoop();
      }
      if (boundaryMessage !== undefined) {
        index.appendLocal([localRow(boundaryMessage)]);
      }
      let sourcesCurrent = true;
      for (const [session, fingerprint] of sources) {
        sourcesCurrent &&=
          (await resolveClaudeCliHistorySource(nativeFor(session)))?.[1] === fingerprint;
      }
      await assertCurrent();
      if (index.importedCount || coverage.restartRuns.size) {
        index.finish(coverage.covered);
      }
      const orderedIndex = orderRestartHistory(index, coverage, native.cliSessionId);
      if (activeSource && revision?.database && sourcesCurrent) {
        cached = {
          database: revision?.database,
          key,
          index: orderedIndex,
          sources,
          activity: coverage.activity,
          readWindow,
          displaySource,
          leafEventId,
          release: registerNodeSqliteDisposeCallback(sqlPublicationAnchor(revision.database), () =>
            retire(identity),
          ),
        };
        indexes.set(identity, cached);
        let fileBytes = 0;
        for (const { index: held } of indexes.values()) {
          fileBytes += held.fileBytes;
        }
        while (
          indexes.size > MIN_INDEXES &&
          (indexes.size > MAX_INDEXES || fileBytes > MAX_INDEX_FILE_BYTES)
        ) {
          const [oldest, { index: held }] = indexes.entries().next().value!;
          fileBytes -= held.fileBytes;
          retire(oldest);
        }
      } else {
        cached = {
          key,
          index: orderedIndex,
          sources,
          activity: coverage.activity,
          readWindow,
          displaySource,
          leafEventId,
          release: () => {},
        };
      }
    } catch (error) {
      index.close();
      throw error;
    } finally {
      if (buildKey) {
        pendingBuilds.delete(buildKey);
      }
      build.resolve();
    }
  }
  if (cached.database) {
    indexes.delete(identity);
    indexes.set(identity, cached);
  }
  const index = cached.index;
  if (!index.importedCount && !index.count) {
    if (!cached.database) {
      index.close();
    }
    return undefined;
  }
  const indexCursorSource = createTranscriptDisplaySource([
    key,
    JSON.stringify([...cached.sources]),
  ]);
  let canonicalAnchorPage = false;
  const sequence = (message: unknown) => {
    const id = readChatHistoryMessageId(message);
    const seq = readChatHistoryMessageSeq(message);
    if (canonicalAnchorPage) {
      return seq;
    }
    const ordinal = id
      ? index.ordinal(id)
      : seq === undefined
        ? undefined
        : index.localOrdinal(seq);
    return ordinal === undefined ? undefined : ordinal + 1;
  };
  const readRange = async (start: number, end: number, maxBytes = Number.POSITIVE_INFINITY) => {
    const selected = index.rows(start, end);
    let bytes = 0;
    let first = selected.length;
    while (
      first > 0 &&
      (first === selected.length || bytes + selected[first - 1]!.bytes <= maxBytes)
    ) {
      bytes += selected[--first]!.bytes;
    }
    const window = selected.slice(first);
    const ranges: Array<{ start: number; end: number; bytes: number }> = [];
    for (const row of window
      .filter((candidate) => candidate.local_seq !== null)
      .toSorted((a, b) => a.local_seq! - b.local_seq!)) {
      const seq = row.local_seq!;
      const prior = ranges.at(-1);
      if (prior && prior.end + 1 === seq && prior.end - prior.start < 64) {
        prior.end = seq;
        prior.bytes += row.bytes;
      } else {
        ranges.push({ start: seq, end: seq, bytes: row.bytes });
      }
    }
    const localMessages = new Map<number, unknown>();
    for (const range of ranges) {
      const localPage = await readers.readSessionMessagesPageWithStatsAsync(scope, {
        offset: 0,
        beforeSeq: range.end + 1,
        maxMessages: range.end - range.start + 1,
        maxBytes: range.bytes + 1024 * 1024,
        allowOversizedFirst: true,
        allowResetArchiveFallback: true,
        readOnly: true,
        expectedReadWindow: cached.readWindow,
      });
      await assertCurrent();
      if (localPage.windowReset || localPage.displaySource !== cached.displaySource) {
        throw new SessionTranscriptProjectionUnavailableError(params.sessionId!, "window-changed");
      }
      for (const message of localPage.messages) {
        const seq = readChatHistoryMessageSeq(message);
        if (seq !== undefined) {
          localMessages.set(seq, withBlockActivity(message, cached.activity.get(seq)));
        }
      }
    }
    const messages: unknown[] = [];
    for (const row of window) {
      const message =
        row.local_seq === null ? index.message(row.id) : localMessages.get(row.local_seq);
      const record = asOptionalRecord(message);
      if (!record) {
        throw new SessionTranscriptProjectionUnavailableError(params.sessionId!, "window-changed");
      }
      messages.push({
        ...record,
        ...(row.metadata ? { __openclaw: JSON.parse(row.metadata) } : {}),
      });
    }
    await assertCurrent();
    return messages;
  };
  const page = async (options: SessionTranscriptPageOptions) => {
    const end = resolveTranscriptPageEnd(index.count, options);
    const start = Math.max(0, end - Math.max(1, options.maxMessages));
    return {
      messages: await readRange(start, end, options.maxBytes),
      totalMessages: index.count,
      activeLeafEntryId: cached.leafEventId,
      transcriptSource: "active" as const,
      displaySource: key,
      readWindow: { source: key, latestResetRawSeq: null },
    };
  };
  const readIndexedMessage: Readers["readSessionMessageByIdAsync"] = async (
    readScope,
    messageId,
    options,
  ) => {
    const ordinal = index.ordinal(messageId);
    if (ordinal === undefined) {
      return { found: false, oversized: false };
    }
    const [message] = await readRange(ordinal, ordinal + 1, options?.maxBytes);
    const precedingMessage =
      options?.historyVisibility &&
      ordinal > 0 &&
      isPreSessionStartAssistantMessage(message, options.historyVisibility.sessionStartedAt)
        ? (await readRange(ordinal - 1, ordinal))[0]
        : undefined;
    return filterSessionMessageHistoryVisibility(
      {
        found: message !== undefined,
        oversized: false,
        message,
        seq: ordinal + 1,
        historyContext: { displaySource: key, precedingMessage },
      },
      readScope,
      messageId,
      options?.historyVisibility,
      prepared.readers,
    );
  };
  const prepared = {
    readIndexedMessage,
    dispose: () => {
      if (!cached.database) {
        index.close();
      }
    },
    sequence,
    applyPagination(historyPage: ChatHistoryPage) {
      const pagination = historyPage.pagination ?? historyPage.anchor;
      if (pagination) {
        pagination.messageSequences = Object.fromEntries(
          historyPage.messages.flatMap((message) => {
            const id = readChatHistoryPaginationKey(message);
            const seq = sequence(message);
            return id && seq !== undefined ? [[id, seq]] : [];
          }),
        );
      }
    },
    readers: {
      ...readers,
      readRecentSessionMessagesWithStatsAsync: async (
        _scope: Parameters<Readers["readSessionMessagesPageWithStatsAsync"]>[0],
        options: Parameters<Readers["readRecentSessionMessagesWithStatsAsync"]>[1],
      ) => page({ ...options, offset: 0 }),
      readSessionMessagesPageWithStatsAsync: async (
        _scope: Parameters<Readers["readSessionMessagesPageWithStatsAsync"]>[0],
        options: SessionTranscriptPageOptions,
      ) => page(options),
      readSessionMessagesAroundIdWithStatsAsync: async (
        anchorScope: Parameters<Readers["readSessionMessagesAroundIdWithStatsAsync"]>[0],
        options: Parameters<Readers["readSessionMessagesAroundIdWithStatsAsync"]>[1],
      ) => {
        const ordinal = index.ordinal(options.messageId);
        if (
          ordinal === undefined ||
          canonicalAnchorPage ||
          (params.pageCursor !== undefined && params.pageCursor.source !== indexCursorSource)
        ) {
          canonicalAnchorPage = true;
          return await readers.readSessionMessagesAroundIdWithStatsAsync(anchorScope, options);
        }
        const range = resolveHistoryAnchorPageRange(index.count, ordinal, options);
        return {
          messages: await readRange(range.readStart, range.endExclusive, options.maxBytes),
          totalMessages: index.count,
          found: true,
          offset: range.offset,
          hasOverreadContext: range.hasOverreadContext,
          displaySource: key,
        };
      },
    },
  };
  prepared.readers.readSessionMessageByIdAsync = async (...args) => {
    const local = await readers.readSessionMessageByIdAsync(...args);
    return needsImportedMessage(local) ? readIndexedMessage(...args) : local;
  };
  prepared.readers.readSessionMessagesByIdsAsync = async (readScope, batch, signal) => {
    const results = await readers.readSessionMessagesByIdsAsync(readScope, batch, signal);
    for (const [offset, local] of results.entries()) {
      if (needsImportedMessage(local)) {
        results[offset] = projectReplyPreview(
          await readIndexedMessage(readScope, batch.messageIds[offset]!, batch.options),
          batch,
          prepared.readers,
        );
      }
    }
    return results;
  };
  return prepared;
}

function needsImportedMessage(local: ReadSessionMessageByIdResult) {
  return !local.found && !local.historyHidden;
}

export async function readChatHistoryMessageFromReaders(
  params: ChatHistoryMessageParams,
  readers: CliHistoryReaders,
): Promise<ReadSessionMessageByIdResult> {
  const scope = {
    agentId: params.sessionAgentId,
    sessionId: params.sessionId,
    sessionKey: params.canonicalKey,
    storePath: params.storePath,
    sessionEntry: params.entry,
  };
  const options = {
    allowResetArchiveFallback: true,
    historyVisibility: { sessionStartedAt: params.entry?.sessionStartedAt },
  };
  const local = await readers.readSessionMessageByIdAsync(scope, params.messageId, options);
  if (!needsImportedMessage(local)) {
    return local;
  }
  const cli = await prepareCliSessionHistoryReader(params, readers);
  try {
    return cli ? await cli.readIndexedMessage(scope, params.messageId, options) : local;
  } finally {
    cli?.dispose();
  }
}
