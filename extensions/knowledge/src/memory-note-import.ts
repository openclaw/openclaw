import path from "node:path";
import type { MemoryImportLearning } from "./memory-import-progress-contract.js";
import {
  assertMemoryImportPathsSelected,
  correctImportDates,
  listMemoryImportPaths,
  pendingImportDates,
  resolveMemoryImportFile,
  selectedMemoryFilePage,
  verifyMemoryImportSource,
  type PendingImportDates,
} from "./memory-import-sources.js";
import {
  assertImportCurrent,
  importTextPrefix,
  MEMORY_IMPORT_TEXT_BYTES,
  type MemoryImportContext,
  type MemoryImportCounts,
  type MemoryImportLesson,
  type MemoryImportPart,
  type MemoryImportSource,
} from "./memory-import.js";
import {
  noteImportAssertion,
  prepareNotePublication,
  projectNotePublication,
  recoverNotePublications,
  settleNotePublication,
  type NoteImportOriginal,
  type NotePublication,
  type NotePassage,
} from "./memory-note-publication.js";
import { REMEMBER_EXCERPT_MAX_BYTES } from "./remember-contract.js";
import { digest } from "./scan-primitives.js";
import { canonical, scopeKey } from "./storage-types.js";

export type NoteImportCoverage = {
  offset: number;
  prefixHash?: string;
  originals?: NoteImportOriginal[];
  inFlight?: {
    end: number;
    prefixHash?: string;
    steps: { learning: MemoryImportLearning; offset: number; passages?: NotePassage[] }[];
    index: number;
    prepared?: { note: NotePublication };
  };
};

function noteTextPrefix(text: string, eof: boolean) {
  const bounded = importTextPrefix(text);
  if (bounded === text && eof) {
    return text;
  }
  let end = 0;
  for (const match of bounded.matchAll(/\r?\n[\t ]*\r?\n/gu)) {
    end = match.index + match[0].length;
  }
  if (!end) {
    const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(text);
    for (const { index, segment } of sentences) {
      const next = index + segment.length;
      if (next > bounded.length || (next === text.length && !eof)) {
        break;
      }
      end = next;
    }
  }
  if (!end && !bounded.trim()) {
    return bounded;
  }
  if (!end) {
    throw new Error(
      "A note passage is too long to import without splitting a paragraph or sentence. This note is unfinished; nothing from that passage was saved.",
    );
  }
  return text.slice(0, end);
}

function noteSplit(text: string, lessons: MemoryImportLesson[]) {
  const boundaries = new Set<number>();
  for (const match of text.matchAll(/\r?\n[\t ]*\r?\n/gu)) {
    boundaries.add(match.index + match[0].length);
  }
  for (const { index, segment } of new Intl.Segmenter(undefined, {
    granularity: "sentence",
  }).segment(text)) {
    boundaries.add(index + segment.length);
  }
  return [...boundaries]
    .filter(
      (at) =>
        at > 0 &&
        at < text.length &&
        text.slice(0, at).trim() &&
        text.slice(at).trim() &&
        lessons.every(({ excerpt }) => {
          const start = text.indexOf(excerpt, Math.max(0, at - excerpt.length + 1));
          return start < 0 || start >= at;
        }),
    )
    .toSorted(
      (left, right) => Math.abs(left - text.length / 2) - Math.abs(right - text.length / 2),
    )[0];
}

export async function prepareMemoryNotes(context: MemoryImportContext) {
  const { api, tool, access, runtime } = context;
  const assertCurrent = () => assertImportCurrent(context);
  const call = <T>(work: () => Promise<T>) =>
    runtime.enqueue(assertCurrent, work, { signal: access.signal });
  const store = api.runtime.state.openKeyedStoreV2<string | PendingImportDates>(
    { namespace: "memory-import-progress", retention: "retained" },
    { assertCurrent },
  );
  const key = (sourcePath: string) =>
    JSON.stringify([runtime.vaultId, access.agentId, scopeKey(access.scope), sourcePath]);
  const inventory = await listMemoryImportPaths(tool, access.signal);
  if (!inventory) {
    throw new Error("The selected memory file inventory is unavailable.");
  }
  const files: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await selectedMemoryFilePage(
      tool.toolBindings?.knowledge_scribe,
      cursor,
      async () => inventory,
    );
    files.push(...page.paths.filter((sourcePath) => inventory.includes(sourcePath)));
    cursor = page.nextCursor;
  } while (cursor);
  assertMemoryImportPathsSelected(tool.toolBindings?.knowledge_scribe, files, inventory);
  const recovered = new Map<string, MemoryImportCounts & { unresolved: boolean }>();
  for (const sourcePath of files) {
    const state = await call(() => store.lookup(key(sourcePath + ":pending-dates")));
    const staged = typeof state === "object" ? state.coverage?.inFlight?.prepared : undefined;
    if (!staged) {
      if (typeof state === "object" && state.coverage) {
        continue;
      }
      const completed = await call(() => store.lookup(key(sourcePath)));
      const source = await resolveMemoryImportFile({ path: sourcePath }, tool, access.signal);
      if (source?.sha256 && completed === source.sha256) {
        continue;
      }
      const dates: PendingImportDates =
        typeof state === "object"
          ? state
          : {
              pendingDates: [],
              settledClaims: [],
              sourceHash: typeof completed === "string" ? completed : source?.sha256,
            };
      if (typeof completed === "string" && completed !== source?.sha256 && !state) {
        await call(() => store.register(key(sourcePath + ":pending-dates"), dates));
      }
      const result = await call(() =>
        recoverNotePublications(context, sourcePath, key(sourcePath), dates),
      );
      if (result.unresolved) {
        recovered.set(sourcePath, result);
      }
      if (result.originals.length || typeof state === "object") {
        if (!result.unresolved && result.originals.length) {
          dates.coverage = { offset: 0, originals: result.originals };
        }
        await call(() => store.register(key(sourcePath + ":pending-dates"), dates));
        recovered.set(sourcePath, result);
      }
      continue;
    }
    const requestId = staged.note.input?.requestId;
    if (!requestId) {
      continue;
    }
    await call(async () => {
      const { receipt } = await runtime.client.call("mutation", access, {
        requestId,
        includeFiles: false,
      });
      if (receipt && receipt.state !== "published") {
        const resumed = await runtime.client.call("resume", access, { requestId });
        if (resumed.state !== "published") {
          throw new Error("The original note publication remains pending.");
        }
      }
    });
  }
  return { inventory, files, store, key, call, recovered };
}

export async function* memoryNoteSources(
  context: MemoryImportContext,
  prepared: Awaited<ReturnType<typeof prepareMemoryNotes>>,
): AsyncGenerator<MemoryImportSource> {
  const { tool, access, runtime } = context;
  const assertCurrent = () => assertImportCurrent(context);
  const { inventory, files, store, key, call } = prepared;
  const covered = new Map<string, string>();
  for (const sourcePath of files) {
    yield {
      read: async (consume) => {
        assertCurrent();
        const recovered = prepared.recovered.get(sourcePath);
        if (recovered?.unresolved) {
          return { complete: false, saved: recovered.saved, alreadyKnown: recovered.alreadyKnown };
        }
        const sourceKey = key(sourcePath);
        const pendingKey = key(sourcePath + ":pending-dates");
        const prior = await call(() => store.lookup(pendingKey));
        const dates: PendingImportDates =
          typeof prior === "object" ? prior : { pendingDates: [], settledClaims: [] };
        const source = await resolveMemoryImportFile(
          { path: sourcePath },
          tool,
          access.signal,
          undefined,
          [],
          undefined,
          dates.coverage?.inFlight?.end ?? dates.coverage?.offset,
        );
        if (!source) {
          if (inventory?.includes(sourcePath)) {
            throw new Error("A selected memory file disappeared before it could be read.");
          }
          return { complete: true, skipped: true };
        }
        const sha256 = source.sha256;
        if (!sha256) {
          throw new Error(
            "The selected memory source cannot be read and verified in this workspace.",
          );
        }
        if (dates.sourceHash && dates.sourceHash !== sha256) {
          const completed = await call(() => store.lookup(sourceKey));
          const flight = dates.coverage?.inFlight;
          const expectedPrefix =
            flight && flight.end !== dates.coverage?.offset
              ? flight.prefixHash
              : (dates.coverage?.prefixHash ??
                (completed === dates.sourceHash ? dates.sourceHash : undefined));
          if (!dates.coverage || !expectedPrefix || source.prefixHash !== expectedPrefix) {
            throw new Error(
              "The memory source changed in previously imported text. Reconcile the original publications before importing this file again; its progress has been preserved.",
            );
          }
        }
        dates.sourceHash = sha256;
        const write = () => store.register(pendingKey, dates);
        const counts: MemoryImportCounts = {
          saved: prepared.recovered.get(sourcePath)?.saved ?? 0,
          alreadyKnown: prepared.recovered.get(sourcePath)?.alreadyKnown ?? 0,
        };
        const settle = async () => {
          const flight = dates.coverage?.inFlight;
          if (!flight) {
            return;
          }
          for (; flight.index < flight.steps.length;) {
            const step = flight.steps[flight.index]!;
            if (!flight.prepared) {
              flight.prepared = {
                note: await prepareNotePublication({
                  runtime,
                  access,
                  path: sourcePath,
                  sourceKey,
                  sha256,
                  dates,
                  learning: step.learning,
                  offset: step.offset,
                  passages: step.passages,
                  supported: dates.pendingDates.flatMap((row) =>
                    !row.settled &&
                    row.number !== undefined &&
                    row.span &&
                    ((row.span[0] <= step.offset &&
                      step.offset + Buffer.byteLength(step.learning.excerpt) <= row.span[1]) ||
                      (step.offset <= row.span[0] &&
                        row.span[1] <= step.offset + Buffer.byteLength(step.learning.excerpt)))
                      ? [row.number]
                      : [],
                  ),
                }),
              };
              const checked = await verifyMemoryImportSource(
                tool,
                { path: sourcePath, sha256 },
                step.learning.excerpt.trim() ? step.learning.excerpt : undefined,
                access.signal,
                undefined,
                flight.end,
              );
              flight.prefixHash = checked.prefixHash;
              await write();
            }
            const requestId = flight.prepared.note.input?.requestId;
            const original = requestId
              ? await runtime.client.call("mutation", access, { requestId, includeFiles: false })
              : undefined;
            if (!original?.receipt) {
              await verifyMemoryImportSource(
                tool,
                { path: sourcePath, sha256 },
                undefined,
                access.signal,
              );
            }
            const result = await settleNotePublication(
              runtime,
              access,
              dates,
              flight.prepared.note,
            );
            counts.saved += result.saved;
            counts.alreadyKnown += result.alreadyKnown;
            if (
              dates.coverage &&
              flight.prepared.note.offset !== undefined &&
              flight.prepared.note.input &&
              flight.prepared.note.learning.items.some((item) => item.pending !== undefined)
            ) {
              (dates.coverage.originals ??= []).push(projectNotePublication(flight.prepared.note));
            }
            flight.index++;
            delete flight.prepared;
            await write();
          }
          if (!flight.steps.length || !flight.prefixHash) {
            const checked = await verifyMemoryImportSource(
              tool,
              { path: sourcePath, sha256: dates.sourceHash },
              undefined,
              access.signal,
              undefined,
              flight.end,
            );
            flight.prefixHash = checked.prefixHash;
          }
          dates.coverage = {
            ...dates.coverage,
            offset: flight.end,
            prefixHash: flight.prefixHash,
          };
          delete dates.coverage.inFlight;
          await write();
        };
        await call(settle);
        await verifyMemoryImportSource(
          tool,
          { path: sourcePath, sha256 },
          undefined,
          access.signal,
        );
        if ((await call(() => store.lookup(sourceKey))) === sha256) {
          covered.set(sourcePath, sha256);
          return { complete: true, skipped: true, ...counts };
        }
        if (!dates.coverage && dates.settledClaims.length) {
          return { complete: false, ...counts };
        }
        const referenceDate = /^(\d{4}-\d{2}-\d{2})(?:-[a-z0-9]+)*\.md$/u.exec(
          path.basename(sourcePath),
        )?.[1];
        type NoteCandidate = {
          lessons: MemoryImportLesson[];
          text: string;
          offset: number;
          end: number;
          pending?: number;
        };
        const planPart = ({ lessons, text, offset, pending }: NoteCandidate) => {
          const retained = dates.coverage?.originals ?? [];
          const unsavedLessons = lessons.filter((lesson) => {
            const start = offset + Buffer.byteLength(text.slice(0, text.indexOf(lesson.excerpt)));
            const excerptEnd = start + Buffer.byteLength(lesson.excerpt);
            const row =
              pending === undefined
                ? undefined
                : dates.pendingDates.find((candidate) => candidate.number === pending);
            const { excerpt: _excerpt, ...proposalItem } = lesson;
            const corrected =
              pending === undefined
                ? undefined
                : correctImportDates(
                    dates,
                    { excerpt: lesson.excerpt, items: [{ ...proposalItem, pending }] },
                    row &&
                      !row.settled &&
                      row.span &&
                      ((row.span[0] <= start && excerptEnd <= row.span[1]) ||
                        (start <= row.span[0] && row.span[1] <= excerptEnd))
                      ? [pending]
                      : [],
                  );
            if (corrected && !corrected.items.length) {
              counts.alreadyKnown += corrected.alreadyKnown.length;
              return false;
            }
            const assertionItem = corrected?.items[0] ?? lesson;
            const proposal = row && !row.settled ? row.proposal : undefined;
            const proposalHash = proposal && digest(canonical(proposal));
            const rejectedBy = proposalHash
              ? retained.filter(
                  (original) =>
                    original.rejected.filter(
                      (item) =>
                        item.proposal === proposalHash &&
                        item.span[0] <= start &&
                        excerptEnd <= item.span[1],
                    ).length === 1,
                )
              : [];
            const candidates = retained.flatMap((original) =>
              original.claims.filter(
                (item) =>
                  start < item.span[1] &&
                  excerptEnd > item.span[0] &&
                  !(
                    rejectedBy.length === 1 &&
                    rejectedBy[0] === original &&
                    item.kind !== assertionItem.kind
                  ),
              ),
            );
            const assertion = noteImportAssertion(assertionItem);
            const matches = new Set(
              candidates
                .filter((item) => item.assertion === assertion)
                .map((item) => item.identity),
            );
            if (candidates.length && matches.size !== 1) {
              throw new Error(
                "This lesson overlaps an original imported claim whose wording or identity changed. Reconcile that publication before continuing; the original claim has not been recreated.",
              );
            }
            if (matches.size && !prepared.recovered.has(sourcePath)) {
              counts.alreadyKnown++;
            }
            return !matches.size;
          });
          const passages = unsavedLessons.map(({ excerpt }) => ({
            start: text.indexOf(excerpt),
            end: text.indexOf(excerpt) + excerpt.length,
            offset: offset + Buffer.byteLength(text.slice(0, text.indexOf(excerpt))),
            ...(pending !== undefined && { supported: [pending] }),
          }));
          const items = unsavedLessons.map(({ excerpt: _excerpt, ...item }) =>
            pending === undefined ? item : Object.assign(item, { pending }),
          );
          return { learning: { excerpt: text, items }, offset, passages };
        };
        const publish = async (parts: NoteCandidate[]) => {
          const steps = parts.map(planPart);
          const end = parts.at(-1)!.end;
          await call(async () => {
            dates.coverage = {
              ...dates.coverage,
              offset: dates.coverage?.offset ?? 0,
              inFlight: { end, steps, index: 0 },
            };
            await write();
            await settle();
          });
          const result = { ...counts };
          counts.saved = 0;
          counts.alreadyKnown = 0;
          return result;
        };
        const notePart = (
          text: string,
          offset: number,
          end: number,
        ): MemoryImportPart<NoteCandidate> => ({
          input: { text, ...(referenceDate && { referenceDate }) },
          bind: (lessons) => ({ lessons, text, offset, end }),
          split: (_reason, lessons) => {
            const at = noteSplit(text, lessons);
            if (at === undefined) {
              return undefined;
            }
            const boundary = offset + Buffer.byteLength(text.slice(0, at));
            return [
              notePart(text.slice(0, at), offset, boundary),
              notePart(text.slice(at), boundary, end),
            ];
          },
        });
        const corrections = async () => {
          const pending = dates.pendingDates.filter((row) => !row.settled);
          for (const row of pending) {
            if (row.settled || row.number === undefined || !row.proposal) {
              continue;
            }
            let text = row.excerptKey ? dates.excerpts?.[row.excerptKey] : undefined;
            let offset = row.span?.[0];
            if (row.span) {
              const size = row.span[1] - row.span[0];
              if (size > REMEMBER_EXCERPT_MAX_BYTES) {
                continue;
              }
              const read = await resolveMemoryImportFile(
                { path: sourcePath },
                tool,
                access.signal,
                undefined,
                [],
                { offset: row.span[0], maxBytes: size },
              );
              if (!read?.page || read.sha256 !== sha256 || read.page.nextOffset !== row.span[1]) {
                throw new Error("A pending proposal's original source passage changed.");
              }
              text = read.page.text;
            }
            if (!text || importTextPrefix(text) !== text) {
              continue;
            }
            if (offset === undefined) {
              const checked = await verifyMemoryImportSource(
                tool,
                { path: sourcePath, sha256 },
                text,
                access.signal,
              );
              offset = checked.offset;
              if (offset === undefined) {
                continue;
              }
            }
            const start = offset;
            const end = dates.coverage?.offset ?? 0;
            await consume({
              input: {
                text,
                ...(referenceDate && { referenceDate }),
                proposal: { text: row.proposal.text, kind: row.proposal.kind },
              },
              bind: (lessons) => ({
                lessons,
                text: text!,
                offset: start,
                end,
                pending: row.number,
              }),
              publish,
            });
          }
        };
        await corrections();
        if (dates.pendingDates.some((row) => !row.settled && !row.proposal)) {
          return { complete: false, ...counts };
        }
        let offset = dates.coverage?.offset ?? 0;
        while (true) {
          assertCurrent();
          const read = await resolveMemoryImportFile(
            { path: sourcePath },
            tool,
            access.signal,
            undefined,
            [],
            { offset, maxBytes: MEMORY_IMPORT_TEXT_BYTES * 2 },
          );
          if (!read?.page || read.sha256 !== sha256 || offset > read.page.size) {
            throw new Error("The selected memory file changed during import.");
          }
          const text = noteTextPrefix(read.page.text, read.page.nextOffset === read.page.size);
          const end = offset + Buffer.byteLength(text);
          if (end <= offset && offset < read.page.size) {
            throw new Error("The selected memory source made no reading progress.");
          }
          if (text.length) {
            await consume({ ...notePart(text, offset, end), publish });
          }
          offset = end;
          if (offset === read.page.size) {
            break;
          }
        }
        await corrections();
        if (pendingImportDates(sourcePath, dates).length) {
          return { complete: false, ...counts };
        }
        await verifyMemoryImportSource(
          tool,
          { path: sourcePath, sha256 },
          undefined,
          access.signal,
        );
        await call(async () => {
          if (dates.coverage?.inFlight) {
            throw new Error("An import publication is still pending.");
          }
          await store.register(sourceKey, sha256);
        });
        covered.set(sourcePath, sha256);
        return { complete: true, ...counts };
      },
    };
  }
  for (const [sourcePath, sha256] of covered) {
    await verifyMemoryImportSource(tool, { path: sourcePath, sha256 }, undefined, access.signal);
    if ((await call(() => store.lookup(key(sourcePath)))) !== sha256) {
      throw new Error("A source checkpoint changed before the import finished.");
    }
  }
  const finalInventory = await listMemoryImportPaths(tool, access.signal);
  if (canonical(inventory?.toSorted()) !== canonical(finalInventory?.toSorted())) {
    throw new Error("The selected memory files changed before the import finished.");
  }
}
