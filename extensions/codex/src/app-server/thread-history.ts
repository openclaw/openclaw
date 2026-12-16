import type { CodexAppServerClient } from "./client.js";
import type { CodexCursorPage } from "./protocol-json.js";
import {
  isJsonObject,
  type CodexThread,
  type CodexTurn,
  type CodexThreadItem,
} from "./protocol.js";
import { isMissingCodexParentThreadError } from "./rpc-error.js";

const PAGE_SIZE = 100;
const MAX_PAGES = 100;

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

export class CodexThreadHistory {
  private readonly deadline = performance.now() + 30_000;
  constructor(
    private readonly client: Pick<CodexAppServerClient, "request">,
    private readonly threadId: string,
    private readonly isCurrent?: () => boolean,
  ) {}

  private options() {
    if (this.isCurrent && !this.isCurrent()) {
      throw new Error("Codex thread observation ended");
    }
    const timeoutMs = Math.ceil(this.deadline - performance.now());
    if (timeoutMs <= 0) {
      throw new Error("Codex thread history read timed out");
    }
    return { timeoutMs };
  }

  async readThread(
    options: {
      metadataOnly?: boolean;
      onLegacyReadFailure?: (error: unknown) => void;
    } = {},
  ): Promise<CodexThread> {
    const read = (includeTurns: boolean) =>
      this.client.request("thread/read", { threadId: this.threadId, includeTurns }, this.options());
    const verify = (thread: CodexThread) => {
      if (thread?.id !== this.threadId) {
        throw new Error("Codex history returned a different thread");
      }
      return thread;
    };
    const thread = verify((await read(false)).thread);
    if (options.metadataOnly || thread.historyMode === "paginated" || thread.turns?.length) {
      return thread;
    }
    const full = await read(true).catch((error: unknown) => {
      if (!isMissingCodexParentThreadError(error)) {
        if (!options.onLegacyReadFailure) {
          throw error;
        }
        options.onLegacyReadFailure(error);
      }
      return { thread };
    });
    return verify(full.thread);
  }

  async turns(
    thread: CodexThread,
    ids: readonly (string | undefined)[],
    needFirst = false,
  ): Promise<CodexTurn[]> {
    if (thread.historyMode !== "paginated") {
      return thread.turns ?? [];
    }
    const missing = new Set(ids.filter((id) => id !== undefined));
    const turns: CodexTurn[] = [];
    const seen = new Set<string>();
    for await (const data of pages((cursor) =>
      this.client
        .request(
          "thread/turns/list",
          {
            threadId: this.threadId,
            itemsView: "notLoaded",
            sortDirection: "desc",
            limit: PAGE_SIZE,
            ...(cursor ? { cursor } : {}),
          },
          this.options(),
        )
        .catch((error: unknown) => {
          if (
            !cursor &&
            !needFirst &&
            missing.size === 0 &&
            thread.status?.type === "systemError"
          ) {
            return { data: [] };
          }
          throw error;
        }),
    )) {
      for (const turn of data) {
        if (
          !turn?.id ||
          seen.has(turn.id) ||
          (turn.threadId != null && turn.threadId !== this.threadId)
        ) {
          throw new Error("Invalid or repeated Codex history turn");
        }
        seen.add(turn.id);
        turns.push(turn);
        missing.delete(turn.id);
      }
      if (!needFirst && !missing.size && turns.length) {
        break;
      }
    }
    return turns.toReversed();
  }

  async withItems<T extends CodexTurn | undefined>(thread: CodexThread, turn: T): Promise<T> {
    if (
      thread.historyMode !== "paginated" ||
      !turn ||
      !(turn.status === "completed" || turn.status === "failed")
    ) {
      return turn;
    }
    const items: CodexThreadItem[] = [];
    for await (const data of pages((cursor) =>
      this.client.request(
        "thread/items/list",
        {
          threadId: this.threadId,
          turnId: turn.id,
          sortDirection: "desc",
          limit: PAGE_SIZE,
          ...(cursor ? { cursor } : {}),
        },
        this.options(),
      ),
    )) {
      for (const row of data) {
        if (row.turnId !== turn.id || !isJsonObject(row.item)) {
          throw new Error("Invalid Codex turn item");
        }
        items.push(row.item);
      }
    }
    return { ...turn, items: items.toReversed() };
  }
}
