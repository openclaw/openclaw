import { boundedJsonUtf8Bytes } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  boundedCatalogString,
  MAX_TRANSCRIPT_PAGE_BYTES,
  MAX_SESSION_ID_LENGTH,
  readControlCursor,
} from "../session-catalog-parsing.js";
import type { CodexSessionCatalogControl } from "../session-catalog-types.js";
import type { CodexAppServerClient } from "./client.js";
import type { CodexCursorPage } from "./protocol-json.js";
import { isJsonObject, type CodexThread, type CodexTurn } from "./protocol.js";

const PAGE_SIZE = 100;
const MAX_PAGES = 100;
const MAX_HISTORY_PAGE_READS = 300;

async function* pages<T>(request: (cursor?: string) => Promise<CodexCursorPage<T>>) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, nextCursor } = await request(cursor);
    if (!Array.isArray(data) || data.length > PAGE_SIZE) {
      throw new Error("Invalid Codex history page");
    }
    cursor = readControlCursor(nextCursor, "history");
    if (cursor) {
      if (seen.has(cursor)) {
        throw new Error("Invalid or repeated Codex history cursor");
      }
      seen.add(cursor);
      // A cursor promises more history. A one-page reader must not mistake an empty page for the end.
      if (data.length === 0) {
        continue;
      }
    }
    yield data;
    if (!cursor) {
      return;
    }
  }
  throw new Error("Codex history exceeded the page limit");
}

export type CodexHistorySource = Pick<
  CodexSessionCatalogControl,
  "readThread" | "listTurnPage" | "listItemPage"
>;

export function clientHistorySource(
  client: Pick<CodexAppServerClient, "request">,
  options: () => NonNullable<Parameters<CodexAppServerClient["request"]>[2]>,
): CodexHistorySource {
  return {
    readThread: async (threadId, includeTurns = false) =>
      (await client.request("thread/read", { threadId, includeTurns }, options())).thread,
    listTurnPage: (params) => client.request("thread/turns/list", params, options()),
    listItemPage: (params) => client.request("thread/items/list", params, options()),
  };
}

export function createHistoryReader(
  source: Pick<CodexHistorySource, "listTurnPage" | "listItemPage">,
  threadId: string,
) {
  let remaining = MAX_HISTORY_PAGE_READS;
  function consumePage() {
    if (remaining-- <= 0) {
      throw new Error("Codex thread history exceeded the combined page limit");
    }
  }
  async function* turnPages(limit = PAGE_SIZE) {
    const seen = new Set<string>();
    for await (const data of pages((cursor) => {
      consumePage();
      return source.listTurnPage({
        threadId,
        itemsView: "notLoaded",
        sortDirection: "desc",
        limit,
        ...(cursor ? { cursor } : {}),
      });
    })) {
      for (const turn of data) {
        if (
          !turn?.id ||
          boundedCatalogString(turn.id, MAX_SESSION_ID_LENGTH) !== turn.id ||
          seen.has(turn.id) ||
          (turn.threadId != null && turn.threadId !== threadId)
        ) {
          throw new Error("Invalid or repeated Codex history turn");
        }
        seen.add(turn.id);
      }
      yield data;
    }
  }

  async function* itemRows(turnId?: string) {
    const seen = new Map<string, Set<string>>();
    for await (const data of pages((cursor) => {
      consumePage();
      return source.listItemPage({
        threadId,
        ...(turnId ? { turnId } : {}),
        sortDirection: "desc",
        limit: PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      });
    })) {
      for (const row of data) {
        if (
          !row?.turnId ||
          (turnId !== undefined && row.turnId !== turnId) ||
          !isJsonObject(row.item)
        ) {
          throw new Error("Invalid Codex turn item");
        }
        const id = typeof row.item.id === "string" ? row.item.id.trim() : "";
        const ids = seen.get(row.turnId) ?? new Set<string>();
        if (!id || ids.has(id)) {
          throw new Error("Invalid or repeated Codex turn item");
        }
        ids.add(id);
        seen.set(row.turnId, ids);
      }
      yield data;
    }
  }

  async function* itemPages(turnId: string) {
    for await (const page of itemRows(turnId)) {
      yield page.map((row) => row.item);
    }
  }

  return { turnPages, itemPages, itemRows };
}

export async function readCodexThreadForTool<T extends { thread: CodexThread }>(
  threadId: string,
  includeTurns: boolean,
  source: Pick<CodexHistorySource, "listTurnPage" | "listItemPage"> & {
    readThread: (includeTurns: boolean) => Promise<T>;
    resultEnvelope?: (thread: CodexThread) => unknown;
  },
): Promise<T> {
  const read = async (withTurns: boolean) => {
    const response = await source.readThread(withTurns);
    if (response?.thread?.id !== threadId) {
      throw new Error("Codex app-server returned a different thread than requested");
    }
    return response;
  };
  const response = await read(false);
  if (!includeTurns) {
    return response;
  }
  if (response.thread.historyMode !== "paginated") {
    return response.thread.turns?.length ? response : read(true);
  }
  // Each page can fit on its own while the assembled raw transcript exceeds the tool budget.
  let remaining = MAX_TRANSCRIPT_PAGE_BYTES;
  function charge(value: unknown, comma = false) {
    if (comma) {
      remaining--;
    }
    const size = boundedJsonUtf8Bytes(value, remaining);
    if (!size.complete) {
      throw new Error(
        "Codex transcript exceeds the safe response size. Retry without include_turns for metadata.",
      );
    }
    remaining -= size.bytes;
  }
  const changed = () =>
    new Error("Codex history changed during the thread read. Please retry the read.");
  const { turnPages, itemRows } = createHistoryReader(source, threadId);
  const turns = new Map<string, CodexTurn>();
  for await (const page of turnPages()) {
    for (const turn of page) {
      const {
        metadata: _metadata,
        ...header
      }: CodexTurn & { metadata?: unknown; itemsView?: string } = turn;
      if (header.itemsView === "notLoaded") {
        header.itemsView = "full";
      }
      const entry = { ...header, items: [] };
      charge(entry, turns.size > 0);
      turns.set(turn.id, entry);
    }
  }
  if (turns.size) {
    for await (const page of itemRows()) {
      for (const row of page) {
        const turn = turns.get(row.turnId);
        if (!turn) {
          throw changed();
        }
        charge(row.item, turn.items.length > 0);
        turn.items.push(row.item);
      }
    }
  }
  // updatedAt has second precision. Read the head last so a fast turn
  // during the metadata refresh cannot make an empty transcript look current.
  const newest = turns.values().next().value;
  const current = await read(false);
  const head = (await turnPages(1).next()).value?.[0];
  if (
    head?.id !== newest?.id ||
    head?.status !== newest?.status ||
    current.thread.historyMode !== response.thread.historyMode ||
    current.thread.status?.type !== response.thread.status?.type ||
    current.thread.updatedAt !== response.thread.updatedAt
  ) {
    throw changed();
  }
  const history: CodexTurn[] = [];
  const thread = { ...current.thread, turns: history };
  charge(source.resultEnvelope?.(thread) ?? { ...current, thread });
  for (const turn of turns.values()) {
    turn.items.reverse();
    history.push(turn);
  }
  history.reverse();
  return { ...current, thread };
}
