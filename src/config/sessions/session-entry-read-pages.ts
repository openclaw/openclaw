import type {
  SessionEntryListWorkerInput,
  SessionEntryListWorkerResult,
} from "./session-entry-read.types.js";
import type { SessionStoreWorkerReader } from "./session-store-worker-reader.types.js";

type SessionEntryPageSource = Pick<
  SessionStoreWorkerReader,
  "reader" | "continuation" | "assertCurrent"
>;

export async function* readSessionEntryPages(
  { reader, continuation, assertCurrent }: SessionEntryPageSource,
  scope: SessionEntryListWorkerInput["scope"],
  { ifRevision, signal }: { ifRevision?: string; signal?: AbortSignal } = {},
) {
  let afterSessionKey = scope.afterSessionKey;
  do {
    signal?.throwIfAborted();
    assertCurrent();
    const page = await reader.readEntryPage(
      { ...scope, afterSessionKey },
      continuation,
      undefined,
      afterSessionKey === undefined ? ifRevision : undefined,
      signal,
    );
    assertCurrent();
    yield page;
    afterSessionKey = page.nextSessionKey;
  } while (afterSessionKey !== undefined);
}

export async function readSessionEntryListing(
  source: SessionEntryPageSource,
  scope: SessionEntryListWorkerInput["scope"],
  ifRevision?: string,
): Promise<SessionEntryListWorkerResult> {
  let result: SessionEntryListWorkerResult | undefined;
  for await (const page of readSessionEntryPages(source, scope, { ifRevision })) {
    if (result === undefined) {
      result = page;
      continue;
    }
    if (page.revision !== result.revision) {
      result.revision = undefined;
    }
    for (const entry of page.entries) {
      result.entries.push(entry);
    }
    if (page.invalidSessionKeys?.length) {
      const merged = [...(result.invalidSessionKeys ?? [])];
      const seen = new Set(merged);
      for (const key of page.invalidSessionKeys) {
        if (!seen.has(key)) {
          seen.add(key);
          merged.push(key);
        }
      }
      result.invalidSessionKeys = merged;
    }
  }
  return result ?? { kind: "session-entry-list", entries: [] };
}
