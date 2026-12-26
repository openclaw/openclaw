import { createHash } from "node:crypto";
import {
  boundedJsonUtf8Bytes,
  DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
  toolResultFitsBudget,
} from "openclaw/plugin-sdk/text-utility-runtime";
import { z } from "zod";
import {
  MAX_CURSOR_LENGTH,
  MAX_TRANSCRIPT_PAGE_BYTES,
  MAX_TRANSCRIPT_PAGE_LIMIT,
  readControlCursor,
} from "../session-catalog-parsing.js";
import type { CodexThread, CodexThreadItemsListResponse } from "./protocol.js";
import {
  createHistoryReader,
  validateHistoryItems,
  type CodexHistorySource,
} from "./thread-history.js";

const TOOL_PAGE_BYTES = DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS;
export const MAX_TOOL_CURSOR_LENGTH = 8192;
const continuation = z.strictObject({
  revision: z.string().length(64),
  messagesOnly: z.boolean(),
  native: z.string().min(1).max(MAX_CURSOR_LENGTH).optional(),
  fragment: z
    .strictObject({ offset: z.number().int().positive(), digest: z.string().length(64) })
    .optional(),
});
type Continuation = z.infer<typeof continuation>;

function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

function decode(value: unknown): Continuation {
  const invalid = new Error("Invalid Codex thread page cursor");
  try {
    if (
      typeof value === "string" &&
      value.length <= MAX_TOOL_CURSOR_LENGTH &&
      /^[\w-]+$/.test(value)
    ) {
      const state = continuation.parse(
        JSON.parse(Buffer.from(value, "base64url").toString("utf8")),
      );
      readControlCursor(state.native, "item");
      return state;
    }
  } catch {
    throw invalid;
  }
  throw invalid;
}

export function threadPageOptions(params: Record<string, unknown>, includeTurns: boolean) {
  const { limit, cursor, messages_only: messagesOnly } = params;
  if (limit === undefined && cursor === undefined && messagesOnly === undefined) {
    return;
  }
  if (!includeTurns) {
    throw new Error("Codex read pages require include_turns:true");
  }
  if (
    limit !== undefined &&
    (typeof limit !== "number" ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_TRANSCRIPT_PAGE_LIMIT)
  ) {
    throw new Error("Invalid Codex thread page limit");
  }
  if (messagesOnly !== undefined && typeof messagesOnly !== "boolean") {
    throw new Error("Invalid Codex messages_only option");
  }
  const state = cursor === undefined ? undefined : decode(cursor);
  if (state && messagesOnly !== undefined && state.messagesOnly !== messagesOnly) {
    throw new Error("Codex page cursor has a different message filter");
  }
  return { state, limit: limit ?? 8, messagesOnly: messagesOnly ?? state?.messagesOnly ?? false };
}

type Rows = CodexThreadItemsListResponse["data"];

export async function readCodexThreadPage(
  threadId: string,
  options: NonNullable<ReturnType<typeof threadPageOptions>>,
  source: Pick<CodexHistorySource, "listTurnPage" | "listItemPage"> & {
    readThread: (includeTurns: boolean) => Promise<{ thread: CodexThread }>;
  },
) {
  const { state, messagesOnly } = options;
  const { turnPages } = createHistoryReader(source, threadId);
  async function snapshot() {
    const { thread } = await source.readThread(false);
    if (thread.id !== threadId || thread.historyMode !== "paginated") {
      throw new Error("Codex did not return the requested paginated thread");
    }
    const head = (await turnPages({ limit: 1 }).next()).value?.data[0];
    return digest(
      JSON.stringify([thread.id, thread.updatedAt, thread.status?.type, head?.id, head?.status]),
    );
  }

  const revision = await snapshot();
  if (state && state.revision !== revision) {
    throw new Error("Codex page cursor no longer matches this thread. Restart the read.");
  }
  const encode = (native?: string, fragment?: Continuation["fragment"]) => {
    const value = Buffer.from(
      JSON.stringify({ revision, messagesOnly, native, fragment }),
    ).toString("base64url");
    if (value.length > MAX_TOOL_CURSOR_LENGTH) {
      throw new Error("Codex page cursor too long");
    }
    return value;
  };
  const envelope = (scanned: number, items: Rows, nextCursor?: string) => ({
    threadId,
    order: "newest-first",
    messagesOnly,
    scanned,
    returnedItems: items.length,
    items,
    hasMore: Boolean(nextCursor),
    ...(nextCursor ? { nextCursor } : {}),
  });
  const fits = (value: unknown) =>
    boundedJsonUtf8Bytes(value, TOOL_PAGE_BYTES).complete &&
    toolResultFitsBudget(JSON.stringify(value), {
      maxChars: DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
      maxContextChars: Infinity,
    });

  async function readPage() {
    const pending = state?.fragment;
    let limit = pending ? 1 : options.limit;
    for (;;) {
      const { data, nextCursor } = await source.listItemPage({
        threadId,
        sortDirection: "desc",
        limit,
        ...(state?.native ? { cursor: state.native } : {}),
      });
      if (!Array.isArray(data) || data.length > limit) {
        throw new Error("Invalid Codex item page");
      }
      validateHistoryItems(data, new Map());
      const next = readControlCursor(nextCursor, "item");
      if (next && next === state?.native) {
        throw new Error("Repeated Codex item cursor");
      }
      const items = messagesOnly
        ? data.filter(({ item }) => item.type === "userMessage" || item.type === "agentMessage")
        : data;
      const older = next ? encode(next) : undefined;
      const page = envelope(data.length, items, older);
      if (!pending && fits(page)) {
        return page;
      }
      if (data.length > 1) {
        limit = Math.floor(data.length / 2);
        continue;
      }
      const row = items[0];
      if (!row) {
        throw new Error("Codex item changed during fragment read");
      }
      if (!boundedJsonUtf8Bytes(row, MAX_TRANSCRIPT_PAGE_BYTES).complete) {
        throw new Error("Individual Codex item exceeds the safe response size");
      }
      const json = JSON.stringify(row);
      const hash = digest(json);
      const offset = pending?.offset ?? 0;
      if (
        pending &&
        (pending.digest !== hash ||
          offset >= json.length ||
          /[\uDC00-\uDFFF]/.test(json.charAt(offset)))
      ) {
        throw new Error("Codex item changed or fragment cursor invalid. Restart the read.");
      }
      for (
        let count = Math.min(TOOL_PAGE_BYTES, json.length - offset);
        count > 0;
        count = Math.floor(count / 2)
      ) {
        let end = offset + count;
        if (end < json.length && /[\uDC00-\uDFFF]/.test(json.charAt(end))) {
          end--;
        }
        if (end === offset) {
          break;
        }
        const more =
          end < json.length ? encode(state?.native, { offset: end, digest: hash }) : older;
        const result = {
          ...envelope(1, [], more),
          fragment: {
            turnId: row.turnId,
            itemId: row.item.id,
            offset,
            total: json.length,
            json: json.slice(offset, end),
          },
        };
        if (fits(result)) {
          return result;
        }
      }
      throw new Error("Codex fragment metadata exceeds the tool page budget");
    }
  }
  const result = await readPage();
  if ((await snapshot()) !== revision) {
    throw new Error("Codex history changed during the page read. Restart the read.");
  }
  return result;
}
