import { createHash } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readClaudeReplyContent } from "../agents/cli-output-claude-content.js";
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
import { ASSISTANT_DISPLAY_CONTENT_FIELD } from "../shared/assistant-display-content.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveAnsweringRunId } from "../shared/session-send-input.js";
import {
  dropPreSessionStartAnnouncePairs,
  isPreSessionStartAssistantMessage,
} from "./chat-display-projection.history.js";
import { MemoryCliSessionHistoryIndex } from "./cli-session-history-index-memory.js";
import {
  createCliHistoryRow,
  DEDUPE_TIMESTAMP_WINDOW_MS,
  resolveImportedExternalIdentityKey,
  type CliHistoryIndex,
  type HistoryRow,
} from "./cli-session-history-index-policy.js";
import { CliSessionHistoryIndex } from "./cli-session-history-index.worker.js";
import {
  resolveClaudeCliHistorySource,
  visitClaudeCliSessionMessages,
} from "./cli-session-history.claude-snapshot.js";
import { resolveClaudeCliHistoryBinding } from "./cli-session-history.claude.js";
import {
  readStoppedPartialText,
  readStoppedRunId,
} from "./cli-session-history.merge-aggregates.js";
import {
  readChatHistoryMessageId,
  readChatHistoryMessageSeq,
  readChatHistoryPaginationKey,
  readIncrementalChatHistoryTail,
} from "./session-history-tail.js";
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
type CachedIndex = {
  database?: EngineConnection;
  key: string;
  index: CliHistoryIndex;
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
    covered,
    flush,
    observe(message: Record<string, unknown>, responseId: string | undefined, index: number) {
      const key = resolveImportedExternalIdentityKey(asOptionalRecord(message["__openclaw"]));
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
      if (!groups.size) {
        return;
      }
      const row = asOptionalRecord(message);
      if (row?.role !== "assistant") {
        return;
      }
      const key = resolveImportedExternalIdentityKey(asOptionalRecord(row["__openclaw"]));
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

export async function prepareCliSessionHistoryReader(
  params: ChatHistoryPageParams,
  readers: Readers,
) {
  try {
    return await prepareReader(params, readers);
  } catch (error) {
    if (params.entry?.incognito || indexes.size <= MIN_INDEXES || !isSqliteFullError(error)) {
      throw error;
    }
    while (indexes.size > MIN_INDEXES) {
      retire(indexes.keys().next().value!);
    }
    return prepareReader(params, readers);
  }
}

async function resolveHistoryImport(params: ChatHistoryPageParams, readers: Readers) {
  if (params.ignoreCliSessionImports) {
    return undefined;
  }
  const binding = resolveClaudeCliHistoryBinding(params.entry);
  if (!binding || !params.sessionId || !params.storePath) {
    return undefined;
  }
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
  return { native, scope };
}

async function prepareReader(params: ChatHistoryPageParams, readers: Readers) {
  const readRevision = readers.readHistoryRevision;
  const revision = await readRevision?.();
  const resolved = await resolveHistoryImport(params, readers);
  if (!resolved) {
    return undefined;
  }
  const { native, scope } = resolved;
  const identity = JSON.stringify([params.storePath, params.sessionAgentId, params.sessionId]);
  const source = await resolveClaudeCliHistorySource(native);
  if (!source) {
    retire(identity);
    return undefined;
  }
  const revisionKey = (value: CliHistoryRevision) =>
    JSON.stringify([value.generation, value.updatedAt, value.indexedSeq, value.leafEventId]);
  const localRevision = revision ? revisionKey(revision) : undefined;
  const key = JSON.stringify([localRevision, source[1], params.entry?.sessionStartedAt]);
  let cached = revision?.database ? indexes.get(identity) : undefined;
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
      const complete = await visitClaudeCliSessionMessages(
        source[0],
        native,
        (message, responseId) => {
          coverage.observe(message, responseId, index.importedCount);
          index.appendImported(message);
        },
        source[2],
      );
      if (!complete || !index.importedCount) {
        index.close();
        return undefined;
      }
      coverage.flush(index.importedCount - 1);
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
        return { message, seq };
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
          throw new SessionTranscriptProjectionUnavailableError(scope.sessionId, "window-changed");
        }
        if (beforeSeq === undefined) {
          readWindow = page.readWindow;
          displaySource = page.displaySource;
          activeSource = page.transcriptSource === "active";
          leafEventId = page.activeLeafEntryId ?? null;
        } else if (page.displaySource !== displaySource) {
          throw new SessionTranscriptProjectionUnavailableError(scope.sessionId, "window-changed");
        }
        if (!page.messages.length) {
          break;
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
      const currentSource = await resolveClaudeCliHistorySource(native);
      await assertCurrent();
      index.finish(coverage.covered);
      if (activeSource && revision?.database && currentSource?.[1] === source[1]) {
        cached = {
          database: revision?.database,
          key,
          index,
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
        cached = { key, index, readWindow, displaySource, leafEventId, release: () => {} };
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
  const indexCursorSource = createTranscriptDisplaySource([key]);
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
          localMessages.set(seq, message);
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
      const uncovered = index.uncoveredText(row.id);
      messages.push({
        ...record,
        ...(uncovered === undefined
          ? {}
          : {
              [ASSISTANT_DISPLAY_CONTENT_FIELD]: uncovered
                ? [{ type: "text", text: uncovered }]
                : [],
            }),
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
  const readImportedMessage: (
    local: ReadSessionMessageByIdResult,
    ...args: Parameters<typeof readIndexedMessage>
  ) => ReadSessionMessageByIdResult | Promise<ReadSessionMessageByIdResult> = (local, ...args) =>
    local.found ? withUncoveredText(local, index, args[1]) : readIndexedMessage(...args);
  const prepared = {
    readImportedMessage,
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
    return needsImportedMessage(local) ? readImportedMessage(local, ...args) : local;
  };
  prepared.readers.readSessionMessagesByIdsAsync = async (readScope, batch, signal) => {
    const results = await readers.readSessionMessagesByIdsAsync(readScope, batch, signal);
    for (const [offset, local] of results.entries()) {
      const messageId = batch.messageIds[offset]!;
      if (needsImportedMessage(local) && readUncoveredText(index, messageId) !== "") {
        results[offset] = projectReplyPreview(
          await readImportedMessage(local, readScope, messageId, batch.options),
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
  return (
    !local.historyHidden &&
    (!local.found || (!local.oversized && readStoppedPartialText(local.message) !== undefined))
  );
}

function readUncoveredText(index: CliHistoryIndex, messageId: string): string | undefined {
  const ordinal = index.ordinal(messageId);
  const row = ordinal === undefined ? undefined : index.rows(ordinal, ordinal + 1)[0];
  return row && index.uncoveredText(row.id);
}

function withUncoveredText(
  local: ReadSessionMessageByIdResult,
  index: CliHistoryIndex,
  messageId: string,
): ReadSessionMessageByIdResult {
  const uncovered = readUncoveredText(index, messageId);
  if (uncovered === undefined) {
    return local;
  }
  const record = asOptionalRecord(local.message)!;
  const metadata = { ...asOptionalRecord(record["__openclaw"]) };
  if (metadata.reason === "display-cap") {
    delete metadata.truncated;
    delete metadata.reason;
    delete metadata.truncatedField;
  }
  return {
    ...local,
    message: {
      ...record,
      __openclaw: metadata,
      [ASSISTANT_DISPLAY_CONTENT_FIELD]: uncovered ? [{ type: "text", text: uncovered }] : [],
    },
  };
}

const BOUNDED_STOPPED_LOCAL_ROWS = 200;
const BOUNDED_STOPPED_NATIVE_TAIL_BYTES = 8 * 1024 * 1024;

async function readBoundedIncognitoStoppedMessage(
  params: ChatHistoryMessageParams,
  readers: CliHistoryReaders,
  missing: ReadSessionMessageByIdResult,
): Promise<ReadSessionMessageByIdResult | undefined> {
  const runId = readStoppedRunId(missing.message);
  const resolved = await resolveHistoryImport(params, readers);
  if (!runId || missing.seq === undefined || !resolved) {
    return undefined;
  }
  const { native, scope } = resolved;
  const source = await resolveClaudeCliHistorySource(native);
  if (!source) {
    return undefined;
  }
  const { messages, totalMessages } = await readers.readSessionMessagesPageWithStatsAsync(scope, {
    offset: 0,
    beforeSeq: missing.seq + 1 + BOUNDED_STOPPED_LOCAL_ROWS / 2,
    maxMessages: BOUNDED_STOPPED_LOCAL_ROWS,
    maxBytes: 1024 * 1024,
    allowOversizedFirst: true,
    allowResetArchiveFallback: true,
    readOnly: true,
  });
  const locals = messages.map((message) => ({
    message,
    seq: readChatHistoryMessageSeq(message) ?? 0,
  }));
  const rows = locals.map(({ message, seq }) => createCliHistoryRow(message, seq, seq));
  const prompts = rows.filter((row) => row.role === "user" && row.id <= missing.seq!);
  const promptByStartedRun = new Map(
    prompts.map((row) => [
      resolveAnsweringRunId(undefined, JSON.parse(row.metadata ?? "{}").idempotencyKey),
      row,
    ]),
  );
  const prompt = promptByStartedRun.get(runId);
  const isPast = (row: HistoryRow, direction: 1 | -1) =>
    typeof prompt?.timestamp === "number" &&
    row.timestamp !== null &&
    (row.timestamp - prompt.timestamp) * direction > 2 * DEDUPE_TIMESTAMP_WINDOW_MS;
  const [oldest, newest] = [rows[0], rows.at(-1)];
  if (
    !prompt?.text ||
    !oldest ||
    !newest ||
    (oldest.id > 1 && !isPast(oldest, -1)) ||
    (newest.id < totalMessages && !isPast(newest, 1))
  ) {
    return undefined;
  }
  const turnPrompts = prompts.filter(({ id }) => id >= prompt.id);
  const turnTexts = new Set(turnPrompts.map(({ text }) => text));
  const nativePrompts: Array<{ text: string; timestamp: number | null }> = [];
  const nativeStartOffset = Math.max(0, source[2] - BOUNDED_STOPPED_NATIVE_TAIL_BYTES);
  let readWholeWindow = nativeStartOffset === 0;
  const coverage = nativeAnswerCoverage();
  const index = new MemoryCliSessionHistoryIndex();
  try {
    const complete = await visitClaudeCliSessionMessages(
      source[0],
      native,
      (message, responseId) => {
        const row = createCliHistoryRow(message, index.importedCount);
        const text = [row.text, row.drift_text].find((value) => turnTexts.has(value));
        if (row.role === "user" && text) {
          nativePrompts.push({ text, timestamp: row.timestamp });
        }
        readWholeWindow ||= isPast(row, -1);
        coverage.observe(message, responseId, index.importedCount);
        index.appendImported(message);
      },
      source[2],
      nativeStartOffset,
    );
    const couldMatchTurn = (nativePrompt: { text: string; timestamp: number | null }) =>
      nativePrompt.timestamp !== null &&
      turnPrompts.some(
        (turnPrompt) =>
          turnPrompt.text === nativePrompt.text &&
          [turnPrompt.timestamp, turnPrompt.record_timestamp].some(
            (at) =>
              at !== null && Math.abs(nativePrompt.timestamp! - at) <= DEDUPE_TIMESTAMP_WINDOW_MS,
          ),
      );
    const competingByText = new Map<string, number>();
    for (const nativePrompt of nativePrompts) {
      if (couldMatchTurn(nativePrompt)) {
        competingByText.set(nativePrompt.text, (competingByText.get(nativePrompt.text) ?? 0) + 1);
      }
    }
    const localByText = new Map<string, number>();
    for (const turnPrompt of turnPrompts) {
      if (turnPrompt.text) {
        localByText.set(turnPrompt.text, (localByText.get(turnPrompt.text) ?? 0) + 1);
      }
    }
    const ambiguous =
      nativePrompts.some((nativePrompt) => nativePrompt.timestamp === null) ||
      [...competingByText].some(([text, count]) => count > (localByText.get(text) ?? 0)) ||
      (competingByText.get(prompt.text) ?? 0) === 0;
    if (!complete || !readWholeWindow || ambiguous) {
      return undefined;
    }
    coverage.flush(index.importedCount - 1);
    locals.forEach(({ message, seq }) => coverage.match(message, seq - 1));
    index.appendLocal(locals);
    index.finish(coverage.covered);
    return withUncoveredText(missing, index, params.messageId);
  } finally {
    index.close();
  }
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
  if (local.found && params.entry?.incognito === true) {
    const bounded = await readBoundedIncognitoStoppedMessage(params, readers, local);
    if (bounded) {
      return bounded;
    }
  }
  const cli = await prepareCliSessionHistoryReader(params, readers);
  try {
    return cli ? await cli.readImportedMessage(local, scope, params.messageId, options) : local;
  } finally {
    cli?.dispose();
  }
}
