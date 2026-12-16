/// <reference lib="es2024.collection" />
import { createHash } from "node:crypto";
import path from "node:path";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import {
  deleteMemoryCoreWorkspaceEntry,
  readMemoryCoreWorkspaceEntries,
  SESSION_BACKFILL_REWIND_NAMESPACE,
  writeMemoryCoreWorkspaceEntry,
} from "./dreaming-state.js";
import { captureMemoryMutationAuthority } from "./memory-mutation-authority.js";
import {
  inspectWorkspaceFile,
  listWorkspaceDirectory,
  readWorkspaceText,
} from "./memory-workspace-files.js";
import { readSessionIngestionState, writeSessionIngestionState } from "./session-backfill-state.js";
import { readSessionEvidence } from "./session-corpus-evidence.js";
import {
  removeSessionImports,
  retainedSessionImportHashes,
  sessionImportBoundary,
} from "./session-import-item.js";
import {
  renderSessionCorpusLine,
  releasedSessionMessageHash,
  SESSION_CORPUS_RELATIVE_DIR,
  type SessionIngestionCandidate,
} from "./session-ingestion.js";
import {
  commitMemoryContent,
  hashMemoryContent,
  readMemoryContent,
} from "./short-term-promotion-memory-write.js";

type SessionBackfillRewindCandidate = {
  contentIndex: number;
  output?: string;
  hash: string;
  scope: string;
  stateKey: string;
};

type SessionBackfillRewindBatch = {
  version: 1;
  agentId?: string;
  candidates: SessionBackfillRewindCandidate[];
  applied?: true;
  createdDay?: string;
  rollback?: { afterHash: string; hashes: string[] };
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
  return {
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

async function readBackfillHistory(workspaceDir: string, agentId: string) {
  const createdDays = new Set<string>();
  const reservations = new Map<string, Set<string>>();
  const applied = new Set<string>();
  const written = new Set<string>();
  const rewindFrom = new Map<string, Map<string, number>>();
  const pending: Array<{ hash: string; output: string }> = [];
  const released: SessionBackfillRewindCandidate[] = [];
  for (const { value } of await readRewindEntries(workspaceDir)) {
    if (
      !isSessionBackfillRewindBatch(value) ||
      (value.agentId !== undefined && value.agentId !== agentId)
    ) {
      continue;
    }
    if (value.agentId === agentId && value.createdDay) {
      createdDays.add(value.createdDay);
    }
    for (const item of value.candidates.filter(isSessionBackfillRewindCandidate)) {
      if (value.agentId === undefined && value.applied) {
        continue;
      }
      if (value.applied) {
        applied.add(item.hash);
        const positions = getOrCreate(rewindFrom, item.stateKey, () => new Map<string, number>());
        positions.set(item.hash, Math.min(positions.get(item.hash) ?? Infinity, item.contentIndex));
        if (item.output) {
          written.add(item.output);
        }
      } else if (value.agentId !== undefined) {
        if (item.output) {
          getOrCreate(reservations, item.hash, () => new Set<string>()).add(item.output);
        }
      } else if (isReleasedHash(item.hash)) {
        released.push(item);
      } else if (
        typeof item.output === "string" &&
        /^\d{4}-\d{2}-\d{2}\.[A-Za-z0-9_-]{43}$/u.test(item.output)
      ) {
        pending.push({ hash: item.hash, output: item.output });
      }
    }
  }
  return {
    createdDays,
    applied,
    reservations,
    written,
    rewindFrom,
    pending: Map.groupBy(pending, (item) => item.hash),
    owners: Map.groupBy(pending, (item) => item.output),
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

export async function openSessionBackfillJournal(workspaceDir: string, agentId: string) {
  const corpusDir = path.join(workspaceDir, SESSION_CORPUS_RELATIVE_DIR);
  const readDay = (day: string) =>
    readWorkspaceText(workspaceDir, path.join(corpusDir, day + ".txt")).catch(emptyIfMissing(""));
  const days = new Map<string, Promise<ReturnType<typeof indexCorpusDay>>>();
  const corpusDay = (day: string) =>
    getOrCreate(days, day, async () => indexCorpusDay(day, await readDay(day)));
  let corpusFiles: ReturnType<typeof listWorkspaceDirectory> | undefined;
  const undated = new Map<string, Promise<ReleasedQuotes>>();
  const prior = await readBackfillHistory(workspaceDir, agentId);
  const pendingDays = new Map<string, Promise<Set<string>>>();
  const legacyQuotes = Map.groupBy(
    prior.releasedByHash.size
      ? (await readSessionEvidence(workspaceDir)).filter(({ value }) => value.manual)
      : [],
    ({ value }) => value.source,
  );

  async function matchesRelease(candidate: SessionIngestionCandidate) {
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
      const possibleDays = new Set([candidate.day]);
      for (const offset of [-86_400_000, 0, 86_400_000]) {
        const date = new Date(timestampMs + offset);
        if (Number.isFinite(date.getTime())) {
          possibleDays.add(date.toISOString().slice(0, 10));
        }
      }
      for (const source of sources) {
        if (
          legacyQuotes
            .get(source)
            ?.some(
              ({ key, value }) =>
                possibleDays.has(value.day) &&
                key ===
                  hashMemoryContent(renderSessionCorpusLine(source, value.line, candidate.snippet)),
            )
        ) {
          return true;
        }
      }
      for (const day of possibleDays) {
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
    if (!candidate.sessionOrigin || !scopes.some((scope) => prior.releasedByScope.has(scope))) {
      return false;
    }
    for (const scope of scopes) {
      for (const item of prior.releasedByScope.get(scope) ?? []) {
        const source = historicalSource(item);
        if (
          legacyQuotes
            .get(source)
            ?.some(
              ({ key, value }) =>
                releasedSessionMessageHash(scope, 0, value.line, candidate.snippet) === item.hash &&
                key ===
                  hashMemoryContent(renderSessionCorpusLine(source, value.line, candidate.snippet)),
            )
        ) {
          return true;
        }
      }
    }
    const quotes = await getOrCreate(undated, candidate.scope, async () => {
      const index: ReleasedQuotes = new Map();
      const knownSources = new Set(
        scopes.flatMap((scope) => (prior.releasedByScope.get(scope) ?? []).map(historicalSource)),
      );
      const accept = (source: string) => knownSources.has(source);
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
            prior.releasedByHash.get(hash)?.some((item) => historicalSource(item) === source) ===
            true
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
  const write = async (
    candidates: SessionBackfillRewindCandidate[],
    applied?: true,
    createdDay?: string,
  ) => {
    if (!candidates.length) {
      return;
    }
    const key = createHash("sha256")
      .update(JSON.stringify([agentId, candidates]))
      .digest("hex");
    await writeMemoryCoreWorkspaceEntry<SessionBackfillRewindBatch>({
      namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
      workspaceDir,
      key,
      value: {
        version: 1,
        agentId,
        candidates,
        ...(applied ? { applied } : {}),
        ...(createdDay ? { createdDay } : {}),
      },
    });
  };
  return {
    async inspect(
      candidate: SessionIngestionCandidate,
    ): Promise<"applied" | "copy" | "unresolved" | SessionBackfillCandidate["existingCorpusLine"]> {
      if (prior.applied.has(candidate.hash)) {
        return (prior.rewindFrom.get(candidate.stateKey)?.get(candidate.hash) ?? Infinity) <=
          candidate.contentIndex
          ? "applied"
          : "copy";
      }
      // A timezone change can move a retry to a different day. A retained marker keeps
      // its original output receipt; only the current transcript positions need recording.
      for (const output of prior.reservations.get(candidate.hash) ?? []) {
        const day = output.slice(0, 10);
        if (day === candidate.day) {
          continue;
        }
        const retained = await getOrCreate(pendingDays, day, async () => {
          const { filePath } = await excerptPath(workspaceDir, agentId, day);
          return new Set(
            retainedSessionImportHashes(await readMemoryContent(filePath, workspaceDir), agentId),
          );
        });
        if (retained.has(candidate.hash)) {
          return "copy";
        }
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
      return disputed || (await matchesRelease(candidate)) ? "unresolved" : undefined;
    },
    recordCopies: (copies: SessionIngestionCandidate[]) =>
      write(
        copies.map((item) => location(item)),
        true,
      ),
    async publish(
      day: string,
      selected: SessionBackfillCandidate[],
      positions: SessionIngestionCandidate[],
    ) {
      const { filePath, exists } = await excerptPath(workspaceDir, agentId, day);
      const createdDay = !exists || prior.createdDays.has(day) ? day : undefined;
      const previous = await readMemoryContent(filePath, workspaceDir);
      const existing = new Set(previous.split(/\r?\n/u));
      const additions: string[] = [];
      let boundary = "";
      // The selected candidate is one of the rewind positions. Copies share its hash, not its citation.
      const outputs = new Map<SessionIngestionCandidate, string>();
      for (const item of selected) {
        const marker = `<!-- openclaw:session-import:${item.scope}:${item.hash} -->`;
        const line = `- ${item.rendered} ${marker}`;
        const output = corpusOutput(day, line, 0);
        const reserved = prior.reservations.get(item.hash);
        if (!existing.has(line) && !(reserved && previous.includes(marker))) {
          additions.push(line);
          if (previous) {
            boundary = `\n${sessionImportBoundary(item.hash)}`;
          }
        } else if (!reserved?.has(output)) {
          // A retry can select a different copy. Keep the retained marker's original receipt.
          continue;
        }
        outputs.set(item, output);
      }
      const candidates = positions.map((item) => location(item, outputs.get(item)));
      await write(candidates, undefined, createdDay);
      if (additions.length) {
        await commitExcerpts(
          workspaceDir,
          filePath,
          previous,
          additions.join("\n\n") + boundary + "\n\n" + previous,
        );
      }
      await write(candidates, true, createdDay);
      return additions.length;
    },
  };
}

async function excerptPath(workspaceDir: string, agentId: string, day: string) {
  if (!/^[a-z0-9_-]+$/i.test(agentId) || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new Error("Invalid session import destination");
  }
  const filePath = path.join(workspaceDir, "memory", "session-backfill", agentId, `${day}.md`);
  let component = workspaceDir;
  for (const part of ["memory", "session-backfill", agentId, `${day}.md`]) {
    component = path.join(component, part);
    const stat = await inspectWorkspaceFile(workspaceDir, component, false).catch(
      emptyIfMissing(null),
    );
    if (!stat) {
      return { filePath, exists: false };
    }
    if (stat.isSymbolicLink() || (component === filePath ? !stat.isFile() : !stat.isDirectory())) {
      throw new Error("Session import requires a regular workspace file.");
    }
  }
  return { filePath, exists: true };
}

async function commitExcerpts(
  workspaceDir: string,
  filePath: string,
  previous: string,
  next: string | null,
) {
  captureMemoryMutationAuthority()?.();
  await commitMemoryContent({
    workspaceDir,
    filePath,
    expectedContent: previous,
    expectedHash: hashMemoryContent(previous),
    content: next,
    tempPrefix: "session-import",
    conflictMessage: "Session excerpts changed during import. Retry with the current file.",
  });
}

export async function readSessionImportReceipts(workspaceDir: string, agentId: string) {
  const entries = await readRewindEntries(workspaceDir);
  const batchEntries = entries.flatMap(({ key, value }) =>
    isSessionBackfillRewindBatch(value) && value.agentId === agentId ? [{ key, value }] : [],
  );
  // A copy-only receipt does not supersede a reservation left by an interrupted publication.
  const published = new Set<string>();
  for (const { value } of batchEntries) {
    if (value.applied) {
      for (const item of value.candidates) {
        if (isSessionBackfillRewindCandidate(item) && typeof item.output === "string") {
          published.add(item.hash);
        }
      }
    }
  }
  const sources = new Map<string, Set<string>>();
  const batchesByDay = new Map<string, Set<(typeof batchEntries)[number]>>();
  const outputs = new Set<string>();
  for (const entry of batchEntries) {
    for (const item of entry.value.candidates) {
      if (
        !isSessionBackfillRewindCandidate(item) ||
        typeof item.output !== "string" ||
        (!entry.value.applied && published.has(item.hash))
      ) {
        continue;
      }
      getOrCreate(sources, `${item.scope}:${item.hash}`, () => new Set<string>()).add(
        historicalSource(item),
      );
      outputs.add(item.output);
      getOrCreate(batchesByDay, item.output.slice(0, 10), () => new Set()).add(entry);
    }
  }
  return { batchEntries, sources, batchesByDay, outputs };
}

export async function rewindSessionBackfillIngestionState(params: {
  workspaceDir: string;
  agentId: string;
}): Promise<number> {
  const { batchEntries, sources, batchesByDay, outputs } = await readSessionImportReceipts(
    params.workspaceDir,
    params.agentId,
  );
  const rewindHashes = new Set<string>();
  const retainedHashes = new Set<string>();
  const store = { namespace: SESSION_BACKFILL_REWIND_NAMESPACE, workspaceDir: params.workspaceDir };
  let removed = 0;
  for (const [day, batches] of batchesByDay) {
    const { filePath } = await excerptPath(params.workspaceDir, params.agentId, day);
    const previous = await readMemoryContent(filePath, params.workspaceDir);
    const previousHash = hashMemoryContent(previous);
    let created = false;
    for (const { value } of batches) {
      created ||= value.createdDay === day;
      if (value.rollback?.afterHash === previousHash) {
        for (const hash of value.rollback.hashes) {
          rewindHashes.add(hash);
        }
      }
    }
    const lines = previous.split("\n");
    const retained = removeSessionImports(
      previous,
      lines,
      (item, line) => {
        if (item.edited || !outputs.delete(corpusOutput(day, line.replace(/\r$/, ""), 0))) {
          return false;
        }
        removed++;
        rewindHashes.add(item.hash);
        return true;
      },
      sources,
    );
    const next = retained.lines.join("\n");
    for (const hash of retainedSessionImportHashes(next, params.agentId)) {
      retainedHashes.add(hash);
    }
    if (previous !== next) {
      const afterHash = hashMemoryContent(next);
      for (const { key, value } of batches) {
        const hashes = value.candidates
          .filter((item) => isSessionBackfillRewindCandidate(item) && rewindHashes.has(item.hash))
          .map((item) => item.hash);
        if (hashes.length) {
          await writeMemoryCoreWorkspaceEntry<SessionBackfillRewindBatch>({
            ...store,
            key,
            value: { ...value, rollback: { afterHash, hashes } },
          });
        }
      }
      await commitExcerpts(params.workspaceDir, filePath, previous, !next && created ? null : next);
    }
  }
  for (const hash of retainedHashes) {
    rewindHashes.delete(hash);
  }
  if (!rewindHashes.size) {
    return removed;
  }
  const state = await readSessionIngestionState(params.workspaceDir);
  const removedHashesByScope = new Map<string, Set<string>>();
  const rewindLineByStateKey = new Map<string, number>();
  for (const candidate of batchEntries.flatMap(({ value }) => value.candidates)) {
    if (!isSessionBackfillRewindCandidate(candidate) || !rewindHashes.has(candidate.hash)) {
      continue;
    }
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
  for (const { key, value } of batchEntries) {
    const retained = value.candidates.filter(
      (candidate) =>
        !isSessionBackfillRewindCandidate(candidate) || !rewindHashes.has(candidate.hash),
    );
    if (!value.rollback && retained.length === value.candidates.length) {
      continue;
    }
    if (retained.length) {
      const { rollback: _settled, ...batch } = value;
      await writeMemoryCoreWorkspaceEntry({
        ...store,
        key,
        value: { ...batch, candidates: retained },
      });
    } else {
      await deleteMemoryCoreWorkspaceEntry({ ...store, key });
    }
  }
  return removed;
}
