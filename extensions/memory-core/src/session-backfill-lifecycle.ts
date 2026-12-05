/// <reference lib="es2024.collection" />
import { createHash } from "node:crypto";
import path from "node:path";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { hashMemoryContent } from "./memory-content-write.js";
import {
  deleteMemoryCoreWorkspaceEntry,
  readMemoryCoreWorkspaceEntries,
  SESSION_BACKFILL_REWIND_NAMESPACE,
  writeMemoryCoreWorkspaceEntry,
} from "./memory-core-state.js";
import { referencesSession } from "./memory-forget-content.js";
import { commitMemoryRewrite } from "./memory-rewrite.js";
import { listWorkspaceDirectory, readWorkspaceText } from "./memory-workspace-files.js";
import {
  readSessionIngestionState,
  writeSessionIngestionState,
} from "./session-ingestion-state.js";
import {
  renderSessionCorpusLine,
  releasedSessionMessageHash,
  LEGACY_SESSION_CORPUS_RELATIVE_DIR,
  SESSION_CORPUS_RELATIVE_DIR,
  type SessionIngestionCandidate,
} from "./session-ingestion.js";

type SessionBackfillRewindCandidate = {
  contentIndex: number;
  /** Identifies the occurrence of the rendered line actually appended for this message. */
  output?: string;
  hash: string;
  scope: string;
  stateKey: string;
};

type SessionBackfillRewindBatch = {
  version: 1;
  candidates: SessionBackfillRewindCandidate[];
  applied?: true;
  corpus?: "session-backfill";
};

type SessionBackfillBaseline = {
  version: 1;
  complete: true;
  agentId: string;
};

function isSessionBackfillRewindCandidate(value: unknown): value is SessionBackfillRewindCandidate {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    Number.isInteger(candidate.contentIndex) &&
    (candidate.contentIndex as number) >= 0 &&
    typeof candidate.hash === "string" &&
    candidate.hash.length > 0 &&
    typeof candidate.scope === "string" &&
    candidate.scope.length > 0 &&
    typeof candidate.stateKey === "string" &&
    candidate.stateKey.length > 0
  );
}

function isSessionBackfillRewindBatch(
  value: SessionBackfillRewindBatch | SessionBackfillBaseline,
): value is SessionBackfillRewindBatch {
  return value.version === 1 && "candidates" in value && Array.isArray(value.candidates);
}

function corpusOutput(day: string, rendered: string, occurrence: number): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([rendered, occurrence]))
    .digest("base64url");
  return `${day}.${digest}`;
}

function getOrCreate<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  const existing = map.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const value = create();
  map.set(key, value);
  return value;
}

// Ordinals of equal width leave the same room for a quotation, even when it was truncated.
type ReleasedQuotes = Map<string, Map<number, { line: number; quotes: Map<string, number[]> }>>;

function indexReleasedQuote(
  index: ReleasedQuotes,
  rendered: string,
  accept?: (source: string) => boolean,
) {
  const citation = /^\[(.+?)#L([1-9]\d*)\] /u.exec(rendered);
  if (!citation) {
    return;
  }
  const source = citation[1]!;
  if (accept && !accept(source)) {
    return;
  }
  const prefixLength = citation[0].length;
  const line = Number(citation[2]);
  const widths = getOrCreate(index, source, () => new Map());
  const group = getOrCreate(widths, prefixLength, () => ({
    line,
    quotes: new Map<string, number[]>(),
  }));
  getOrCreate(group.quotes, rendered.slice(prefixLength), (): number[] => []).push(line);
}

function hasReleasedQuote(
  index: ReleasedQuotes,
  source: string,
  snippet: string,
  acceptsLine?: (line: number) => boolean,
) {
  for (const [width, group] of index.get(source) ?? []) {
    const text = renderSessionCorpusLine(source, group.line, snippet).slice(width);
    const ordinals = group.quotes.get(text);
    if (ordinals && (!acceptsLine || ordinals.some(acceptsLine))) {
      return true;
    }
  }
  return false;
}

/** Forgetting a different session preserves a quotation's occurrence among identical lines. */
function indexCorpusDay(day: string, raw: string) {
  const lines = raw ? raw.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n") : [];
  const positions = Map.groupBy(lines.keys(), (index) => lines[index]!);
  let outputs: Map<string, number> | undefined;
  let released: ReleasedQuotes | undefined;
  return {
    count: (rendered: string) => positions.get(rendered)?.length ?? 0,
    findOutput(output: string) {
      if (!outputs) {
        outputs = new Map();
        for (const [line, offsets] of positions) {
          for (const [occurrence, offset] of offsets.entries()) {
            outputs.set(corpusOutput(day, line, occurrence), offset + 1);
          }
        }
      }
      return outputs.get(output);
    },
    hasReleasedQuote(source: string, snippet: string) {
      if (!released) {
        released = new Map();
        for (const line of positions.keys()) {
          indexReleasedQuote(released, line);
        }
      }
      return (
        hasReleasedQuote(released, source, snippet) ||
        positions.has(renderSessionCorpusLine(source, 1, snippet))
      );
    },
  };
}

function readRewindEntries(workspaceDir: string) {
  return readMemoryCoreWorkspaceEntries<SessionBackfillRewindBatch | SessionBackfillBaseline>({
    namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
    workspaceDir,
  });
}

async function readBackfillHistory(workspaceDir: string) {
  const applied = new Set<string>();
  const written = new Set<string>();
  const rewindFrom = new Map<string, number>();
  const pending: Array<{ hash: string; output: string; legacy: boolean }> = [];
  const released: SessionBackfillRewindCandidate[] = [];
  for (const { value } of await readRewindEntries(workspaceDir)) {
    if (!isSessionBackfillRewindBatch(value)) {
      continue;
    }
    for (const item of value.candidates.filter(isSessionBackfillRewindCandidate)) {
      rewindFrom.set(
        item.stateKey,
        Math.min(rewindFrom.get(item.stateKey) ?? Infinity, item.contentIndex),
      );
      if (value.applied) {
        applied.add(item.hash);
        if (item.output) {
          written.add(`${value.corpus ?? "legacy"}:${item.output}`);
        }
      } else if (isReleasedHash(item.hash)) {
        released.push(item);
      } else if (
        typeof item.output === "string" &&
        /^\d{4}-\d{2}-\d{2}\.[A-Za-z0-9_-]{43}$/u.test(item.output)
      ) {
        pending.push({ hash: item.hash, output: item.output, legacy: !value.corpus });
      }
    }
  }
  return {
    applied,
    written,
    rewindFrom,
    pending: Map.groupBy(pending, (item) => item.hash),
    owners: Map.groupBy(
      pending,
      (item) => `${item.legacy ? "legacy" : "session-backfill"}:${item.output}`,
    ),
    releasedByHash: Map.groupBy(released, (item) => item.hash),
    releasedByScope: Map.groupBy(released, (item) => item.scope),
  };
}

function isReleasedHash(hash: string) {
  return /^[0-9a-f]{40}$/u.test(hash);
}

function historicalSource(item: SessionBackfillRewindCandidate) {
  return item.stateKey.replace(":", "/");
}

function emptyIfMissing<T>(empty: T) {
  return (error: unknown) => {
    if (extractErrorCode(error) === "ENOENT") {
      return empty;
    }
    throw error;
  };
}

export type SessionBackfillCandidate = SessionIngestionCandidate & {
  existingCorpusLine?: { day: string; output: string; line: number };
};
export type SessionBackfillJournal = ReturnType<typeof openSessionBackfillJournal>;

/** Reads are shared within one batch; the workspace lock protects its reservations and writes. */
export function openSessionBackfillJournal(
  workspaceDir: string,
  seenMessages: Record<string, string[]>,
) {
  const corpusDir = path.join(workspaceDir, SESSION_CORPUS_RELATIVE_DIR);
  const readDay = (day: string) =>
    readWorkspaceText(workspaceDir, path.join(corpusDir, day + ".txt")).catch(emptyIfMissing(""));
  const days = new Map<string, Promise<ReturnType<typeof indexCorpusDay>>>();
  const corpusDay = (day: string) =>
    getOrCreate(days, day, async () => indexCorpusDay(day, await readDay(day)));
  const legacyCorpusDir = path.join(workspaceDir, LEGACY_SESSION_CORPUS_RELATIVE_DIR);
  const readLegacyDay = (day: string) =>
    readWorkspaceText(workspaceDir, path.join(legacyCorpusDir, day + ".txt")).catch(
      emptyIfMissing(""),
    );
  const legacyDays = new Map<string, Promise<ReturnType<typeof indexCorpusDay>>>();
  let legacyCorpusFiles: ReturnType<typeof listWorkspaceDirectory> | undefined;
  const undated = new Map<string, Promise<ReleasedQuotes>>();
  const releasedSeen = new Map<string, Set<string>>();
  const oldSeen = (scope: string) =>
    getOrCreate(releasedSeen, scope, () => new Set(seenMessages[scope]?.filter(isReleasedHash)));
  let history: ReturnType<typeof readBackfillHistory> | undefined;

  async function matchesRelease(
    candidate: SessionIngestionCandidate,
    prior: Awaited<ReturnType<typeof readBackfillHistory>>,
  ) {
    const { timestampMs, hashes, sqliteScope } = candidate.released;
    if (timestampMs > 0) {
      const sources = new Set(
        hashes.flatMap((hash) =>
          hash ? (prior.releasedByHash.get(hash) ?? []).map(historicalSource) : [],
        ),
      );
      if (!sources.size) {
        return false;
      }
      // Changing timezone can move a dated message across either UTC day boundary.
      const possibleDays = new Set([candidate.day]);
      for (const offset of [-86_400_000, 0, 86_400_000]) {
        const date = new Date(timestampMs + offset);
        if (Number.isFinite(date.getTime())) {
          possibleDays.add(date.toISOString().slice(0, 10));
        }
      }
      for (const day of possibleDays) {
        const corpus = indexCorpusDay(day, await readLegacyDay(day));
        for (const source of sources) {
          if (corpus.hasReleasedQuote(source, candidate.snippet)) {
            return true;
          }
        }
      }
      return false;
    }

    const scopes = sqliteScope ? [candidate.scope, sqliteScope] : [candidate.scope];
    const origin = candidate.sessionOrigin;
    if (
      !origin ||
      !scopes.some((scope) => prior.releasedByScope.has(scope) || oldSeen(scope).size)
    ) {
      return false;
    }
    // An undated copy can change day and ordinal. Use the line quoted by the release.
    const quotes = await getOrCreate(undated, candidate.scope, async () => {
      const index: ReleasedQuotes = new Map();
      const knownSources = new Set(
        scopes.flatMap((scope) => (prior.releasedByScope.get(scope) ?? []).map(historicalSource)),
      );
      const sessionIds = new Set([origin.sessionId]);
      const accepted = new Map<string, boolean>();
      const accept = (source: string) =>
        getOrCreate(
          accepted,
          source,
          () => knownSources.has(source) || referencesSession(source, origin.agentId, sessionIds),
        );
      legacyCorpusFiles ??= listWorkspaceDirectory(workspaceDir, legacyCorpusDir).catch(
        emptyIfMissing([]),
      );
      for (const file of await legacyCorpusFiles) {
        if (file.isFile() && /^\d{4}-\d{2}-\d{2}\.txt$/u.test(file.name)) {
          for (const line of (await readLegacyDay(file.name.slice(0, -4))).split(/\r?\n/u)) {
            indexReleasedQuote(index, line, accept);
          }
        }
      }
      return index;
    });
    return [...quotes.keys()].some((source) =>
      hasReleasedQuote(quotes, source, candidate.snippet, (line) =>
        scopes.some((scope) => {
          const hash = releasedSessionMessageHash(scope, 0, line, candidate.snippet);
          return (
            oldSeen(scope).has(hash) ||
            prior.releasedByHash.get(hash)?.some((item) => historicalSource(item) === source)
          );
        }),
      ),
    );
  }

  const location = (
    item: SessionIngestionCandidate,
    output?: string,
  ): SessionBackfillRewindCandidate => ({
    contentIndex: item.contentIndex,
    hash: item.hash,
    scope: item.scope,
    stateKey: item.stateKey,
    ...(output ? { output } : {}),
  });
  const write = async (candidates: SessionBackfillRewindCandidate[], applied?: true) => {
    if (!candidates.length) {
      return;
    }
    const key = createHash("sha256").update(JSON.stringify(candidates)).digest("hex");
    await writeMemoryCoreWorkspaceEntry<SessionBackfillRewindBatch>({
      namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
      workspaceDir,
      key,
      value: {
        version: 1,
        candidates,
        corpus: "session-backfill",
        ...(applied ? { applied } : {}),
      },
    });
  };
  return {
    async inspect(
      candidate: SessionIngestionCandidate,
    ): Promise<"applied" | "copy" | "unresolved" | SessionBackfillCandidate["existingCorpusLine"]> {
      const prior = await (history ??= readBackfillHistory(workspaceDir));
      if (prior.applied.has(candidate.hash)) {
        return (prior.rewindFrom.get(candidate.stateKey) ?? Infinity) <= candidate.contentIndex
          ? "applied"
          : "copy";
      }
      if (candidate.alreadySeen) {
        return "applied";
      }
      let disputed = false;
      for (const { output, legacy } of prior.pending.get(candidate.hash) ?? []) {
        const identity = `${legacy ? "legacy" : "session-backfill"}:${output}`;
        if (prior.written.has(identity)) {
          continue;
        }
        const day = output.slice(0, 10);
        const corpus = legacy
          ? await getOrCreate(legacyDays, day, async () =>
              indexCorpusDay(day, await readLegacyDay(day)),
            )
          : await corpusDay(day);
        const line = corpus.findOutput(output);
        if (line !== undefined) {
          if (prior.owners.get(identity)?.every((owner) => owner.hash === candidate.hash)) {
            // Settle the logical copy without making its legacy row owned by new rollback.
            return legacy ? "copy" : { day, output, line };
          }
          disputed = true;
        }
      }
      return disputed || (await matchesRelease(candidate, prior)) ? "unresolved" : undefined;
    },
    recordCopies: (copies: SessionIngestionCandidate[]) =>
      write(
        copies.map((item) => location(item)),
        true,
      ),
    async reserve(
      day: string,
      selected: SessionBackfillCandidate[],
      positions: SessionIngestionCandidate[],
    ) {
      const outputs = new Map<SessionIngestionCandidate, string>();
      const counts = new Map<string, number>();
      const corpus = await corpusDay(day);
      for (const candidate of selected) {
        if (candidate.existingCorpusLine) {
          outputs.set(candidate, candidate.existingCorpusLine.output);
        } else {
          const occurrence = counts.get(candidate.rendered) ?? corpus.count(candidate.rendered);
          outputs.set(candidate, corpusOutput(day, candidate.rendered, occurrence));
          counts.set(candidate.rendered, occurrence + 1);
        }
      }
      const candidates = positions.map((item) => location(item, outputs.get(item)));
      await write(candidates);
      return () => write(candidates, true);
    },
  };
}

export async function rewindSessionBackfillIngestionState(params: {
  workspaceDir: string;
  agentId: string;
}): Promise<number> {
  const entries = await readRewindEntries(params.workspaceDir);
  const agentPrefix = params.agentId + ":";
  const batchEntries = entries.filter(
    ({ value }) =>
      isSessionBackfillRewindBatch(value) &&
      value.candidates.some(
        (candidate) =>
          isSessionBackfillRewindCandidate(candidate) && candidate.stateKey.startsWith(agentPrefix),
      ),
  );
  const candidates = batchEntries.flatMap((entry) =>
    isSessionBackfillRewindBatch(entry.value)
      ? entry.value.candidates.filter(
          (candidate) =>
            isSessionBackfillRewindCandidate(candidate) &&
            candidate.stateKey.startsWith(agentPrefix),
        )
      : [],
  );
  if (candidates.length === 0) {
    return 0;
  }

  // The legacy corpus is shared with retired Dreaming. Only remove rows reserved
  // in the current backfill corpus by this agent's journal.
  const ownedCandidates = new Set(candidates);
  const outputsByDay = Map.groupBy(
    new Set(
      batchEntries
        .flatMap(({ value }) =>
          isSessionBackfillRewindBatch(value) && value.corpus === "session-backfill"
            ? value.candidates.filter((candidate) => ownedCandidates.has(candidate))
            : [],
        )
        .flatMap(({ output }) =>
          output && /^\d{4}-\d{2}-\d{2}\.[A-Za-z0-9_-]{43}$/u.test(output) ? [output] : [],
        ),
    ),
    (output) => output.slice(0, 10),
  );
  let removedCorpusRows = 0;
  for (const [day, outputs] of outputsByDay) {
    const relativePath = SESSION_CORPUS_RELATIVE_DIR + "/" + day + ".txt";
    const filePath = path.join(params.workspaceDir, relativePath);
    const raw = await readWorkspaceText(params.workspaceDir, filePath).catch(emptyIfMissing(""));
    if (!raw) {
      continue;
    }
    const corpus = indexCorpusDay(day, raw);
    const remove = new Set(outputs.map((output) => corpus.findOutput(output)));
    const lines = raw.split("\n");
    const content = lines.filter((_, index) => !remove.has(index + 1)).join("\n");
    if (content !== raw) {
      removedCorpusRows += remove.size - Number(remove.has(undefined));
      await commitMemoryRewrite({
        workspaceDir: params.workspaceDir,
        filePath,
        relativePath,
        tempPrefix: "session-backfill-rollback",
        expectedHash: hashMemoryContent(raw),
        expectedContent: raw,
        allowInPlaceFallback: true,
        conflictMessage: "Session backfill corpus changed before rollback could commit",
        content: content.trim() ? content : null,
      });
    }
  }

  const state = await readSessionIngestionState(params.workspaceDir);
  const removedHashesByScope = new Map<string, Set<string>>();
  const rewindLineByStateKey = new Map<string, number>();
  for (const candidate of candidates) {
    const hashes = removedHashesByScope.get(candidate.scope) ?? new Set<string>();
    hashes.add(candidate.hash);
    removedHashesByScope.set(candidate.scope, hashes);
    rewindLineByStateKey.set(
      candidate.stateKey,
      Math.min(
        rewindLineByStateKey.get(candidate.stateKey) ?? candidate.contentIndex,
        candidate.contentIndex,
      ),
    );
  }

  const seenMessages = { ...state.seenMessages };
  for (const [scope, removedHashes] of removedHashesByScope) {
    const remaining = (seenMessages[scope] ?? []).filter((hash) => !removedHashes.has(hash));
    if (remaining.length > 0) {
      seenMessages[scope] = remaining;
    } else {
      delete seenMessages[scope];
    }
  }
  const files = { ...state.files };
  // Rollback intentionally reopens only the journaled backfill range. Every
  // non-backfill hash stays tracked.
  for (const [stateKey, lastContentLine] of rewindLineByStateKey) {
    const current = files[stateKey];
    if (current) {
      files[stateKey] = {
        ...current,
        lastContentLine: Math.min(current.lastContentLine, lastContentLine),
      };
    }
  }
  await writeSessionIngestionState(params.workspaceDir, { ...state, files, seenMessages });
  await deleteSessionBackfillRewindBatches(params.workspaceDir, batchEntries);
  return removedCorpusRows;
}

async function deleteSessionBackfillRewindBatches(
  workspaceDir: string,
  entries: Array<{ key: string }>,
): Promise<void> {
  const deletions = entries.map((entry) =>
    deleteMemoryCoreWorkspaceEntry({
      namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
      workspaceDir,
      key: entry.key,
    }),
  );
  try {
    await Promise.all(deletions);
  } finally {
    // A failed deletion cannot leave journal mutations running after rollback returns.
    await Promise.allSettled(deletions);
  }
}
