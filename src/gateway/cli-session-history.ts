import { createHash } from "node:crypto";
import { appendFileSync, existsSync, renameSync } from "node:fs";
import path from "node:path";
import { setImmediate as yieldToEventLoop, setTimeout as sleep } from "node:timers/promises";
import { threadId, workerData } from "node:worker_threads";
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
import { currentHostedWorkerEndpoint } from "../infra/shared-worker-host-endpoint.js";
import { sqlPublicationAnchor, type EngineConnection } from "../infra/sql-connection.js";
import {
  resolveHistoryAnchorPageRange,
  resolveTranscriptPageEnd,
} from "../sessions/transcript-anchor-page.js";
import { createTranscriptDisplaySource } from "../sessions/transcript-display-position.js";
import type { TranscriptReadWindow } from "../sessions/transcript-read-window.js";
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
  database?: EngineConnection;
  key: string;
  index: CliHistoryIndex;
  release: () => void;
  readWindow?: TranscriptReadWindow;
  displaySource?: string;
  leafEventId: string | null;
  readers: number;
  retired: boolean;
};
const indexes = new Map<string, CachedIndex>();
const MAX_INDEXES = 8;

function cliHistoryTraceDir(): string | undefined {
  const endpointDir = asOptionalRecord(currentHostedWorkerEndpoint()?.workerData)?.[
    "cliHistoryTraceDir"
  ];
  if (typeof endpointDir === "string" && endpointDir) {
    return endpointDir;
  }
  const workerDir = asOptionalRecord(workerData)?.["cliHistoryTraceDir"];
  if (typeof workerDir === "string" && workerDir) {
    return workerDir;
  }
  return process.env.OPENCLAW_TEST_CLI_HISTORY_TRACE_DIR;
}

const cliHistoryTraceIds = new WeakMap<CachedIndex, number>();
let cliHistoryTraceSeq = 0;
let cliHistoryAcquireSeq = 0;

function traceCliHistory(
  event: string,
  cached?: CachedIndex,
  fields: Record<string, unknown> = {},
): void {
  const traceDir = cliHistoryTraceDir();
  if (!traceDir) {
    return;
  }
  let index: number | undefined;
  if (cached) {
    index = cliHistoryTraceIds.get(cached);
    if (index === undefined) {
      index = ++cliHistoryTraceSeq;
      cliHistoryTraceIds.set(cached, index);
    }
  }
  try {
    appendFileSync(
      path.join(traceDir, "trace.jsonl"),
      `${JSON.stringify({ event, thread: threadId, index, readers: cached?.readers, ...fields })}\n`,
    );
  } catch {}
}

async function gateCliHistoryRead(
  cached: CachedIndex,
  params: ChatHistoryPageParams,
  readers: Readers,
  scope: Parameters<Readers["readRecentSessionMessagesWithStatsAsync"]>[0],
): Promise<void> {
  const traceDir = cliHistoryTraceDir();
  if (!traceDir) {
    return;
  }
  try {
    renameSync(path.join(traceDir, "arm"), path.join(traceDir, "arm.consumed"));
  } catch {
    return;
  }
  traceCliHistory("gated", cached, { max: params.max });
  const deadline = Date.now() + 30_000;
  while (!existsSync(path.join(traceDir, "retire")) && Date.now() < deadline) {
    await sleep(5);
  }
  try {
    const fresh = await prepareCliSessionHistoryReader(params, readers);
    if (fresh) {
      try {
        const page = await fresh.readers.readRecentSessionMessagesWithStatsAsync(scope, {
          maxMessages: 10,
        });
        traceCliHistory("fresh-page", undefined, { totalMessages: page.totalMessages });
      } finally {
        fresh.dispose();
      }
    }
  } catch (error) {
    traceCliHistory("fresh-error", cached, { error: String(error) });
  }
  traceCliHistory("gate-released", cached);
}

function closeRetiredIndex(cached: CachedIndex): void {
  if (cached.retired && cached.readers === 0) {
    traceCliHistory("close", cached);
    cached.index.close();
  }
}

function retireIndex(identity: string, cached: CachedIndex): void {
  if (cached.retired) {
    return;
  }
  cached.retired = true;
  traceCliHistory("retire", cached);
  if (indexes.get(identity) === cached) {
    indexes.delete(identity);
  }
  cached.release();
  closeRetiredIndex(cached);
}

function retire(identity: string): void {
  const cached = indexes.get(identity);
  if (cached) {
    retireIndex(identity, cached);
  }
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
  let heldIndex = cached;
  const assertCurrent = async () => {
    if (!revision || !readRevision) {
      return;
    }
    const current = await readRevision();
    if (current.database !== revision?.database || current.generation !== revision.generation) {
      if (heldIndex) {
        retireIndex(identity, heldIndex);
      }
      throw new SessionTranscriptProjectionUnavailableError(params.sessionId!, "window-changed");
    }
  };
  if (!cached) {
    const index =
      params.entry?.incognito === true
        ? new MemoryCliSessionHistoryIndex()
        : new CliSessionHistoryIndex();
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
        const entry: CachedIndex = {
          database: revision?.database,
          key,
          index,
          readWindow,
          displaySource,
          leafEventId,
          readers: 0,
          retired: false,
          release: () => {},
        };
        entry.release = registerNodeSqliteDisposeCallback(
          sqlPublicationAnchor(revision.database),
          () => retireIndex(identity, entry),
        );
        cached = entry;
        const prior = indexes.get(identity);
        if (prior && prior !== entry) {
          retireIndex(identity, prior);
        }
        indexes.set(identity, entry);
        while (indexes.size > MAX_INDEXES) {
          retire(indexes.keys().next().value!);
        }
      } else {
        cached = {
          key,
          index,
          readWindow,
          displaySource,
          leafEventId,
          readers: 0,
          retired: true,
          release: () => {},
        };
      }
    } catch (error) {
      index.close();
      throw error;
    }
  }
  if (cached.database && indexes.get(identity) === cached) {
    indexes.delete(identity);
    indexes.set(identity, cached);
  }
  cached.readers += 1;
  traceCliHistory("acquire", cached, {
    acquireSeq: ++cliHistoryAcquireSeq,
    max: params.max,
    offset: params.offset,
  });
  heldIndex = cached;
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
    await gateCliHistoryRead(cached, params, readers, scope);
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
  let disposed = false;
  const prepared = {
    readIndexedMessage,
    dispose: () => {
      if (disposed) {
        return;
      }
      disposed = true;
      cached.readers -= 1;
      traceCliHistory("dispose", cached);
      closeRetiredIndex(cached);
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
