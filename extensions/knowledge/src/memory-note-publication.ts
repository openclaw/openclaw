import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { Check } from "typebox/value";
import type { VaultAccess } from "./access.js";
import type { MemoryImportLearning } from "./memory-import-progress-contract.js";
import {
  correctImportDates,
  dailyNoteClaims,
  reconcileImportDates,
  type PendingImportDates,
  type ResolvedImportLearning,
} from "./memory-import-sources.js";
import { publicationRequestId } from "./publication-request-id.js";
import { RememberInput, REMEMBER_ATTRIBUTION_MAX_CHARS } from "./remember-contract.js";
import { canonical } from "./storage-types.js";
import type { StoreRuntime } from "./store-runtime.js";

export type NotePublication = {
  learning: ResolvedImportLearning;
  accepted: number[];
  known: string[];
  offset?: number;
  input?: RememberInput;
};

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
}): Promise<NotePublication> {
  const { runtime, access, path, sourceKey, sha256, dates, learning, offset, supported } = params;
  const corrected = correctImportDates(dates, learning, supported);
  const checked = dailyNoteClaims(path, corrected);
  const staged: NotePublication = {
    learning: { excerpt: corrected.excerpt, items: corrected.items },
    accepted: checked.items.map((item) => corrected.items.indexOf(item)),
    known: corrected.alreadyKnown,
    ...(offset !== undefined && { offset }),
  };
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
  await reconcileImportDates(
    dates,
    staged.learning,
    staged.accepted.map((index) => staged.learning.items[index]!),
    saved?.items ?? [],
    settled,
    async (query) => {
      const found = await runtime.client.call("lookup", access, { query, kind: "page", limit: 10 });
      return found.outcome === "found" ? found.hits[0]!.record.id : query;
    },
    staged.offset,
  );
  dates.settledClaims = [...settled];
  return {
    saved: inserted,
    alreadyKnown: (saved?.items.length ?? 0) - inserted + staged.known.length,
  };
}
