/// <reference lib="es2024.collection" />
import { createHash } from "node:crypto";
import path from "node:path";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import {
  readSessionIngestionState,
  writeSessionIngestionState,
} from "./dreaming-ingestion-state.js";
import {
  deleteMemoryCoreWorkspaceEntry,
  readMemoryCoreWorkspaceEntries,
  SESSION_BACKFILL_REWIND_NAMESPACE,
  writeMemoryCoreWorkspaceEntry,
} from "./dreaming-state.js";
import { referencesSession } from "./memory-forget-content.js";
import { listWorkspaceDirectory, readWorkspaceText } from "./memory-workspace-files.js";
import {
  renderSessionCorpusLine,
  releasedSessionMessageHash,
  SESSION_CORPUS_RELATIVE_DIR,
  type SessionIngestionCandidate,
} from "./session-ingestion.js";

const SESSION_BACKFILL_BASELINE_KEY_PREFIX = "complete-baseline:";

const SESSION_BACKFILL_ROLLED_BACK_KEY_PREFIX = "rolled-back:";
const SESSION_BACKFILL_CORPUS_OUTPUT_RE = /^\d{4}-\d{2}-\d{2}\.[A-Za-z0-9_-]{43}$/u;

type SessionBackfillRewindCandidate = {
  contentIndex: number;
  output?: string;
  hash: string;
  scope: string;
  stateKey: string;
};

type SessionBackfillRewindBatch = {
  version: 1;
  candidates: SessionBackfillRewindCandidate[];
  applied?: true;
  rolledBack?: true;
};

type SessionBackfillBaseline = {
  version: 1;
  complete: true;
  agentId: string;
};

export async function markSessionBackfillRewindBaseline(params: {
  workspaceDir: string;
  agentId: string;
}): Promise<void> {
  await writeMemoryCoreWorkspaceEntry<SessionBackfillBaseline>({
    namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
    workspaceDir: params.workspaceDir,
    key: `${SESSION_BACKFILL_BASELINE_KEY_PREFIX}${params.agentId}`,
    value: { version: 1, complete: true, agentId: params.agentId },
  });
}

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

function indexCorpusDay(day: string, raw: string) {
  const lines = raw ? raw.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n") : [];
  const positions = Map.groupBy(lines.keys(), (index) => lines[index]!);
  let outputs: Map<string, number> | undefined;
  let released: ReleasedQuotes | undefined;
  const unownedCache = new WeakMap<Set<string>, Map<string, boolean>>();
  return {
    count: (rendered: string) => positions.get(rendered)?.length ?? 0,
    hasUnowned(rendered: string, ownedOutputs: Set<string>): boolean {
      let cachedByRendered = unownedCache.get(ownedOutputs);
      const cached = cachedByRendered?.get(rendered);
      if (cached !== undefined) {
        return cached;
      }
      const total = positions.get(rendered)?.length ?? 0;
      let unowned = false;
      for (let occurrence = 0; occurrence < total; occurrence++) {
        if (!ownedOutputs.has(corpusOutput(day, rendered, occurrence))) {
          unowned = true;
          break;
        }
      }
      if (!cachedByRendered) {
        cachedByRendered = new Map();
        unownedCache.set(ownedOutputs, cachedByRendered);
      }
      cachedByRendered.set(rendered, unowned);
      return unowned;
    },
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
  const pending: Array<{ hash: string; output: string }> = [];
  const released: SessionBackfillRewindCandidate[] = [];
  const rolledBack: SessionBackfillRewindCandidate[] = [];
  const rolledBackOutputs = new Set<string>();
  for (const { value } of await readRewindEntries(workspaceDir)) {
    if (!isSessionBackfillRewindBatch(value)) {
      continue;
    }
    const items = value.candidates.filter(isSessionBackfillRewindCandidate);
    if (value.rolledBack) {
      rolledBack.push(...items);
      for (const item of items) {
        if (
          typeof item.output === "string" &&
          SESSION_BACKFILL_CORPUS_OUTPUT_RE.test(item.output)
        ) {
          rolledBackOutputs.add(item.output);
        }
      }
      continue;
    }
    for (const item of items) {
      rewindFrom.set(
        item.stateKey,
        Math.min(rewindFrom.get(item.stateKey) ?? Infinity, item.contentIndex),
      );
      if (value.applied) {
        applied.add(item.hash);
        if (item.output) {
          written.add(item.output);
        }
      } else if (isReleasedHash(item.hash)) {
        released.push(item);
      } else if (
        typeof item.output === "string" &&
        SESSION_BACKFILL_CORPUS_OUTPUT_RE.test(item.output)
      ) {
        pending.push({ hash: item.hash, output: item.output });
      }
    }
  }
  return {
    applied,
    written,
    ownedOutputs: new Set([...written, ...rolledBackOutputs]),
    rewindFrom,
    pending: Map.groupBy(pending, (item) => item.hash),
    owners: Map.groupBy(pending, (item) => item.output),
    rolledBack: Map.groupBy(rolledBack, (item) => item.hash),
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
  let corpusFiles: ReturnType<typeof listWorkspaceDirectory> | undefined;
  const undated = new Map<string, Promise<ReleasedQuotes>>();
  const releasedSeen = new Map<string, Set<string>>();
  const oldSeen = (scope: string) =>
    getOrCreate(releasedSeen, scope, () => new Set(seenMessages[scope]?.filter(isReleasedHash)));
  let history: ReturnType<typeof readBackfillHistory> | undefined;

  function possibleCorpusDays(candidate: SessionIngestionCandidate): Set<string> {
    const possibleDays = new Set([candidate.day]);
    const { timestampMs } = candidate.released;
    if (timestampMs > 0) {
      for (const offset of [-86_400_000, 0, 86_400_000]) {
        const date = new Date(timestampMs + offset);
        if (Number.isFinite(date.getTime())) {
          possibleDays.add(date.toISOString().slice(0, 10));
        }
      }
    }
    return possibleDays;
  }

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
      for (const day of possibleCorpusDays(candidate)) {
        const corpus = await corpusDay(day);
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
      corpusFiles ??= listWorkspaceDirectory(workspaceDir, corpusDir).catch(emptyIfMissing([]));
      for (const file of await corpusFiles) {
        if (file.isFile() && /^\d{4}-\d{2}-\d{2}\.txt$/u.test(file.name)) {
          for (const line of (await readDay(file.name.slice(0, -4))).split(/\r?\n/u)) {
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
      value: { version: 1, candidates, ...(applied ? { applied } : {}) },
    });
  };
  return {
    async inspect(
      candidate: SessionIngestionCandidate,
      options?: {
        consumedBeforeLine?: number;
      },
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
      for (const { output } of prior.pending.get(candidate.hash) ?? []) {
        if (prior.written.has(output)) {
          continue;
        }
        const day = output.slice(0, 10);
        const line = (await corpusDay(day)).findOutput(output);
        if (line !== undefined) {
          if (prior.owners.get(output)!.every((owner) => owner.hash === candidate.hash)) {
            return { day, output, line };
          }
          disputed = true;
        }
      }
      if (disputed || (await matchesRelease(candidate, prior))) {
        return "unresolved";
      }
      const rolled = prior.rolledBack.get(candidate.hash);
      if (rolled) {
        for (const { output } of rolled) {
          if (
            typeof output !== "string" ||
            !SESSION_BACKFILL_CORPUS_OUTPUT_RE.test(output) ||
            prior.written.has(output) ||
            prior.owners.get(output)?.some((owner) => owner.hash !== candidate.hash)
          ) {
            continue;
          }
          const day = output.slice(0, 10);
          const line = (await corpusDay(day)).findOutput(output);
          if (line !== undefined) {
            return { day, output, line };
          }
        }
        return undefined;
      }
      if (
        options?.consumedBeforeLine !== undefined &&
        candidate.contentIndex < options.consumedBeforeLine
      ) {
        const candidateDays = possibleCorpusDays(candidate);
        for (const day of candidateDays) {
          if ((await corpusDay(day)).hasUnowned(candidate.rendered, prior.ownedOutputs)) {
            return "unresolved";
          }
        }
        if (candidate.released.sqliteScope) {
          const legacySource = candidate.released.sqliteScope.replace(":", "/");
          for (const day of candidateDays) {
            if ((await corpusDay(day)).hasReleasedQuote(legacySource, candidate.snippet)) {
              return "unresolved";
            }
          }
        }
      }
      return undefined;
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
}): Promise<{
  completeCoverage: boolean;
  rewoundCandidates: number;
}> {
  const entries = await readRewindEntries(params.workspaceDir);
  const completeCoverage = entries.some(
    (entry) =>
      entry.key === `${SESSION_BACKFILL_BASELINE_KEY_PREFIX}${params.agentId}` &&
      "complete" in entry.value &&
      entry.value.agentId === params.agentId,
  );
  const batchEntries = entries.filter(
    (entry) => isSessionBackfillRewindBatch(entry.value) && !entry.value.rolledBack,
  );
  const candidates = batchEntries.flatMap((entry) =>
    isSessionBackfillRewindBatch(entry.value)
      ? entry.value.candidates.filter(isSessionBackfillRewindCandidate)
      : [],
  );
  if (candidates.length === 0) {
    await deleteSessionBackfillRewindBatches(params.workspaceDir, batchEntries);
    return { completeCoverage, rewoundCandidates: 0 };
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
  for (const [stateKey, rewindLine] of rewindLineByStateKey) {
    const current = files[stateKey];
    if (current) {
      files[stateKey] = {
        ...current,
        backfillContentLine: Math.min(
          current.backfillContentLine ?? current.lastContentLine,
          rewindLine,
        ),
      };
    }
  }
  if (completeCoverage) {
    const key =
      SESSION_BACKFILL_ROLLED_BACK_KEY_PREFIX +
      createHash("sha256").update(JSON.stringify(candidates)).digest("hex");
    await writeMemoryCoreWorkspaceEntry<SessionBackfillRewindBatch>({
      namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
      workspaceDir: params.workspaceDir,
      key,
      value: { version: 1, candidates, rolledBack: true },
    });
  }
  await writeSessionIngestionState(params.workspaceDir, { ...state, files, seenMessages });
  await deleteSessionBackfillRewindBatches(params.workspaceDir, batchEntries);
  return { completeCoverage, rewoundCandidates: candidates.length };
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
    await Promise.allSettled(deletions);
  }
}

function belongsToAgentSeenState(key: string, agentId: string): boolean {
  const archivePrefix = "archive:";
  if (!key.startsWith(archivePrefix)) {
    return key.startsWith(`${agentId}:`);
  }
  const archiveAgentEnd = key.indexOf(":", archivePrefix.length);
  if (archiveAgentEnd === -1) {
    return agentId === "archive";
  }
  return key.slice(archivePrefix.length, archiveAgentEnd) === agentId;
}

export async function resetSessionBackfillIngestionState(params: {
  workspaceDir: string;
  agentId: string;
}): Promise<void> {
  const [state, rewindEntries] = await Promise.all([
    readSessionIngestionState(params.workspaceDir),
    readRewindEntries(params.workspaceDir),
  ]);
  const agentRolledBack = rewindEntries.filter(
    (entry) =>
      isSessionBackfillRewindBatch(entry.value) &&
      entry.value.rolledBack === true &&
      entry.value.candidates.some(
        (candidate) =>
          isSessionBackfillRewindCandidate(candidate) &&
          (candidate.stateKey.startsWith(`${params.agentId}:`) ||
            belongsToAgentSeenState(candidate.scope, params.agentId)),
      ),
  );
  await writeSessionIngestionState(params.workspaceDir, {
    ...state,
    files: Object.fromEntries(
      Object.entries(state.files).filter(([key]) => !key.startsWith(`${params.agentId}:`)),
    ),
    seenMessages: Object.fromEntries(
      Object.entries(state.seenMessages).filter(
        ([key]) => !belongsToAgentSeenState(key, params.agentId),
      ),
    ),
  });
  if (agentRolledBack.length > 0) {
    await deleteSessionBackfillRewindBatches(params.workspaceDir, agentRolledBack);
  }
}
