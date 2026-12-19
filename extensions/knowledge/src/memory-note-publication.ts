import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { Check } from "typebox/value";
import type { VaultAccess } from "./access.js";
import {
  MemoryImportProgressInput,
  type MemoryImportLearning,
} from "./memory-import-progress-contract.js";
import {
  correctImportDates,
  dailyNoteClaims,
  reconcileImportDates,
  type PendingImportDates,
  type ResolvedImportLearning,
  verifyMemoryImportSource,
} from "./memory-import-sources.js";
import { assertImportCurrent, type MemoryImportContext } from "./memory-import.js";
import { publicationRequestId } from "./publication-request-id.js";
import { RememberInput, REMEMBER_ATTRIBUTION_MAX_CHARS } from "./remember-contract.js";
import { digest } from "./scan-primitives.js";
import { canonical } from "./storage-types.js";
import type { StoreRuntime } from "./store-runtime.js";

export type NotePassage = { start: number; end: number; offset: number; supported?: number[] };

export type NotePublication = {
  passages?: NotePassage[];
  learning: ResolvedImportLearning;
  accepted: number[];
  known: string[];
  offset?: number;
  input?: RememberInput;
};

export type NoteImportOriginal = {
  requestId: string;
  claims: {
    span: [number, number];
    kind: ResolvedImportLearning["items"][number]["kind"];
    assertion: string;
    identity: string;
  }[];
  rejected: { span: [number, number]; proposal: string }[];
};

export function noteImportAssertion(item: MemoryImportLearning["items"][number]) {
  return digest(
    canonical([
      item.kind,
      item.text,
      item.occurred_at,
      item.due_at,
      item.valid_from,
      item.expires_at,
    ]),
  );
}

export function projectNotePublication(staged: NotePublication): NoteImportOriginal {
  const input = staged.input;
  const offset = staged.offset;
  if (!input?.requestId || offset === undefined) {
    throw new Error("The original publication needs its request and source position.");
  }
  return {
    requestId: input.requestId,
    claims: input.items.map<NoteImportOriginal["claims"][number]>((item) => {
      const at = input.excerpt.indexOf(item.text);
      const start = offset + (at < 0 ? 0 : Buffer.byteLength(input.excerpt.slice(0, at)));
      return {
        span: [start, start + Buffer.byteLength(at < 0 ? input.excerpt : item.text)],
        kind: item.kind,
        assertion: noteImportAssertion(item),
        identity: digest(canonical(item)),
      };
    }),
    rejected: staged.learning.items.flatMap<NoteImportOriginal["rejected"][number]>(
      (item, index) => {
        if (staged.accepted.includes(index)) {
          return [];
        }
        const passage = staged.passages?.[index];
        const start = passage?.offset ?? offset;
        const excerpt = passage
          ? staged.learning.excerpt.slice(passage.start, passage.end)
          : staged.learning.excerpt;
        return [
          {
            span: [start, start + Buffer.byteLength(excerpt)],
            proposal: digest(canonical(item)),
          },
        ];
      },
    ),
  };
}

export async function prepareNotePublication(params: {
  runtime: StoreRuntime;
  access: VaultAccess;
  path: string;
  sourceKey: string;
  sha256?: string;
  dates: PendingImportDates;
  learning: MemoryImportLearning;
  offset?: number;
  supported?: number[];
  passages?: NotePassage[];
}): Promise<NotePublication> {
  const { runtime, access, path, sourceKey, sha256, dates, learning, offset, supported, passages } =
    params;
  const parts = passages
    ? learning.items.map((item, index) => {
        const passage = passages[index]!;
        return {
          learning: { excerpt: learning.excerpt.slice(passage.start, passage.end), items: [item] },
          ...passage,
        };
      })
    : [{ learning, offset, supported }];
  const staged: NotePublication = {
    learning: { excerpt: learning.excerpt, items: [] },
    accepted: [],
    known: [],
    ...(offset !== undefined && { offset }),
    ...(passages && { passages: [] }),
  };
  const checked: ResolvedImportLearning = { excerpt: learning.excerpt, items: [] };
  for (const part of parts) {
    const corrected = correctImportDates(dates, part.learning, part.supported);
    const accepted = dailyNoteClaims(path, corrected);
    staged.known.push(...corrected.alreadyKnown);
    for (const item of corrected.items) {
      if (accepted.items.includes(item)) {
        staged.accepted.push(staged.learning.items.length);
        checked.items.push(item);
      }
      staged.learning.items.push(item);
      if (staged.passages && "start" in part) {
        staged.passages.push({ start: part.start, end: part.end, offset: part.offset });
      }
    }
  }
  if (checked.items.length) {
    const publication = {
      excerpt: checked.excerpt,
      items: checked.items.map(
        ({ sourceRelativeDates: _relative, pending: _pending, ...item }) => item,
      ),
    };
    let requestId = publicationRequestId(
      canonical(["memory-import", sourceKey, sha256, publication]),
    );
    const legacyRequestId = publicationRequestId(
      canonical(["memory-import", sourceKey, undefined, publication]),
    );
    if (legacyRequestId !== requestId) {
      const legacy = await runtime.client.call("mutation", access, {
        requestId: legacyRequestId,
        includeFiles: false,
      });
      if (legacy.receipt) {
        requestId = legacyRequestId;
      }
    }
    staged.input = {
      ...publication,
      attribution: Check(RememberInput.properties.attribution, path)
        ? path
        : `${truncateUtf16Safe(path, REMEMBER_ATTRIBUTION_MAX_CHARS - 1)}…`,
      requestId,
    };
  }
  return staged;
}

export async function settleNotePublication(
  runtime: StoreRuntime,
  access: VaultAccess,
  dates: PendingImportDates,
  staged: NotePublication,
) {
  const settled = new Set(dates.settledClaims);
  const saved = staged.input
    ? await runtime.client.call("remember", access, { value: staged.input })
    : undefined;
  if (
    saved &&
    (saved.items.length !== staged.accepted.length ||
      (saved.receipt && saved.receipt.state !== "published"))
  ) {
    throw new Error(
      "Knowledge has not confirmed every imported item. Resume its original publication; coverage has not advanced.",
    );
  }
  const inserted =
    saved?.items.filter((item) => item.status === "inserted" && !settled.has(item.id)).length ?? 0;
  const resolveSubject = async (query: string) => {
    const found = await runtime.client.call("lookup", access, { query, kind: "page", limit: 10 });
    return found.outcome === "found" ? found.hits[0]!.record.id : query;
  };
  if (staged.passages) {
    for (const [index, item] of staged.learning.items.entries()) {
      const passage = staged.passages[index]!;
      const resultIndex = staged.accepted.indexOf(index);
      await reconcileImportDates(
        dates,
        { excerpt: staged.learning.excerpt.slice(passage.start, passage.end), items: [item] },
        resultIndex < 0 ? [] : [item],
        resultIndex < 0 ? [] : [saved!.items[resultIndex]!],
        settled,
        resolveSubject,
        passage.offset,
      );
    }
  } else {
    await reconcileImportDates(
      dates,
      staged.learning,
      staged.accepted.map((index) => staged.learning.items[index]!),
      saved?.items ?? [],
      settled,
      resolveSubject,
      staged.offset,
    );
  }
  dates.settledClaims = [...settled];
  return {
    saved: inserted,
    alreadyKnown: (saved?.items.length ?? 0) - inserted + staged.known.length,
  };
}

export async function recoverNotePublications(
  context: MemoryImportContext,
  sourcePath: string,
  sourceKey: string,
  dates: PendingImportDates,
) {
  const { api, runtime, access, tool } = context;
  type Activity = { sessionKey: string; sessionId: string; toolCallId?: string };
  const readHistory = async (activity: Activity, cursor?: string) => {
    assertImportCurrent(context);
    const history = await api.runtime.gateway.request("chat.history", {
      sessionKey: activity.sessionKey,
      limit: 200,
      maxBytes: 256 * 1024,
      maxChars: 64 * 1024,
      cursor,
    });
    assertImportCurrent(context);
    return history;
  };
  const scanHistory = async (
    activity: Activity,
    firstPage: unknown,
    visit: (call: Record<string, unknown>) => Promise<void>,
  ) => {
    const seenCursors = new Set<string>();
    let history = firstPage;
    for (;;) {
      assertImportCurrent(context);
      if (
        !isRecord(history) ||
        history.sessionId !== activity.sessionId ||
        !Array.isArray(history.messages) ||
        history.windowReset === true ||
        (history.hasMore !== undefined && typeof history.hasMore !== "boolean")
      ) {
        return false;
      }
      for (const message of history.messages) {
        if (!isRecord(message)) {
          return false;
        }
        const metadata = message["__openclaw"];
        if (
          isRecord(metadata) &&
          metadata.truncated === true &&
          metadata.reason !== "display-cap"
        ) {
          return false;
        }
        if (message.role !== "assistant" || !Array.isArray(message.content)) {
          continue;
        }
        for (const part of message.content) {
          if (isRecord(part) && part.type === "toolCall") {
            await visit(part);
          }
        }
      }
      if (history.olderCursor === undefined) {
        return history.hasMore !== true && history.nextOffset === undefined;
      }
      if (
        typeof history.olderCursor !== "string" ||
        !history.olderCursor ||
        seenCursors.has(history.olderCursor)
      ) {
        return false;
      }
      seenCursors.add(history.olderCursor);
      history = await readHistory(activity, history.olderCursor);
    }
  };
  const originals: NoteImportOriginal[] = [];
  const unresolvedPublications = new Set<string>();
  const unresolved = new Set(dates.settledClaims);
  const counts = { saved: 0, alreadyKnown: 0 };
  let before: number | undefined;
  do {
    assertImportCurrent(context);
    const page = await runtime.client.call("noteImportPublications", access, {
      path: sourcePath,
      sourceHash: dates.sourceHash,
      before,
    });
    const pendingProposal = dates.pendingDates.some((row) => !row.settled);
    const recoveries = page.publications.map((publication) => ({
      publication,
      activity:
        publication.activity ??
        (publication.duplicateOnly && tool.sessionKey && tool.sessionId
          ? { sessionKey: tool.sessionKey, sessionId: tool.sessionId, toolCallId: undefined }
          : undefined),
      affected: false,
      ambiguous: false,
      occurrences: 0,
      matched: undefined as NotePublication | undefined,
    }));
    const groups = new Map<string, typeof recoveries>();
    for (const recovery of recoveries) {
      if ((recovery.publication.input && !pendingProposal) || !recovery.activity) {
        continue;
      }
      const key = canonical([recovery.activity.sessionKey, recovery.activity.sessionId]);
      const group = groups.get(key) ?? [];
      group.push(recovery);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      const activity = group[0]!.activity!;
      const firstPage = await readHistory(activity);
      const complete = await scanHistory(activity, firstPage, async (call) => {
        const id = typeof call.id === "string" && call.id ? call.id : undefined;
        const relevant = group.filter((recovery) => {
          const knownId = recovery.activity!.toolCallId;
          if (knownId && id !== knownId) {
            return false;
          }
          if (knownId) {
            recovery.occurrences++;
          }
          return !recovery.ambiguous;
        });
        if (!relevant.length || call.name !== "knowledge_memory_import_progress") {
          return;
        }
        const args = call.arguments;
        for (const recovery of relevant) {
          if (
            recovery.activity!.toolCallId &&
            isRecord(args) &&
            (args.operation === "save" || args.operation === "complete") &&
            isRecord(args.file) &&
            args.file.path === sourcePath
          ) {
            recovery.affected = true;
          }
        }
        if (
          !Check(MemoryImportProgressInput, args) ||
          (args.operation !== "save" && args.operation !== "complete") ||
          args.file.path !== sourcePath ||
          !args.result ||
          !("items" in args.result)
        ) {
          return;
        }
        const candidate = await prepareNotePublication({
          runtime,
          access,
          path: sourcePath,
          sourceKey,
          sha256: args.file.sha256 ?? dates.sourceHash,
          dates,
          learning: args.result,
        });
        for (const recovery of relevant) {
          if (candidate.input?.requestId !== recovery.publication.requestId) {
            continue;
          }
          recovery.affected = true;
          if ((args.file.sha256 && args.file.sha256 !== dates.sourceHash) || id === undefined) {
            recovery.ambiguous = true;
            continue;
          }
          const checked = await runtime.client.call("noteImportPublications", access, {
            path: sourcePath,
            sourceHash: dates.sourceHash,
            original: candidate.input,
          });
          if (
            !checked.publications[0]?.input ||
            (recovery.matched && canonical(recovery.matched) !== canonical(candidate))
          ) {
            recovery.ambiguous = true;
            continue;
          }
          if (!recovery.activity!.toolCallId) {
            let occurrences = 0;
            const verified = await scanHistory(activity, firstPage, async (other) => {
              if (other.id === id) {
                occurrences++;
              }
            });
            if (!verified || occurrences !== 1) {
              recovery.ambiguous = true;
              continue;
            }
          }
          recovery.matched = candidate;
        }
      });
      for (const recovery of group) {
        if (!complete || recovery.occurrences > 1) {
          recovery.affected = true;
          recovery.ambiguous = true;
        }
      }
    }
    for (const { publication, affected, ambiguous, matched } of recoveries) {
      let staged = ambiguous ? undefined : matched;
      const input = ambiguous ? undefined : (staged?.input ?? publication.input);
      if (!input) {
        if (affected) {
          unresolvedPublications.add(publication.requestId);
        }
        continue;
      }
      staged ??= {
        input,
        learning: { excerpt: input.excerpt, items: input.items },
        accepted: input.items.map((_, index) => index),
        known: [],
      };
      const result = await settleNotePublication(runtime, access, dates, staged);
      counts.saved += result.saved;
      counts.alreadyKnown += result.alreadyKnown;
      for (const id of publication.ids) {
        unresolved.delete(id);
      }
      const source = await verifyMemoryImportSource(
        tool,
        { path: sourcePath, sha256: dates.sourceHash },
        input.excerpt,
        access.signal,
      );
      if (source.offset === undefined) {
        throw new Error(
          "The original import passage cannot be located; its publication was recovered but file coverage remains pending.",
        );
      }
      staged.offset = source.offset;
      const excerptKey = digest(staged.learning.excerpt);
      if (dates.excerpts?.[excerptKey] === staged.learning.excerpt) {
        for (const row of dates.pendingDates) {
          if (!row.settled && row.excerptKey === excerptKey) {
            row.span = [source.offset, source.offset + Buffer.byteLength(staged.learning.excerpt)];
            delete row.excerptKey;
          }
        }
        delete dates.excerpts[excerptKey];
        if (!Object.keys(dates.excerpts).length) {
          delete dates.excerpts;
        }
      }
      originals.push(projectNotePublication(staged));
    }
    before = page.nextBefore;
  } while (before !== undefined);
  return {
    originals,
    unresolved:
      unresolvedPublications.size > 0 ||
      unresolved.size > 0 ||
      dates.pendingDates.some((row) => !row.settled && (row.number === undefined || !row.proposal)),
    ...counts,
  };
}
