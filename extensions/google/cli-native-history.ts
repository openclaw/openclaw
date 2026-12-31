import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { root } from "openclaw/plugin-sdk/file-access-runtime";
import { sliceUtf16Safe } from "openclaw/plugin-sdk/string-normalization-runtime";

type RecordRange = { start: number; end: number };
type NativeMessage = RecordRange & { id: string; type: unknown; terminalMatches: boolean };

export type GeminiCliHistoryRequest = {
  homeDir: string;
  cliSessionId: string;
  terminalText?: string;
  startedAt?: number;
  replyIds?: readonly string[];
  maxChars: number;
  abortSignal?: AbortSignal;
};

export type GeminiCliHistoryResult = {
  terminalMessageId?: string;
  toolResults: {
    externalId: string;
    toolCallId: string;
    toolName: string;
    text: string;
    isError: boolean;
    timestamp: number;
  }[];
};

function messageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  return Array.isArray(content)
    ? content
        .map((part) => asOptionalRecord(part)?.text)
        .filter((text) => typeof text === "string")
        .join("")
    : "";
}

function messageRecord(
  value: unknown,
  range: RecordRange,
  params: GeminiCliHistoryRequest,
): NativeMessage | undefined {
  const record = asOptionalRecord(value);
  return record && typeof record.id === "string"
    ? {
        ...range,
        id: record.id,
        type: record.type,
        terminalMatches: Boolean(
          params.terminalText?.trim() &&
          record.type === "gemini" &&
          typeof record.timestamp === "string" &&
          params.startedAt !== undefined &&
          Date.parse(record.timestamp) >= params.startedAt &&
          messageText(record.content).trim() === params.terminalText.trim(),
        ),
      }
    : undefined;
}

async function readValue(
  handle: FileHandle,
  range: RecordRange,
  signal?: AbortSignal,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of handle.createReadStream({ ...range, autoClose: false, signal })) {
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function* readJsonLines(handle: FileHandle, signal?: AbortSignal) {
  let start = 0;
  let offset = 0;
  let pending: Buffer[] = [];
  const stream = handle.createReadStream({ start: 0, autoClose: false, signal });
  for await (const chunk of stream) {
    let from = 0;
    for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, from)) {
      pending.push(chunk.subarray(from, at));
      yield { raw: Buffer.concat(pending).toString("utf8"), start, end: offset + at - 1 };
      pending = [];
      from = at + 1;
      start = offset + from;
    }
    if (from < chunk.length) {
      pending.push(chunk.subarray(from));
    }
    offset += chunk.length;
  }
  if (offset > start) {
    yield { raw: Buffer.concat(pending).toString("utf8"), start, end: offset - 1 };
  }
}

async function* readLegacyEntries(
  handle: FileHandle,
  signal?: AbortSignal,
  range?: RecordRange,
): AsyncGenerator<{ key?: string; range: RecordRange }> {
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let keyToken = "";
  let readingKey = false;
  let key = "";
  let colon = false;
  let array = false;
  let start: number | undefined;
  let rootSeen = false;
  let offset = range?.start ?? 0;
  const stream = handle.createReadStream({ start: offset, ...range, autoClose: false, signal });
  for await (const chunk of stream) {
    for (let at = 0; at < chunk.length; at += 1) {
      const byte = chunk[at];
      const position = offset + at;
      if (quoted) {
        if (readingKey) {
          keyToken += String.fromCharCode(byte);
        }
        if (escaped) {
          escaped = false;
        } else if (byte === 92) {
          escaped = true;
        } else if (byte === 34) {
          quoted = false;
          if (readingKey) {
            key = JSON.parse(keyToken);
            readingKey = false;
          }
        }
        continue;
      }
      if (byte === 32 || byte === 9 || byte === 10 || byte === 13) {
        continue;
      }
      if (depth === 0) {
        if (rootSeen || (byte !== 123 && byte !== 91)) {
          throw new Error("Invalid native history container");
        }
        array = byte === 91;
        rootSeen = true;
      } else if (depth === 1 && start === undefined && !array) {
        if (byte === 34 && !colon) {
          readingKey = true;
          keyToken = '"';
        } else if (byte === 58) {
          colon = true;
          continue;
        } else if (colon) {
          start = position;
        }
      }
      if (depth === 1 && (byte === 44 || byte === (array ? 93 : 125))) {
        if (start !== undefined) {
          yield { key: array ? undefined : key, range: { start, end: position - 1 } };
        }
        start = undefined;
        key = "";
        colon = false;
      } else if (array && depth === 1 && start === undefined) {
        start = position;
      }
      if (byte === 34) {
        quoted = true;
      } else if (byte === 123 || byte === 91) {
        depth += 1;
      } else if (byte === 125 || byte === 93) {
        depth -= 1;
      }
    }
    offset += chunk.length;
  }
  if (depth || quoted) {
    throw new Error("Incomplete native history container");
  }
}

async function indexConversation(
  handle: FileHandle,
  params: GeminiCliHistoryRequest,
  legacy: boolean,
) {
  const metadata: Record<string, unknown> = {};
  const messages = new Map<string, NativeMessage>();
  if (!legacy) {
    for await (const { raw, ...range } of readJsonLines(handle, params.abortSignal)) {
      params.abortSignal?.throwIfAborted();
      let record: Record<string, unknown> | undefined;
      try {
        record = asOptionalRecord(JSON.parse(raw));
      } catch {
        continue;
      }
      if (!record) {
        continue;
      }
      if (typeof record.$rewindTo === "string") {
        let found = false;
        for (const id of messages.keys()) {
          found ||= id === record.$rewindTo;
          if (found) {
            messages.delete(id);
          }
        }
        if (!found) {
          messages.clear();
        }
      } else if (typeof record.id === "string") {
        const message = messageRecord(record, range, params);
        if (message) {
          messages.set(message.id, message);
        }
      } else {
        const update =
          asOptionalRecord(record.$set) ??
          (typeof record.sessionId === "string" && typeof record.projectHash === "string"
            ? record
            : undefined);
        if (update) {
          for (const key of ["sessionId", "projectHash", "messages"]) {
            if (key in update) {
              metadata[key] = key === "messages" ? Array.isArray(update[key]) : update[key];
            }
          }
        }
      }
    }
    if (metadata.sessionId && metadata.projectHash && metadata.messages !== true) {
      return { sessionId: metadata.sessionId, messages: [...messages.values()] };
    }
  }
  const legacyMessages: NativeMessage[] = [];
  let sessionId: unknown;
  let hasMessages = false;
  for await (const entry of readLegacyEntries(handle, params.abortSignal)) {
    params.abortSignal?.throwIfAborted();
    if (entry.key === "sessionId") {
      sessionId = await readValue(handle, entry.range, params.abortSignal);
    } else if (entry.key === "messages") {
      const opening = Buffer.alloc(1);
      await handle.read(opening, 0, 1, entry.range.start);
      if (opening[0] !== 91) {
        return undefined;
      }
      hasMessages = true;
      legacyMessages.length = 0;
      for await (const child of readLegacyEntries(handle, params.abortSignal, entry.range)) {
        const message = messageRecord(
          await readValue(handle, child.range, params.abortSignal),
          child.range,
          params,
        );
        if (message) {
          legacyMessages.push(message);
        }
      }
    }
  }
  return typeof sessionId === "string" && hasMessages
    ? { sessionId, messages: legacyMessages }
    : undefined;
}

async function readConversation(
  handle: FileHandle,
  params: GeminiCliHistoryRequest,
  legacy: boolean,
): Promise<GeminiCliHistoryResult | undefined> {
  const conversation = await indexConversation(handle, params, legacy);
  if (conversation?.sessionId !== params.cliSessionId) {
    return undefined;
  }
  const terminal = conversation.messages.at(-1);
  const terminalMessageId = terminal?.terminalMatches ? terminal.id : undefined;
  const toolResults: GeminiCliHistoryResult["toolResults"] = [];
  const selected = new Set(params.replyIds);
  let pending: NativeMessage[] = [];
  let retainedChars = 0;
  for (const message of selected.size ? conversation.messages : []) {
    params.abortSignal?.throwIfAborted();
    if (message.type === "user") {
      pending = [];
    }
    if (message.type !== "gemini") {
      continue;
    }
    pending.push(message);
    if (!selected.has(message.id)) {
      continue;
    }
    for (const source of pending) {
      const record = asOptionalRecord(await readValue(handle, source, params.abortSignal));
      for (const value of Array.isArray(record?.toolCalls) ? record.toolCalls : []) {
        const call = asOptionalRecord(value);
        if (!call || typeof call.id !== "string" || !Array.isArray(call.result)) {
          continue;
        }
        const text = sliceUtf16Safe(
          call.result
            .flatMap((part: unknown) => {
              const block = asOptionalRecord(part);
              const response = asOptionalRecord(block?.functionResponse)?.response;
              return response !== undefined
                ? [typeof response === "string" ? response : JSON.stringify(response)]
                : typeof block?.text === "string"
                  ? [block.text]
                  : [];
            })
            .join("\n"),
          -params.maxChars,
        );
        if (text) {
          while (toolResults.length && retainedChars + text.length > params.maxChars) {
            retainedChars -= toolResults.shift()!.text.length;
          }
          toolResults.push({
            externalId: message.id,
            toolCallId: call.id,
            toolName: typeof call.name === "string" ? call.name : "tool",
            text,
            isError: call.status === "error",
            timestamp: typeof call.timestamp === "string" ? Date.parse(call.timestamp) || 0 : 0,
          });
          retainedChars += text.length;
        }
      }
    }
    pending = [];
  }
  return { terminalMessageId, toolResults };
}

export async function readGeminiCliNativeHistory(
  params: GeminiCliHistoryRequest,
): Promise<GeminiCliHistoryResult | undefined> {
  const geminiDir = path.join(params.homeDir, ".gemini");
  const tmpDir = path.join(geminiDir, "tmp");
  for (const directory of [geminiDir, tmpDir]) {
    if (!(await fs.lstat(directory)).isDirectory()) {
      return undefined;
    }
  }
  const home = await root(params.homeDir);
  const read = async (file: string) => {
    try {
      await using opened = await home.open(file, { symlinks: "reject", hardlinks: "reject" });
      return await readConversation(opened.handle, params, file.endsWith(".json"));
    } catch {
      params.abortSignal?.throwIfAborted();
      return undefined;
    }
  };
  const legacyCandidates: string[] = [];
  const projects = await fs.opendir(tmpDir);
  for await (const project of projects) {
    params.abortSignal?.throwIfAborted();
    if (!project.isDirectory()) {
      continue;
    }
    const chatsDir = path.join(tmpDir, project.name, "chats");
    if (!(await fs.lstat(chatsDir).catch(() => undefined))?.isDirectory()) {
      continue;
    }
    const chats = await fs.opendir(chatsDir).catch(() => undefined);
    if (!chats) {
      continue;
    }
    for await (const file of chats) {
      params.abortSignal?.throwIfAborted();
      if (
        !file.isFile() ||
        !file.name.startsWith("session-") ||
        ![".jsonl", ".json"].some((suffix) =>
          file.name.endsWith(`-${params.cliSessionId.slice(0, 8)}${suffix}`),
        )
      ) {
        continue;
      }
      const relativePath = path.join(".gemini", "tmp", project.name, "chats", file.name);
      if (file.name.endsWith(".json")) {
        legacyCandidates.push(relativePath);
      } else {
        const result = await read(relativePath);
        if (result) {
          return result;
        }
      }
    }
  }
  for (const file of legacyCandidates) {
    params.abortSignal?.throwIfAborted();
    const result = await read(file);
    if (result) {
      return result;
    }
  }
  return undefined;
}
