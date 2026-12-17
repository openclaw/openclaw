import process from "node:process";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import {
  parseDateFirstTimestampMs,
  timestampMsToIsoString,
} from "openclaw/plugin-sdk/number-runtime";
import type {
  SessionCatalogListProviderParams,
  SessionCatalogSession,
  SessionCatalogTranscriptItem,
  SessionsCatalogReadResult,
} from "openclaw/plugin-sdk/session-catalog";
import { sessionCatalogPaging } from "openclaw/plugin-sdk/session-catalog-paging";
import {
  isRecord,
  normalizeBoundedOptionalString as optionalPiString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  PI_LOCAL_SESSION_HOST_ID as LOCAL_HOST_ID,
  PI_SESSION_ID_PATTERN as SESSION_ID_PATTERN,
} from "./pi-session-catalog-shared.js";
import {
  findPiSummary,
  listPiSummaryPage,
  piMessageText,
  readPiSessionById,
} from "./pi-session-store.js";

const MAX_SEARCH_LENGTH = 500;

type PiSessionPage = { sessions: SessionCatalogSession[]; nextCursor?: string };

export const isExactPiSessionCursor = sessionCatalogPaging.isExactCursor;

const PI_PARAMETER_MESSAGES = {
  listNotObject: "Pi session list parameters must be an object",
  unknownListParameter: (key: string) => `unknown Pi session list parameter: ${key}`,
  invalidSearchTerm: "searchTerm is invalid",
  readNotObject: "Pi session read parameters must be an object",
  unknownReadParameter: (key: string) => `unknown Pi session read parameter: ${key}`,
  invalidThreadId: "threadId is invalid",
};

export async function readLocalPiSessionSummary(
  threadId: string,
): Promise<SessionCatalogSession | undefined> {
  const summary = await findPiSummary(threadId, process.env);
  if (!summary) {
    return undefined;
  }
  const { file: _file, version: _version, ...session } = summary;
  return session;
}

export async function listLocalPiSessionPage(
  value?: unknown,
  bindSource = false,
  exportSource?: SessionCatalogListProviderParams["exportSource"],
): Promise<PiSessionPage> {
  const params = sessionCatalogPaging.parseListParams(value, {
    searchMaxLength: MAX_SEARCH_LENGTH,
    messages: PI_PARAMETER_MESSAGES,
  });
  const offset = sessionCatalogPaging.decodeCursor(params.cursor);
  const { summaries, hasMore } = await listPiSummaryPage(process.env, {
    offset,
    limit: params.limit,
    exportSource,
    ...(params.searchTerm ? { searchTerm: params.searchTerm } : {}),
  });
  const page = summaries.map(({ file, version: _version, ...session }) =>
    bindSource ? Object.assign(session, { sourceHomeId: sha256Hex(file) }) : session,
  );
  return {
    sessions: page,
    ...(hasMore ? { nextCursor: sessionCatalogPaging.encodeCursor(offset + page.length) } : {}),
  };
}

function jsonText(value: unknown, maxLength = 20_000): string | undefined {
  try {
    const text = JSON.stringify(value);
    return text.length > maxLength ? `${truncateUtf16Safe(text, maxLength)}…` : text;
  } catch {
    return undefined;
  }
}

function newestActivePiEntries(entries: Record<string, unknown>[]): Record<string, unknown>[] {
  const header = entries[0];
  const version =
    header?.type === "session" && typeof header.version === "number" ? header.version : 1;
  if (version < 2) {
    const newest = entries.toReversed();
    newest.pop();
    return newest;
  }
  const body = entries.filter(
    (entry) => entry.type !== "session" && optionalPiString(entry.id, 256),
  );
  const byId = new Map(body.map((entry) => [String(entry.id), entry]));
  const active: Record<string, unknown>[] = [];
  let current = body.at(-1);
  const visited = new Set<string>();
  while (current) {
    const id = String(current.id);
    if (visited.has(id)) {
      break;
    }
    visited.add(id);
    active.push(current);
    const parentId = optionalPiString(current.parentId, 256);
    current = parentId ? byId.get(parentId) : undefined;
  }
  return active;
}

function piMessageItems(entry: Record<string, unknown>): SessionCatalogTranscriptItem[] {
  if (!isRecord(entry.message)) {
    return [];
  }
  const message = entry.message;
  const role = message.role;
  const id = optionalPiString(entry.id, 256);
  const timestamp = timestampMsToIsoString(
    parseDateFirstTimestampMs(message.timestamp) ?? parseDateFirstTimestampMs(entry.timestamp),
  );
  const model = optionalPiString(message.model, 256);
  const provider = optionalPiString(message.provider, 256);
  const modelRef = provider && model ? `${provider}/${model}` : model;
  const common = {
    ...(id ? { id } : {}),
    ...(timestamp ? { timestamp } : {}),
    ...(modelRef ? { model: modelRef } : {}),
  };
  if (role === "user") {
    const text = piMessageText(message.content, true);
    return text ? [{ ...common, type: "userMessage", text }] : [];
  }
  if (role === "toolResult") {
    const toolName = optionalPiString(message.toolName, 256);
    const text = piMessageText(message.content, true);
    return [{ ...common, type: "toolResult", text: toolName ? `${toolName}\n${text}` : text }];
  }
  if (role === "bashExecution") {
    const command = optionalPiString(message.command, 4_096) ?? "bash";
    const output = typeof message.output === "string" ? message.output : "";
    const status =
      message.cancelled === true
        ? "command cancelled"
        : typeof message.exitCode === "number" && message.exitCode !== 0
          ? `command exited with code ${String(message.exitCode)}`
          : "";
    return [
      { ...common, type: "toolCall", text: `bash\n${command}` },
      {
        ...common,
        ...(id ? { id: `${id}:result` } : {}),
        type: "toolResult",
        text: [output, status].filter(Boolean).join("\n\n"),
      },
    ];
  }
  if (role === "custom" || role === "hookMessage") {
    if (message.display !== true) {
      return [];
    }
    const customType = optionalPiString(message.customType, 256);
    const text = piMessageText(message.content, true);
    return text
      ? [{ ...common, type: "other", text: customType ? `${customType}\n${text}` : text }]
      : [];
  }
  if (role !== "assistant" || !Array.isArray(message.content)) {
    return [];
  }
  return message.content.flatMap((part, index): SessionCatalogTranscriptItem[] => {
    if (!isRecord(part)) {
      return [];
    }
    const partCommon = { ...common, ...(id ? { id: `${id}:${String(index)}` } : {}) };
    if (part.type === "text" && typeof part.text === "string") {
      return [{ ...partCommon, type: "agentMessage", text: part.text }];
    }
    if (part.type === "thinking" && typeof part.thinking === "string") {
      return [{ ...partCommon, type: "reasoning", text: part.thinking }];
    }
    if (part.type === "toolCall") {
      const name = optionalPiString(part.name, 256) ?? "tool";
      const args = jsonText(part.arguments);
      return [{ ...partCommon, type: "toolCall", text: args ? `${name}\n${args}` : name }];
    }
    return [];
  });
}

function piTranscriptEntryItems(entry: Record<string, unknown>): SessionCatalogTranscriptItem[] {
  if (entry.type === "message") {
    return piMessageItems(entry);
  }
  const id = optionalPiString(entry.id, 256);
  const timestamp = optionalPiString(entry.timestamp, 128);
  const common = { ...(id ? { id } : {}), ...(timestamp ? { timestamp } : {}) };
  if (
    (entry.type === "compaction" || entry.type === "branch_summary") &&
    typeof entry.summary === "string"
  ) {
    return [{ ...common, type: "other", text: entry.summary }];
  }
  if (entry.type === "custom_message" && entry.display === true) {
    const text = piMessageText(entry.content, true);
    return text ? [{ ...common, type: "other", text }] : [];
  }
  return [];
}

function piTranscriptWindow(
  entries: Record<string, unknown>[],
  offset: number,
  limit: number,
): SessionCatalogTranscriptItem[] {
  const newest: SessionCatalogTranscriptItem[] = [];
  let skip = offset;
  for (const entry of newestActivePiEntries(entries)) {
    const items = piTranscriptEntryItems(entry);
    if (skip >= items.length) {
      skip -= items.length;
      continue;
    }
    items.length -= skip;
    skip = 0;
    for (let item = items.pop(); item; item = items.pop()) {
      newest.push(item);
      if (newest.length > limit) {
        return newest.toReversed();
      }
    }
  }
  return newest.toReversed();
}

export async function readLocalPiTranscriptPage(
  value: unknown,
  sourceHomeId?: string,
): Promise<SessionsCatalogReadResult> {
  const params = sessionCatalogPaging.parseReadParams(value, {
    threadIdMaxLength: 256,
    threadIdPattern: SESSION_ID_PATTERN,
    messages: PI_PARAMETER_MESSAGES,
  });
  const offset = sessionCatalogPaging.decodeCursor(params.cursor);
  const items = piTranscriptWindow(
    await readPiSessionById(params.threadId, process.env, sourceHomeId),
    offset,
    params.limit,
  );
  const page = sessionCatalogPaging.boundTranscriptPage(items, params.limit, 0);
  if (page.nextCursor && offset > 0) {
    page.nextCursor = sessionCatalogPaging.encodeCursor(offset + page.items.length);
  }
  return {
    hostId: LOCAL_HOST_ID,
    label: "Local Pi",
    threadId: params.threadId,
    ...page,
  };
}
