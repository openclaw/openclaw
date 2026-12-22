import type {
  MemoryEmbeddingCacheEntry,
  MemoryEmbeddingCacheHeader,
  MemoryPublicationFragment,
} from "./manager-publication-task.js";
import type {
  MemorySourceIndexHeader,
  MemorySourceIndexReplacement,
  MemorySourceIndexRow,
} from "./manager-source-index-kernel.js";

const FRAGMENT_CHARS = 16 * 1024;
const BATCH_BYTES = 512 * 1024;
const NUMERIC_PART_ITEMS = 512;

export function memoryEmbeddingCacheFitsInline(
  header: MemoryEmbeddingCacheHeader,
  entries: readonly MemoryEmbeddingCacheEntry[],
): boolean {
  let bytes =
    512 +
    2 *
      (header.agentId.length +
        header.provider.id.length +
        header.provider.model.length +
        header.providerKey.length);
  for (const entry of entries) {
    bytes +=
      128 + 2 * (entry.hash.length + (entry.sessionId?.length ?? 0)) + 32 * entry.embedding.length;
    if (bytes > BATCH_BYTES) {
      return false;
    }
  }
  return bytes <= BATCH_BYTES && entries.every((entry) => entry.embedding.every(Number.isFinite));
}

function* jsonParts(value: unknown, preserveNegativeZero: boolean): Generator<string> {
  if (typeof value === "string") {
    yield '"';
    for (let offset = 0; offset < value.length; offset += FRAGMENT_CHARS) {
      yield JSON.stringify(value.slice(offset, offset + FRAGMENT_CHARS)).slice(1, -1);
    }
    yield '"';
  } else if (Array.isArray(value)) {
    yield "[";
    for (let index = 0; index < value.length; index++) {
      if (index) {
        yield ",";
      }
      const item: unknown = value[index] ?? null;
      if (typeof item === "number") {
        const limit = Math.min(value.length, index + NUMERIC_PART_ITEMS);
        let end = index + 1;
        while (end < limit && typeof value[end] === "number") {
          end++;
        }
        const numbers = value.slice(index, end);
        yield preserveNegativeZero
          ? numbers
              .map((number) => (Object.is(number, -0) ? "-0" : JSON.stringify(number)))
              .join(",")
          : JSON.stringify(numbers).slice(1, -1);
        index = end - 1;
      } else {
        yield* jsonParts(item, preserveNegativeZero);
      }
    }
    yield "]";
  } else if (value && typeof value === "object") {
    yield "{";
    let first = true;
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) {
        continue;
      }
      if (!first) {
        yield ",";
      }
      first = false;
      yield JSON.stringify(key) + ":";
      yield* jsonParts(item, preserveNegativeZero);
    }
    yield "}";
  } else {
    yield JSON.stringify(value) ?? "null";
  }
}

function* rowFragments(
  value: MemorySourceIndexRow | MemoryEmbeddingCacheEntry,
  preserveNegativeZero: boolean,
): Generator<string> {
  let pending = "";
  for (const part of jsonParts(value, preserveNegativeZero)) {
    pending += part;
    while (pending.length >= FRAGMENT_CHARS) {
      let end = FRAGMENT_CHARS;
      const last = pending.charCodeAt(end - 1);
      const next = pending.charCodeAt(end);
      if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        end--;
      }
      yield pending.slice(0, end);
      pending = pending.slice(end);
    }
  }
  if (pending) {
    yield pending;
  }
}

export function memoryPublicationHeader(
  replacement: MemorySourceIndexReplacement,
): MemorySourceIndexHeader {
  const {
    chunks: _chunks,
    embeddings: _embeddings,
    retained: _retained,
    removedIds,
    ...header
  } = replacement;
  return { ...header, delta: removedIds !== undefined };
}

type PublicationProbe = {
  fragments?: MemoryPublicationFragment[];
  staged?: { head: MemoryPublicationFragment[][]; rest: Generator<MemoryPublicationFragment[]> };
};
const publicationProbes = new WeakMap<MemorySourceIndexReplacement["chunks"], PublicationProbe>();

export function releaseMemoryPublication(
  replacement: MemorySourceIndexReplacement | readonly MemorySourceIndexReplacement[],
) {
  for (const item of Array.isArray(replacement) ? replacement : [replacement]) {
    publicationProbes.delete(item.chunks);
  }
}

export function* memoryPublicationBatches(
  replacement: MemorySourceIndexReplacement,
): Generator<MemoryPublicationFragment[]> {
  const probe = publicationProbes.get(replacement.chunks);
  if (!probe?.staged) {
    yield* printPublicationBatches(replacement);
    return;
  }
  const { head, rest } = probe.staged;
  probe.staged = undefined;
  yield* head;
  yield* rest;
}

function* printPublicationBatches(
  replacement: MemorySourceIndexReplacement,
): Generator<MemoryPublicationFragment[]> {
  function* rows(): Generator<MemorySourceIndexRow> {
    for (const removedId of replacement.removedIds ?? []) {
      yield { removedId };
    }
    for (const chunk of replacement.retained ?? []) {
      yield {
        chunk: { ...row(chunk), text: "" },
        embedding: [],
        retained: true,
      };
    }
    for (const [index, chunk] of replacement.chunks.entries()) {
      yield { chunk: row(chunk), embedding: replacement.embeddings[index] ?? [] };
    }
  }
  function row(chunk: MemorySourceIndexReplacement["chunks"][number]) {
    return {
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      text: chunk.text,
      hash: chunk.hash,
      importance: chunk.importance,
      triggers: chunk.triggers,
      projectKey: chunk.projectKey,
      ...(chunk.provenance ? { provenance: { ...chunk.provenance } } : {}),
    };
  }
  yield* publicationBatches(rows());
}

export function memoryPublicationInline(replacement: MemorySourceIndexReplacement) {
  let probe = publicationProbes.get(replacement.chunks);
  if (!probe) {
    const rest = printPublicationBatches(replacement);
    const head: MemoryPublicationFragment[][] = [];
    while (head.length < 2) {
      const batch = rest.next();
      if (batch.done) {
        break;
      }
      head.push(batch.value);
    }
    probe = head.length < 2 ? { fragments: head[0] ?? [] } : { staged: { head, rest } };
    publicationProbes.set(replacement.chunks, probe);
  }
  return probe.fragments
    ? { header: memoryPublicationHeader(replacement), fragments: probe.fragments }
    : undefined;
}

export function memoryPublicationGroup(replacements: readonly MemorySourceIndexReplacement[]) {
  const sources = [];
  let bytes = 0;
  for (const replacement of replacements) {
    const source = memoryPublicationInline(replacement);
    if (!source) {
      return undefined;
    }
    const { header } = source;
    const planned = header.verifiedFile ? { ...header, verifiedFile: undefined } : header;
    bytes += JSON.stringify(planned).length * 2 + (header.source === "memory" ? 256 : 0);
    for (const fragment of source.fragments) {
      bytes += Math.max(Buffer.byteLength(fragment.json), fragment.json.length * 2) + 128;
    }
    if (bytes > BATCH_BYTES) {
      return undefined;
    }
    sources.push(source);
  }
  return sources;
}

export function* memoryEmbeddingCacheBatches(
  entries: readonly MemoryEmbeddingCacheEntry[],
): Generator<MemoryPublicationFragment[]> {
  yield* publicationBatches(entries, true);
}

function* publicationBatches(
  rows: Iterable<MemorySourceIndexRow | MemoryEmbeddingCacheEntry>,
  preserveNegativeZero = false,
): Generator<MemoryPublicationFragment[]> {
  let batch: MemoryPublicationFragment[] = [];
  let bytes = 0;
  for (const value of rows) {
    const fragments = rowFragments(value, preserveNegativeZero);
    let current = fragments.next();
    while (!current.done) {
      const next = fragments.next();
      const cost = Math.max(Buffer.byteLength(current.value), current.value.length * 2) + 128;
      if (batch.length && bytes + cost > BATCH_BYTES) {
        yield batch;
        batch = [];
        bytes = 0;
      }
      batch.push({ json: current.value, last: next.done === true });
      bytes += cost;
      current = next;
    }
  }
  if (batch.length) {
    yield batch;
  }
}
