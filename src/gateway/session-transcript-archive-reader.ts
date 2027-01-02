import fs from "node:fs";
import {
  resolveIntegerOption,
  resolveNonNegativeIntegerOption,
} from "@openclaw/normalization-core/number-coercion";
import {
  isSessionArchiveDecodeError,
  openSessionArchiveReader,
} from "../config/sessions/archive-compression.js";
import type { TranscriptEvent } from "../config/sessions/session-accessor.sqlite-contract.js";
import { isSessionTranscriptProjectionUnavailableError } from "../config/sessions/session-transcript-projection-error.js";
import { hasErrnoCode } from "../infra/errno.js";
import { jsonUtf8Bytes } from "../infra/json-utf8-bytes.js";
import {
  resolveHistoryAnchorPageRange,
  resolveTranscriptPageEnd,
  type TranscriptAnchorPageOptions,
  type TranscriptRecentReadLimits,
} from "../sessions/transcript-anchor-page.js";
import type { TranscriptReadWindow } from "../sessions/transcript-read-window.js";
import { isVisibleTranscriptRecord } from "../sessions/transcript-record-visibility.js";
import { isPreSessionStartAssistantMessage } from "./chat-display-projection.history.js";
import { projectTranscriptEntryMessage } from "./session-transcript-entry-message.js";
import { resolveSessionTranscriptResetArchiveCandidatesAsync } from "./session-transcript-files.fs.js";
import {
  assertArchiveTranscriptSource,
  prepareSessionTranscriptIndex,
  readIndexedTranscriptEntries,
  readSessionTranscriptIndex,
  selectArchiveTranscriptEntries,
  type IndexedTranscriptEntry,
  type MaterializedTranscriptEntry,
  type SessionTranscriptIndex,
} from "./session-transcript-index.fs.js";
import type {
  ReadRecentSessionMessagesOptions,
  ReadSessionMessageByIdResult,
  ReadSessionMessagesResult,
  SessionTranscriptSourcePageOptions,
  SessionTranscriptSourceSnapshot,
} from "./session-transcript-read.types.js";
import {
  MAX_TRANSCRIPT_PARSE_LINE_BYTES,
  parseTranscriptRecord,
} from "./session-transcript-record-parser.js";
import {
  EXACT_READ_GROUP_SIZE,
  SOURCE_PAGE_MAX_BYTES,
  SOURCE_PAGE_MAX_MESSAGES,
} from "./session-transcript-source-pages.js";

export type { ReadRecentSessionMessagesOptions } from "./session-transcript-read.types.js";

type ReadSessionMessagesPageOptions = {
  offset: number;
  maxMessages: number;
  beforeSeq?: number;
  recentAtHead?: TranscriptRecentReadLimits;
};

type ReadRecentSessionMessagesResult = {
  displaySource?: string;
  messages: unknown[];
  totalMessages: number;
  transcriptEvents?: TranscriptEvent[];
  transcriptPath?: string;
  transcriptSource?: "reset-archive";
};

const RECENT_SESSION_MESSAGES_DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

type ArchivedTranscriptReadScope = {
  agentId?: string | undefined;
  exactArchivePath?: string | undefined;
  sessionFile?: string | undefined;
  sessionId: string;
  storePath?: string | undefined;
};

function normalizeRecentSessionReadOptions(opts?: Partial<ReadRecentSessionMessagesOptions>) {
  const maxMessages = resolveNonNegativeIntegerOption(opts?.maxMessages, 0);
  const maxBytes = resolveIntegerOption(opts?.maxBytes, RECENT_SESSION_MESSAGES_DEFAULT_MAX_BYTES, {
    min: 1024,
  });
  const maxLines = resolveIntegerOption(opts?.maxLines, maxMessages * 20 + 20, {
    min: maxMessages,
  });
  return { maxMessages, maxBytes, maxLines };
}

async function readRecentSessionSnapshotFromPathAsync(
  filePath: string,
  opts: ReturnType<typeof normalizeRecentSessionReadOptions>,
  index: SessionTranscriptIndex,
  sessionId: string,
): Promise<{ messages: unknown[]; transcriptEvents: TranscriptEvent[] }> {
  if (opts.maxMessages === 0) {
    return { messages: [], transcriptEvents: [] };
  }
  const { maxBytes, maxLines } = opts;
  const handle = await openSessionArchiveReader(filePath);
  let lines: string[];
  try {
    const stat = await handle.stat();
    assertArchiveTranscriptSource(filePath, stat, index.displaySource, sessionId);
    const readLen = Math.min(index.byteSize, maxBytes);
    const readStart = Math.max(0, index.byteSize - readLen);
    const buffer = Buffer.alloc(readLen);
    const bytesRead = await handle.read(buffer, readStart);
    const finalStat = await handle.stat();
    assertArchiveTranscriptSource(filePath, finalStat, index.displaySource, sessionId);
    if (bytesRead <= 0) {
      return { messages: [], transcriptEvents: [] };
    }
    lines = buffer
      .toString("utf-8", 0, bytesRead)
      .split(/\r?\n/)
      .slice(readStart > 0 ? 1 : 0)
      .filter((line) => line.trim().length > 0)
      .slice(-maxLines);
  } finally {
    await handle.close();
  }
  return parseRecentTranscriptTailSnapshot(lines, opts.maxMessages, index);
}

function parseRecentTranscriptTailSnapshot(
  lines: string[],
  maxMessages: number,
  index: SessionTranscriptIndex,
): { messages: unknown[]; transcriptEvents: TranscriptEvent[] } {
  const entries = lines.flatMap((line) => {
    const entry = parseTranscriptRecord(line);
    return entry ? [entry] : [];
  });
  const selected = selectArchiveTranscriptEntries(entries, true);
  const recent = selected
    .filter((entry) => isVisibleTranscriptRecord(entry.record))
    .slice(-maxMessages);
  const firstSeq = Math.max(1, index.entries.length - recent.length + 1);
  return {
    messages: recent.flatMap((entry, offset) => {
      const indexed = entry.id ? index.byId.get(entry.id) : undefined;
      const message = projectTranscriptEntryMessage(
        entry.record,
        indexed?.seq ?? firstSeq + offset,
        indexed?.transcriptPosition,
      );
      return message ? [message] : [];
    }),
    transcriptEvents: selected.map((entry) => entry.record),
  };
}

export class ArchivedTranscriptReader {
  constructor(private readonly scope: ArchivedTranscriptReadScope) {}

  private async resolvePaths(): Promise<string[]> {
    return this.scope.exactArchivePath
      ? [this.scope.exactArchivePath]
      : resolveSessionTranscriptResetArchiveCandidatesAsync(
          this.scope.sessionId,
          this.scope.storePath,
          this.scope.sessionFile,
          this.scope.agentId,
        );
  }

  private async resolvePath(afterPath?: string): Promise<string | null> {
    const archives = await this.resolvePaths();
    for (const filePath of archives.slice(afterPath ? archives.indexOf(afterPath) + 1 : 0)) {
      if ((await fs.promises.stat(filePath).catch(() => null))?.isFile()) {
        return filePath;
      }
    }
    return null;
  }

  private canTryOlderArchive(error: unknown): boolean {
    return (
      !this.scope.exactArchivePath &&
      isSessionArchiveDecodeError(error) &&
      !hasErrnoCode(error, "ERR_BUFFER_TOO_LARGE")
    );
  }

  private async *readableIndexes() {
    for (const filePath of await this.resolvePaths()) {
      try {
        const index = await readSessionTranscriptIndex(filePath, this.scope.sessionId);
        if (index) {
          yield { filePath, index };
        }
      } catch (error) {
        if (!this.canTryOlderArchive(error)) {
          throw error;
        }
      }
    }
  }

  private async resolveIndexedPath(expected?: TranscriptReadWindow) {
    if (expected) {
      if (!expected.source || expected.anchor || expected.latestResetRawSeq !== null) {
        return null;
      }
      for (const filePath of await this.resolvePaths()) {
        const prepared = await prepareSessionTranscriptIndex(filePath, this.scope.sessionId, true);
        if (prepared?.displaySource !== expected.source) {
          continue;
        }
        const index = await readSessionTranscriptIndex(filePath, this.scope.sessionId);
        return index?.displaySource === expected.source ? { filePath, index } : null;
      }
      return null;
    }
    const first = await this.readableIndexes().next();
    return first.done ? null : first.value;
  }

  async readSourcePage(
    opts: SessionTranscriptSourcePageOptions,
    snapshot: SessionTranscriptSourceSnapshot,
  ): Promise<ReadSessionMessagesResult> {
    const cursor = opts.cursor?.kind === "archive" ? opts.cursor : undefined;
    let filePath = cursor?.path ?? (await this.resolvePath());
    const nextBranch =
      opts.includeOffPathMessages && snapshot.indexedSeq >= 0
        ? { kind: "off-path" as const, snapshot, position: -1, messageSeq: snapshot.totalMessages }
        : undefined;
    if (!filePath) {
      return { messages: [], nextCursor: nextBranch };
    }
    let start = cursor?.position ?? 0;
    let prepared;
    try {
      prepared = await prepareSessionTranscriptIndex(filePath, this.scope.sessionId);
    } catch (error) {
      if (!this.canTryOlderArchive(error)) {
        throw error;
      }
      filePath = await this.resolvePath(filePath);
      if (!filePath) {
        return { messages: [], nextCursor: nextBranch };
      }
      prepared = await prepareSessionTranscriptIndex(filePath, this.scope.sessionId, true);
      start = 0;
    }
    if (cursor && filePath === cursor.path && prepared?.displaySource !== cursor.source) {
      throw new Error("Chat history archive changed during source pagination; retry the read");
    }
    if (prepared && !prepared.index) {
      return {
        messages: [],
        transcriptPath: filePath,
        nextCursor: {
          kind: "archive",
          snapshot,
          position: start,
          messageSeq: 0,
          path: filePath,
          source: prepared.displaySource,
        },
      };
    }
    const index = prepared?.index;
    const messageIds = opts.messageIds && new Set(opts.messageIds);
    const selected: IndexedTranscriptEntry[] = [];
    let end = start;
    let bytes = 0;
    if (index) {
      while (end < index.entries.length && selected.length < SOURCE_PAGE_MAX_MESSAGES) {
        const entry = index.entries[end]!;
        if (
          messageIds &&
          (messageIds.size === 0 || (entry.rawId !== undefined && !messageIds.has(entry.rawId)))
        ) {
          end++;
          continue;
        }
        const size = entry.length;
        if (bytes + size > SOURCE_PAGE_MAX_BYTES) {
          break;
        }
        bytes += size;
        selected.push(entry);
        end++;
      }
    }
    return {
      messages: index
        ? (
            await readIndexedTranscriptEntries(filePath, index, selected, this.scope.sessionId)
          ).flatMap(indexedTranscriptEntryToMessages)
        : [],
      transcriptPath: filePath,
      nextCursor:
        index && end < index.entries.length
          ? {
              kind: "archive",
              snapshot,
              position: end,
              messageSeq: 0,
              path: filePath,
              source: index.displaySource,
            }
          : nextBranch,
    };
  }

  async readById(
    messageId: string,
    historyVisibility?: { sessionStartedAt?: number },
  ): Promise<ReadSessionMessageByIdResult> {
    return (
      (await this.readByIds([messageId], historyVisibility)).get(messageId) ?? {
        oversized: false,
        found: false,
      }
    );
  }

  async readByIds(
    messageIds: readonly string[],
    historyVisibility?: { sessionStartedAt?: number },
    project?: (
      result: ReadSessionMessageByIdResult,
      id: string,
    ) => Promise<ReadSessionMessageByIdResult>,
    expectedReadWindow?: TranscriptReadWindow,
  ) {
    const matches = new Map<string, ReadSessionMessageByIdResult>();
    const reset = () =>
      new Map(messageIds.map((id) => [id, { found: false, oversized: false, windowReset: true }]));
    try {
      const resolved = await this.resolveIndexedPath(expectedReadWindow);
      if (!resolved) {
        return expectedReadWindow ? reset() : matches;
      }
      const { filePath, index } = resolved;
      const selected: IndexedTranscriptEntry[] = [];
      for (const id of messageIds) {
        if (expectedReadWindow) {
          matches.set(id, { found: false, oversized: false, readWindow: expectedReadWindow });
        }
        const entry = index.byId.get(id);
        if (entry) {
          selected.push(entry);
        }
      }
      for (let start = 0; start < selected.length; start += EXACT_READ_GROUP_SIZE) {
        const group = await this.readExactGroup(
          filePath,
          index,
          selected.slice(start, start + EXACT_READ_GROUP_SIZE),
          historyVisibility,
        );
        for (const [id, result] of group) {
          if (expectedReadWindow) {
            result.readWindow = expectedReadWindow;
          }
          matches.set(id, project ? await project(result, id) : result);
        }
      }
      return matches;
    } catch (error) {
      if (expectedReadWindow && isSessionTranscriptProjectionUnavailableError(error)) {
        return reset();
      }
      throw error;
    }
  }

  private async readExactGroup(
    filePath: string,
    index: SessionTranscriptIndex,
    selected: IndexedTranscriptEntry[],
    historyVisibility?: { sessionStartedAt?: number },
  ) {
    const matches = new Map<string, ReadSessionMessageByIdResult>();
    const entries = await readIndexedTranscriptEntries(
      filePath,
      index,
      selected,
      this.scope.sessionId,
    );
    const preceding: IndexedTranscriptEntry[] = [];
    const contexts: NonNullable<ReadSessionMessageByIdResult["historyContext"]>[] = [];
    for (const [offset, entry] of entries.entries()) {
      const id = selected[offset]!.id!;
      const oversized =
        entry.byteLength > MAX_TRANSCRIPT_PARSE_LINE_BYTES &&
        (entry.recoveredImageData !== true ||
          jsonUtf8Bytes(entry.record) > MAX_TRANSCRIPT_PARSE_LINE_BYTES);
      const result: ReadSessionMessageByIdResult = { found: true, oversized, seq: entry.seq };
      matches.set(id, result);
      if (oversized && !historyVisibility) {
        continue;
      }
      result.message = indexedTranscriptEntryToMessage(entry);
      if (historyVisibility) {
        result.historyContext = { transcriptPath: filePath, displaySource: index.displaySource };
        const previous = index.entries[entry.seq - 2];
        if (
          previous &&
          isPreSessionStartAssistantMessage(result.message, historyVisibility.sessionStartedAt)
        ) {
          preceding.push(previous);
          contexts.push(result.historyContext);
        }
      }
    }
    if (preceding.length) {
      const previous = await readIndexedTranscriptEntries(
        filePath,
        index,
        preceding,
        this.scope.sessionId,
      );
      for (const [offset, entry] of previous.entries()) {
        contexts[offset]!.precedingMessage = indexedTranscriptEntryToMessage(entry);
      }
    }
    return matches;
  }

  async readMessageCandidatesById(messageId: string): Promise<unknown[]> {
    const resolved = await this.resolveIndexedPath();
    if (!resolved) {
      return [];
    }
    const { filePath, index } = resolved;
    const entries = await readIndexedTranscriptEntries(
      filePath,
      index,
      index.entries.filter((entry) => entry.rawId === undefined || entry.rawId === messageId),
      this.scope.sessionId,
    );
    return entries.flatMap(indexedTranscriptEntryToMessages);
  }

  async readRecentWithStats(
    opts: ReadRecentSessionMessagesOptions,
  ): Promise<ReadRecentSessionMessagesResult> {
    const resolved = await this.resolveIndexedPath();
    if (!resolved) {
      return { messages: [], totalMessages: 0 };
    }
    const { filePath, index: transcriptIndex } = resolved;
    const totalMessages = transcriptIndex.entries.length;
    const normalized = normalizeRecentSessionReadOptions(opts);
    const snapshot = await readRecentSessionSnapshotFromPathAsync(
      filePath,
      normalized,
      transcriptIndex,
      this.scope.sessionId,
    );
    return {
      displaySource: transcriptIndex.displaySource,
      messages: snapshot.messages,
      transcriptEvents: snapshot.transcriptEvents,
      totalMessages,
      transcriptPath: filePath,
      transcriptSource: "reset-archive",
    };
  }

  async readPage(opts: ReadSessionMessagesPageOptions): Promise<ReadRecentSessionMessagesResult> {
    const resolved = await this.resolveIndexedPath();
    if (!resolved) {
      return { messages: [], totalMessages: 0 };
    }
    const { filePath, index } = resolved;
    const totalMessages = index.entries.length;
    const endExclusive = resolveTranscriptPageEnd(totalMessages, opts);
    let snapshot: { messages: unknown[]; transcriptEvents: TranscriptEvent[] };
    if (opts.recentAtHead && endExclusive === totalMessages) {
      snapshot = await readRecentSessionSnapshotFromPathAsync(
        filePath,
        normalizeRecentSessionReadOptions(opts.recentAtHead),
        index,
        this.scope.sessionId,
      );
    } else {
      const start = Math.max(
        0,
        endExclusive - resolveNonNegativeIntegerOption(opts.maxMessages, 0),
      );
      const entries = await readIndexedTranscriptEntries(
        filePath,
        index,
        index.entries.slice(start, endExclusive),
        this.scope.sessionId,
      );
      snapshot = {
        messages: entries.flatMap(indexedTranscriptEntryToMessages),
        transcriptEvents: entries.map((entry) => entry.record),
      };
    }
    return {
      displaySource: index.displaySource,
      messages: snapshot.messages,
      transcriptEvents: snapshot.transcriptEvents,
      totalMessages,
      transcriptPath: filePath,
      transcriptSource: "reset-archive",
    };
  }

  async readAroundId(opts: TranscriptAnchorPageOptions): Promise<
    ReadRecentSessionMessagesResult & {
      found: boolean;
      hasOverreadContext: boolean;
      offset: number;
    }
  > {
    let displaySource: string | undefined;
    for await (const { filePath, index } of this.readableIndexes()) {
      displaySource ??= index.displaySource;
      const anchorIndex = index.entries.findIndex((entry) => entry.id === opts.messageId);
      if (anchorIndex < 0) {
        continue;
      }
      const range = resolveHistoryAnchorPageRange(index.entries.length, anchorIndex, opts);
      const entries = await readIndexedTranscriptEntries(
        filePath,
        index,
        index.entries.slice(range.readStart, range.endExclusive),
        this.scope.sessionId,
      );
      return {
        displaySource: index.displaySource,
        found: true,
        hasOverreadContext: range.hasOverreadContext,
        messages: entries.flatMap(indexedTranscriptEntryToMessages),
        offset: range.offset,
        totalMessages: index.entries.length,
        transcriptPath: filePath,
        transcriptSource: "reset-archive",
      };
    }
    return {
      displaySource,
      found: false,
      hasOverreadContext: false,
      messages: [],
      offset: 0,
      totalMessages: 0,
    };
  }
}

function indexedTranscriptEntryToMessage(entry: MaterializedTranscriptEntry): unknown {
  return projectTranscriptEntryMessage(entry.record, entry.seq, entry.transcriptPosition);
}

function indexedTranscriptEntryToMessages(entry: MaterializedTranscriptEntry): unknown[] {
  const message = indexedTranscriptEntryToMessage(entry);
  return message ? [message] : [];
}
