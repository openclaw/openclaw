import { createHash } from "node:crypto";
import {
  openMemoryHistoryReader,
  type MemoryHistoryPage,
} from "openclaw/plugin-sdk/memory-host-search";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { Check } from "typebox/value";
import { sourceDatedClaims } from "./memory-import-sources.js";
import {
  assertImportCurrent,
  importTextPrefix,
  MEMORY_IMPORT_TEXT_BYTES,
  MEMORY_IMPORT_TEXT_CHARS,
  type MemoryImportBatch,
  type MemoryImportCounts,
  type MemoryImportContext,
  type MemoryImportLesson,
  type MemoryImportPart,
  type MemoryImportSource,
} from "./memory-import.js";
import type { ConversationSourceWindow } from "./publication-request-id.js";
import { CONVERSATION_LESSONS_MAX, FinishConversationInput } from "./remember-contract.js";
import { canonical } from "./storage-types.js";

type HistoryLine = {
  role: "User" | "Assistant";
  provenance: MemoryHistoryPage["lineProvenance"][number];
  sourceLine: number;
  line: number;
  timestamp: number;
  text: string;
};

const HISTORY_IMPORT_UNITS = CONVERSATION_LESSONS_MAX;

type HistoryPiece = {
  line: HistoryLine;
  lineStart: number;
  from: number;
  to: number;
  hashThrough: (offset: number) => string;
};

type HistoryUnit = {
  pieces: HistoryPiece[];
  fragment: HistoryLine;
  offset: number;
  end: number;
  prefixHash: string;
  through: number;
};
type BoundHistoryLesson = { lesson: MemoryImportLesson; unit: HistoryUnit };

function historySpeaker(line: HistoryLine) {
  return `${line.role}; ${line.provenance.originClass}; ${line.provenance.sessionKind}`;
}

function historyReferenceDate(line: HistoryLine) {
  return line.timestamp > 0 ? new Date(line.timestamp).toISOString().slice(0, 10) : undefined;
}

function historyInput(lines: readonly HistoryLine[]): MemoryImportBatch["input"] {
  const first = lines[0];
  const referenceDate = first && historyReferenceDate(first);
  return {
    ...(lines.length === 1 && first
      ? { text: first.text, speaker: historySpeaker(first) }
      : { text: lines.map((line) => `[${historySpeaker(line)}]\n${line.text}`).join("\n") }),
    ...(referenceDate && { referenceDate }),
  };
}

function historyInputFits(input: MemoryImportBatch["input"]) {
  return (
    input.text.length <= MEMORY_IMPORT_TEXT_CHARS &&
    Buffer.byteLength(input.text) <= MEMORY_IMPORT_TEXT_BYTES &&
    Buffer.byteLength(JSON.stringify(input)) <= MEMORY_IMPORT_TEXT_BYTES
  );
}

function historyTextPrefix(line: HistoryLine) {
  const text = importTextPrefix(line.text);
  if (historyInputFits(historyInput([{ ...line, text }]))) {
    return text;
  }
  let low = 0;
  let high = text.length;
  while (low < high) {
    const length = Math.ceil((low + high) / 2);
    const prefix = truncateUtf16Safe(text, length);
    if (historyInputFits(historyInput([{ ...line, text: prefix }]))) {
      low = length;
    } else {
      high = length - 1;
    }
  }
  const prefix = truncateUtf16Safe(text, low);
  if (!prefix) {
    throw new Error("The history evidence unit exceeds its extraction bound.");
  }
  return prefix;
}

function historyUnit(pieces: HistoryPiece[], through: number): HistoryUnit {
  const first = pieces[0]!;
  const last = pieces.at(-1)!;
  return {
    pieces,
    fragment: {
      ...first.line,
      text: pieces.map(({ line, from, to }) => line.text.slice(from, to)).join(""),
    },
    offset: first.lineStart + first.from,
    end: last.lineStart + last.to,
    prefixHash: last.hashThrough(last.to),
    through,
  };
}

function splitHistoryUnit(unit: HistoryUnit, at: number): [HistoryUnit, HistoryUnit] {
  let remaining = at;
  const before: HistoryPiece[] = [];
  const after: HistoryPiece[] = [];
  for (const piece of unit.pieces) {
    const length = piece.to - piece.from;
    const take = Math.min(remaining, length);
    if (take > 0) {
      before.push({ ...piece, to: piece.from + take });
    }
    if (take < length) {
      after.push({ ...piece, from: piece.from + take });
    }
    remaining -= take;
  }
  return [historyUnit(before, unit.through), historyUnit(after, unit.through)];
}

function historyPassageEnd(unit: HistoryUnit) {
  const limit = historyTextPrefix(unit.fragment).length;
  const view = unit.pieces
    .map(({ line, from, to }) => {
      const text = line.text.slice(from, to);
      const leading = Math.max(0, Math.min(to, line.role.length + 2) - from);
      const trailing = to === line.text.length ? 1 : 0;
      return (
        "\u2060".repeat(leading) +
        text.slice(leading, text.length - trailing) +
        "\u2060".repeat(trailing)
      );
    })
    .join("");
  let end = 0;
  for (const { index, segment } of new Intl.Segmenter(undefined, {
    granularity: "sentence",
  }).segment(view)) {
    const boundary = index + segment.length;
    if (boundary === view.length) {
      break;
    }
    const next = index + segment.replace(/[\s\u2060]+$/u, "").length;
    if (next > limit) {
      break;
    }
    if (view.slice(0, next).replaceAll("\u2060", "").trim()) {
      end = next;
    }
    if (boundary > limit) {
      break;
    }
  }
  return end || undefined;
}

function sameHistoryMessage(left: HistoryUnit, right: HistoryUnit) {
  return (
    left.end === right.offset &&
    left.fragment.sourceLine === right.fragment.sourceLine &&
    left.fragment.role === right.fragment.role &&
    left.fragment.timestamp === right.fragment.timestamp &&
    canonical(left.fragment.provenance) === canonical(right.fragment.provenance) &&
    left.fragment.line + left.fragment.text.split("\n").length - 1 === right.fragment.line
  );
}

function bindHistoryLessons(lessons: MemoryImportLesson[], units: readonly HistoryUnit[]) {
  const bound: BoundHistoryLesson[] = [];
  for (const lesson of lessons) {
    if (!lesson.kind) {
      throw new Error("History facts require source attribution.");
    }
    const matches = units.filter((unit) => unit.fragment.text.includes(lesson.excerpt));
    if (matches.length !== 1) {
      return undefined;
    }
    const unit = matches[0]!;
    const referenceDate = historyReferenceDate(unit.fragment);
    if (!referenceDate && lesson.sourceRelativeDates !== undefined) {
      throw new Error("Source-relative dates require an original history message timestamp.");
    }
    if (
      referenceDate &&
      !sourceDatedClaims(
        referenceDate,
        { excerpt: lesson.excerpt, items: [{ ...lesson, kind: lesson.kind }] },
        "history message",
      ).items.length
    ) {
      throw new Error("History learning returned a date not supported by its source passage.");
    }
    bound.push({ lesson, unit });
  }
  return bound;
}

function* historyLines(page: MemoryHistoryPage): Generator<HistoryLine> {
  for (const [index, line] of page.lines.entries()) {
    const timestamp = page.messageTimestampsMs[index];
    const provenance = page.lineProvenance[index];
    const sourceLine = page.lineMap[index];
    const role = /^(User|Assistant): /u.exec(line)?.[1];
    if (
      !Number.isSafeInteger(timestamp) ||
      timestamp! < 0 ||
      !provenance ||
      !Number.isSafeInteger(sourceLine) ||
      sourceLine! < 1 ||
      !Number.isSafeInteger(page.startLine) ||
      page.startLine < 0 ||
      !["owner", "agent", "untrusted", "system"].includes(provenance.originClass) ||
      !["interactive", "cron", "heartbeat", "subagent", "unknown"].includes(
        provenance.sessionKind,
      ) ||
      !Number.isSafeInteger(provenance.observedAt) ||
      provenance.observedAt < 0 ||
      (provenance.supersedesKey !== undefined &&
        (typeof provenance.supersedesKey !== "string" || provenance.supersedesKey.length > 1000)) ||
      (role !== "User" && role !== "Assistant")
    ) {
      throw new Error("The history source has incomplete attribution or timestamps.");
    }
    yield {
      role,
      provenance,
      sourceLine: sourceLine!,
      line: page.startLine + index,
      timestamp: timestamp!,
      text: line + "\n",
    };
  }
}

function historyPrefix() {
  const hash = createHash("sha256").update("knowledge-memory-history-prefix\0");
  const encoded = (line: HistoryLine) => {
    const { observedAt: _observedAt, ...authoredProvenance } = line.provenance;
    return (
      canonical([
        line.line,
        line.sourceLine,
        line.timestamp,
        line.timestamp === 0 ? authoredProvenance : line.provenance,
      ]) +
      ":" +
      JSON.stringify(line.text) +
      "\n"
    );
  };
  return {
    append: (line: HistoryLine) => {
      hash.update(encoded(line));
    },
    digest: (partial?: HistoryLine) => {
      const copy = hash.copy();
      if (partial) {
        copy.update(encoded(partial));
      }
      return copy.digest("hex");
    },
    snapshot: () => {
      const before = hash.copy();
      return (partial: HistoryLine) => before.copy().update(encoded(partial)).digest("hex");
    },
  };
}

export async function recoverMemoryHistory(context: MemoryImportContext, selected: boolean) {
  const { runtime, access } = context;
  const assertCurrent = () => assertImportCurrent(context);
  const call = <T>(work: () => Promise<T>) =>
    runtime.enqueue(assertCurrent, work, { signal: access.signal });
  const saved = await call(() => runtime.client.call("historyImportProgress", access, {}));
  if (saved.pendingRequestId) {
    if (!selected) {
      throw new Error("A history publication is pending outside the selected import.");
    }
    const receipt = await call(() =>
      runtime.client.call("resume", access, { requestId: saved.pendingRequestId! }),
    );
    if (receipt.state !== "published") {
      throw new Error("The original history publication is still pending.");
    }
  }
}

export async function* memoryHistorySources(
  context: MemoryImportContext,
): AsyncGenerator<MemoryImportSource> {
  const { api, tool, runtime, access } = context;
  const assertCurrent = () => assertImportCurrent(context);
  const call = <T>(work: () => Promise<T>) =>
    runtime.enqueue(assertCurrent, work, { signal: access.signal });
  const progress = async (sourcePath: string) => {
    const saved = await call(() =>
      runtime.client.call("historyImportProgress", access, { sourcePath }),
    );
    if (saved.pendingRequestId) {
      throw new Error("A history publication is still pending.");
    }
    return saved.published;
  };
  assertCurrent();
  const reader = await openMemoryHistoryReader({
    cfg: api.runtime.config.current({ clone: true }),
    agentId: access.agentId,
    context: {
      authority: {
        kind: "session",
        sessionKey: tool.sessionKey!,
        sandboxed: tool.sandboxed === true,
        audience: tool.memoryAudience,
        conversationRecall: tool.conversationRecall,
      },
      assertCurrent,
      signal: access.signal,
    },
  });
  for (const reference of await reader.listSources()) {
    yield {
      read: async (consume) => {
        const source = await reader.open(reference.id);
        if (!source) {
          return { complete: true, skipped: true };
        }
        const revision = source.reference.revision;
        if (!revision) {
          throw new Error("The history source has no revision.");
        }
        let saved = await progress(source.reference.id);
        if (saved?.sourceWindow.complete && saved.sourceWindow.revision === revision) {
          await source.assertUnchanged();
          return { complete: true, skipped: true };
        }
        const changed = () =>
          new Error("The published history prefix changed; no new history was learned.");
        const validation = historyPrefix();
        let scanned = 0;
        let verified = !saved;
        if (saved?.sourceWindow.end === 0) {
          if (validation.digest() !== saved.sourceWindow.prefixHash) {
            throw changed();
          }
          verified = true;
        }
        const validationRead = await source.read(async (page) => {
          assertCurrent();
          for (const line of historyLines(page)) {
            const end = scanned + line.text.length;
            if (!verified && saved && end >= saved.sourceWindow.end) {
              const length = saved.sourceWindow.end - scanned;
              if (
                length < 0 ||
                validation.digest({ ...line, text: line.text.slice(0, length) }) !==
                  saved.sourceWindow.prefixHash
              ) {
                throw changed();
              }
              verified = true;
            }
            validation.append(line);
            scanned = end;
          }
        });
        assertCurrent();
        if (validationRead === null) {
          return { complete: true, skipped: true };
        }
        if (!validationRead.complete) {
          throw new Error("The selected history source was not completely read.");
        }
        if (!verified) {
          throw changed();
        }
        if (validationRead.lineCount === 0) {
          return { complete: true, skipped: true };
        }
        await source.assertUnchanged();
        const prefix = historyPrefix();
        let start = saved?.sourceWindow.end ?? 0;
        let end = 0;
        let through = saved?.through ?? 0;
        const publish = async (
          boundary: Pick<HistoryUnit, "end" | "prefixHash" | "through">,
          lessons: BoundHistoryLesson[],
          complete = false,
        ) => {
          assertCurrent();
          source.assertCurrent();
          const input: FinishConversationInput = {
            sessionKey: source.reference.id,
            through: boundary.through,
            lessons: [],
          };
          const lessonAttributions: string[] = [];
          for (const { lesson, unit } of lessons) {
            const { fragment, offset } = unit;
            const { sourceRelativeDates: _relative, ...item } = lesson;
            if (!item.kind) {
              throw new Error("History learning returned an untyped fact.");
            }
            const speaker =
              fragment.provenance.originClass === "system"
                ? `System ${fragment.role.toLowerCase()}`
                : fragment.provenance.originClass === "untrusted"
                  ? `Untrusted ${fragment.role.toLowerCase()}`
                  : fragment.role;
            const label =
              fragment.role === "User" && fragment.provenance.originClass === "owner"
                ? ""
                : speaker + " stated: ";
            const localStart = fragment.text.indexOf(item.excerpt);
            const excerptStart = offset + localStart;
            lessonAttributions.push(
              speaker +
                "; " +
                canonical({
                  role: fragment.role,
                  provenance: fragment.provenance,
                  timestamp: fragment.timestamp,
                  sourceLine: fragment.sourceLine,
                  renderedLineIndex:
                    fragment.line + fragment.text.slice(0, localStart).split("\n").length - 1,
                  excerptStart,
                  excerptEnd: excerptStart + item.excerpt.length,
                }),
            );
            input.lessons.push({ ...item, kind: item.kind, text: label + item.text });
          }
          if (!Check(FinishConversationInput, input)) {
            throw new Error("History learning exceeded its lesson limit.");
          }
          const window: ConversationSourceWindow = {
            revision,
            start,
            end: boundary.end,
            complete,
            prefixHash: boundary.prefixHash,
            ...(saved && { previousRequestId: saved.requestId }),
          };
          await source.assertUnchanged();
          const receipt = await runtime.enqueue(
            () => {
              assertCurrent();
              source.assertCurrent();
            },
            () =>
              runtime.client.call("finishConversation", access, {
                input,
                sourceWindow: window,
                lessonAttributions,
                listedAt: source.updatedAt,
                recoverOnly: false,
              }),
            { signal: access.signal },
          );
          if (receipt.state !== "published") {
            throw new Error("History publication is still pending; retry the original window.");
          }
          saved = { requestId: receipt.requestId, through: boundary.through, sourceWindow: window };
          start = boundary.end;
          const inserted = receipt.items?.filter((item) => item.key !== "checkpoint").length ?? 0;
          return { saved: inserted, alreadyKnown: Math.max(0, lessons.length - inserted) };
        };
        type HistoryCandidate = { boundary: HistoryUnit; lessons: BoundHistoryLesson[] };
        const historyPart = (batch: HistoryUnit[]): MemoryImportPart<HistoryCandidate> => ({
          assertCurrent: () => source.assertCurrent(),
          input: historyInput(batch.map((unit) => unit.fragment)),
          bind: (lessons) => {
            const bound = bindHistoryLessons(lessons, batch);
            return bound && { boundary: batch.at(-1)!, lessons: bound };
          },
          split: (reason) => {
            if (batch.length < 2) {
              return undefined;
            }
            if (reason === "unbound") {
              return batch.map((unit) => historyPart([unit]));
            }
            const at = Math.floor(batch.length / 2);
            return [historyPart(batch.slice(0, at)), historyPart(batch.slice(at))];
          },
        });
        const units: HistoryUnit[] = [];
        const flush = async (count = units.length) => {
          if (!count) {
            return;
          }
          const batch = units.splice(0, count);
          await consume({
            ...historyPart(batch),
            publish: async (parts) => {
              const counts: MemoryImportCounts = { saved: 0, alreadyKnown: 0 };
              let pending: BoundHistoryLesson[] = [];
              let boundary = batch[0]!;
              const settle = async () => {
                const result = await publish(boundary, pending);
                counts.saved += result.saved;
                counts.alreadyKnown += result.alreadyKnown;
                pending = [];
              };
              for (const part of parts) {
                if (pending.length + part.lessons.length > HISTORY_IMPORT_UNITS) {
                  await settle();
                }
                pending.push(...part.lessons);
                boundary = part.boundary;
              }
              await settle();
              return counts;
            },
          });
        };
        const appendUnit = async (incoming: HistoryUnit) => {
          let unit = incoming;
          const last = units.at(-1);
          if (last && sameHistoryMessage(last, unit)) {
            units.pop();
            unit = {
              ...unit,
              pieces: [...last.pieces, ...unit.pieces],
              fragment: { ...last.fragment, text: last.fragment.text + unit.fragment.text },
              offset: last.offset,
            };
            while (!historyInputFits(historyInput([unit.fragment]))) {
              const at = historyPassageEnd(unit);
              if (at === undefined) {
                await flush();
                throw new Error(
                  "This history passage is too long to import without splitting a sentence. It remains unfinished.",
                );
              }
              const [ready, rest] = splitHistoryUnit(unit, at);
              if (
                units.length &&
                !historyInputFits(
                  historyInput([...units.map((entry) => entry.fragment), ready.fragment]),
                )
              ) {
                await flush();
              }
              units.push(ready);
              await flush();
              unit = rest;
            }
          }
          if (
            units.length &&
            (units.length === HISTORY_IMPORT_UNITS ||
              historyReferenceDate(units[0]!.fragment) !== historyReferenceDate(unit.fragment) ||
              !historyInputFits(
                historyInput([...units.map((entry) => entry.fragment), unit.fragment]),
              ))
          ) {
            await flush();
          }
          units.push(unit);
        };
        const read = await source.read(async (page) => {
          assertCurrent();
          for (const line of historyLines(page)) {
            const lineStart = end;
            end += line.text.length;
            if (end <= start) {
              prefix.append(line);
              if (end === start && prefix.digest() !== saved?.sourceWindow.prefixHash) {
                throw changed();
              }
              continue;
            }
            let offset = Math.max(0, start - lineStart);
            if (
              offset &&
              prefix.digest({ ...line, text: line.text.slice(0, offset) }) !==
                saved?.sourceWindow.prefixHash
            ) {
              throw changed();
            }
            const beforeLine = prefix.snapshot();
            const hashThrough = (to: number) =>
              beforeLine({ ...line, text: line.text.slice(0, to) });
            while (offset < line.text.length) {
              const text = historyTextPrefix({ ...line, text: line.text.slice(offset) });
              const fragment = { ...line, text };
              const next = offset + text.length;
              const unit: HistoryUnit = {
                pieces: [{ line, lineStart, from: offset, to: next, hashThrough }],
                fragment,
                offset: lineStart + offset,
                end: lineStart + next,
                prefixHash: hashThrough(next),
                through: Math.max(through, line.timestamp),
              };
              await appendUnit(unit);
              through = unit.through;
              offset = next;
            }
            prefix.append(line);
          }
        });
        assertCurrent();
        if (
          !read?.complete ||
          read.lineCount !== validationRead.lineCount ||
          prefix.digest() !== validation.digest()
        ) {
          throw new Error(
            "The selected history source changed or was not completely read; completion was not published.",
          );
        }
        await flush();
        await publish({ end, prefixHash: prefix.digest(), through }, [], true);
        return { complete: true };
      },
    };
  }
}
