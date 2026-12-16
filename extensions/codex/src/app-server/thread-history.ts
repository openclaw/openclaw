import type { CodexSessionCatalogControl } from "../session-catalog-types.js";
import type { CodexAppServerClient } from "./client.js";
import type { CodexCursorPage } from "./protocol-json.js";
import { isJsonObject, type CodexTurn, type CodexThreadItem } from "./protocol.js";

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
    yield data;
    if (nextCursor == null) {
      return;
    }
    if (typeof nextCursor !== "string" || !nextCursor.trim() || seen.has(nextCursor)) {
      throw new Error("Invalid or repeated Codex history cursor");
    }
    cursor = nextCursor;
    seen.add(cursor);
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
  async function* turnPages() {
    const seen = new Set<string>();
    for await (const data of pages((cursor) => {
      consumePage();
      return source.listTurnPage({
        threadId,
        itemsView: "notLoaded",
        sortDirection: "desc",
        limit: PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      });
    })) {
      for (const turn of data) {
        if (
          !turn?.id ||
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

  async function withItems<T extends CodexTurn>(turn: T): Promise<T> {
    const items: CodexThreadItem[] = [];
    for await (const data of pages((cursor) => {
      consumePage();
      return source.listItemPage({
        threadId,
        turnId: turn.id,
        sortDirection: "desc",
        limit: PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      });
    })) {
      for (const row of data) {
        if (row.turnId !== turn.id || !isJsonObject(row.item)) {
          throw new Error("Invalid Codex turn item");
        }
        items.push(row.item);
      }
    }
    return { ...turn, items: items.toReversed() };
  }

  return { turnPages, withItems };
}
