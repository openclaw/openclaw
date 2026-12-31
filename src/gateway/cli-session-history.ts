import { createHash } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readClaudeReplyContent } from "../agents/cli-output-claude-content.js";
import { isThinkingLikeBlock } from "../agents/thinking-block.js";
import { isToolCallContentType, resolveToolUseId } from "../chat/tool-content.js";
import type {
  ChatHistoryPage,
  ChatHistoryPageParams,
  ChatHistoryMessageParams,
} from "../config/sessions/session-history-types.js";
import { SessionTranscriptProjectionUnavailableError } from "../config/sessions/session-transcript-projection-error.js";
import { registerNodeSqliteDisposeCallback } from "../infra/kysely-sync-cache-state.js";
import { sqlPublicationAnchor, type EngineConnection } from "../infra/sql-connection.js";
import {
  resolveHistoryAnchorPageRange,
  resolveTranscriptPageEnd,
} from "../sessions/transcript-anchor-page.js";
import { createTranscriptDisplaySource } from "../sessions/transcript-display-position.js";
import type { TranscriptReadWindow } from "../sessions/transcript-read-window.js";
import { createDeferredCore } from "../shared/deferred.js";
import { isOpenClawDeliveryMirrorAssistantMessage } from "../shared/transcript-only-openclaw-assistant.js";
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
import { filterSessionMessageHistoryVisibility } from "./session-transcript-read-kernel.js";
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
  nativeActivity: Map<number, NativeActivity>;
  mirrorBytes: Map<number, number>;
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
const MAX_INDEXES = 8;

function retire(identity: string): void {
  const cached = indexes.get(identity);
  if (!cached) {
    return;
  }
  indexes.delete(identity);
  cached.release();
  cached.index.close();
}

type NativeActivity = { before: unknown[]; after: unknown[] };

function withNativeActivity(message: unknown, activity: NativeActivity | undefined) {
  const row = activity && asOptionalRecord(message);
  return row && Array.isArray(row.content)
    ? { ...row, content: [...activity.before, ...row.content, ...activity.after] }
    : message;
}

function isNativeActivity(block: unknown) {
  return isThinkingLikeBlock(block) || isToolCallContentType(asOptionalRecord(block)?.type);
}

function activityKey(block: unknown) {
  const item = asOptionalRecord(block);
  if (isThinkingLikeBlock(item) && typeof item?.thinking === "string") {
    return "thinking:" + item.thinking;
  }
  const id = item && isToolCallContentType(item.type) && resolveToolUseId(item);
  return id ? "tool:" + id : undefined;
}

function nativeAnswerCoverage() {
  const mixed = new Map<string, NativeActivity>();
  const nativeActivity = new Map<number, NativeActivity>();
  const groups = new Map<string, { indices: number[]; whole: string; tail?: string }>();
  const covered = new Map<number, number>();
  const textRecords = new Map<string, number>();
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
    nativeActivity,
    flush,
    observe(message: Record<string, unknown>, responseId: string | undefined, index: number) {
      const key = resolveImportedExternalIdentityKey(asOptionalRecord(message["__openclaw"]));
      if (!key || message.role !== "assistant") {
        flush(index - 1);
        return;
      }
      const { text, thinking, supported } = readClaudeReplyContent(message.content);
      if (text && supported && !thinking) {
        textRecords.set(key, index);
      } else if (text && Array.isArray(message.content)) {
        const before: unknown[] = [];
        const after: unknown[] = [];
        let seenText = false;
        for (const block of message.content) {
          if (isNativeActivity(block)) {
            (seenText ? after : before).push(block);
          } else if (asOptionalRecord(block)?.type === "text") {
            seenText = true;
          }
        }
        if (before.length || after.length) {
          mixed.set(key, { before, after });
          textRecords.set(key, index);
        }
      }
      if (!responseId) {
        flush(index - 1);
        return;
      }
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
        return undefined;
      }
      const meta = asOptionalRecord(row["__openclaw"]);
      const key = resolveImportedExternalIdentityKey(meta);
      const mirror = isOpenClawDeliveryMirrorAssistantMessage(row);
      const ids = meta?.cliCoveredExternalIds;
      if (
        key &&
        meta?.importedFrom === "claude-cli" &&
        (row.stopReason === "aborted" || (mirror && Array.isArray(ids)))
      ) {
        const keys = new Set<string>(mirror ? [] : [key]);
        if (Array.isArray(ids)) {
          for (const externalId of ids) {
            const identity = resolveImportedExternalIdentityKey({ ...meta, externalId });
            if (identity) {
              keys.add(identity);
              const index = textRecords.get(identity);
              if (index !== undefined) {
                covered.set(index, localId);
              }
            }
          }
        }
        if (row.display !== false && Array.isArray(row.content)) {
          const existing = new Set(row.content.map(activityKey));
          const missing = (block: unknown) => {
            const id = activityKey(block);
            return !id || !existing.has(id);
          };
          for (const identity of keys) {
            const activity = mixed.get(identity);
            if (activity) {
              const target = nativeActivity.get(localId + 1) ?? { before: [], after: [] };
              target.before.push(...activity.before.filter(missing));
              target.after.push(...activity.after.filter(missing));
              nativeActivity.set(localId + 1, target);
            }
          }
        }
        if (Array.isArray(ids)) {
          return mirror ? row : undefined;
        }
      }
      const group = key ? groups.get(key) : undefined;
      const source = group && readClaudeReplyContent(row.content);
      if (!group || !source?.text || !source.supported || source.thinking) {
        return undefined;
      }
      const digest = hash(source.text.trimEnd()).digest("hex");
      if (digest === group.whole) {
        for (const index of group.indices) {
          covered.set(index, localId);
        }
      } else if (digest === group.tail) {
        covered.set(group.indices.at(-1)!, localId);
      }
      return undefined;
    },
  };
}

export async function prepareCliSessionHistoryReader(
  params: ChatHistoryPageParams,
  readers: Readers,
) {
  if (params.ignoreCliSessionImports) {
    return undefined;
  }
  const binding = resolveClaudeCliHistoryBinding(params.entry);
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
      const mirrorBytes = new Map<number, number>();
      const localRow = (message: unknown) => {
        const seq = readChatHistoryMessageSeq(message);
        if (seq === undefined) {
          throw new Error("Indexed CLI history requires a canonical source sequence");
        }
        const mirror = coverage.match(message, seq - 1);
        const projected = withNativeActivity(message, coverage.nativeActivity.get(seq));
        if (mirror) {
          mirrorBytes.set(seq, Buffer.byteLength(JSON.stringify(projected)));
          return { message: { ...mirror, content: undefined, text: undefined }, seq };
        }
        return { message: projected, seq };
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
          nativeActivity: coverage.nativeActivity,
          mirrorBytes,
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
        while (indexes.size > MAX_INDEXES) {
          retire(indexes.keys().next().value!);
        }
      } else {
        cached = {
          key,
          index,
          nativeActivity: coverage.nativeActivity,
          mirrorBytes,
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
    if (cached.mirrorBytes.size) {
      for (const row of selected) {
        if (row.local_seq !== null) {
          row.bytes = cached.mirrorBytes.get(row.local_seq) ?? row.bytes;
        }
      }
    }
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
          localMessages.set(seq, withNativeActivity(message, cached.nativeActivity.get(seq)));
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
  prepared.readers.readSessionMessageByIdAsync = (...args) =>
    readCanonicalOrImportedMessage(readers, args, () => readIndexedMessage(...args));
  return prepared;
}

async function readCanonicalOrImportedMessage(
  readers: Readers,
  args: Parameters<Readers["readSessionMessageByIdAsync"]>,
  readImported: (missing: ReadSessionMessageByIdResult) => Promise<ReadSessionMessageByIdResult>,
): Promise<ReadSessionMessageByIdResult> {
  const local = await readers.readSessionMessageByIdAsync(...args);
  return local.found || local.historyHidden ? local : readImported(local);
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
  return readCanonicalOrImportedMessage(
    readers,
    [scope, params.messageId, options],
    async (missing) => {
      const cli = await prepareCliSessionHistoryReader(params, readers);
      try {
        return cli ? await cli.readIndexedMessage(scope, params.messageId, options) : missing;
      } finally {
        cli?.dispose();
      }
    },
  );
}
