import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { root } from "openclaw/plugin-sdk/file-access-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { sliceUtf16Safe } from "openclaw/plugin-sdk/string-normalization-runtime";

type RecordRange = { start: number; end: number };
type GeminiCliTurnStart = { file?: string; position: number };
type NativeMessage = RecordRange & {
  id: string;
  type: unknown;
  timestamp: number;
  userPrompt: boolean;
  terminalMatches: boolean;
  amendments: (RecordRange & { update: number })[];
  inMessages?: number;
};

type GeminiCliHistoryRequest = {
  homeDir: string;
  cliSessionId: string;
  terminalText?: string;
  startedAt?: number;
  replyIds?: readonly string[];
  maxChars: number;
  abortSignal?: AbortSignal;
  start?: GeminiCliTurnStart;
};

type GeminiCliHistoryResult = {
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

function hasFunctionResponse(content: unknown): boolean {
  return Array.isArray(content) && content.some((part) => asOptionalRecord(part)?.functionResponse);
}

function setMessageContent(
  message: NativeMessage,
  content: unknown,
  params: GeminiCliHistoryRequest,
) {
  message.userPrompt = message.type === "user" && !hasFunctionResponse(content);
  message.terminalMatches = Boolean(
    params.terminalText?.trim() &&
    message.type === "gemini" &&
    params.startedAt !== undefined &&
    message.timestamp >= params.startedAt &&
    messageText(content).trim() === params.terminalText.trim(),
  );
}

function messageRecord(
  value: unknown,
  range: RecordRange,
  params: GeminiCliHistoryRequest,
  inMessages?: number,
): NativeMessage | undefined {
  const record = asOptionalRecord(value);
  if (!record || typeof record.id !== "string" || "$patch" in record) {
    return undefined;
  }
  const message: NativeMessage = {
    ...range,
    id: record.id,
    type: record.type,
    timestamp: typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN,
    userPrompt: false,
    terminalMatches: false,
    amendments: [],
    inMessages,
  };
  setMessageContent(message, record.content, params);
  return message;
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

async function* readJsonLines(handle: FileHandle, signal?: AbortSignal, position = 0) {
  let start = position;
  let offset = position;
  let pending: Buffer[] = [];
  const stream = handle.createReadStream({ start: position, autoClose: false, signal });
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

async function readMetadata(handle: FileHandle, signal?: AbortSignal) {
  const chunks: Buffer[] = [];
  const buffer = Buffer.alloc(4096);
  let position = 0;
  while (true) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (!bytesRead) {
      break;
    }
    const chunk = buffer.subarray(0, bytesRead);
    const newline = chunk.indexOf(10);
    chunks.push(Buffer.from(newline < 0 ? chunk : chunk.subarray(0, newline)));
    position += bytesRead;
    if (newline >= 0) {
      break;
    }
  }
  const first = asOptionalRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  return {
    sessionId: first?.sessionId,
    projectHash: first?.projectHash,
    messages: Array.isArray(first?.messages),
  };
}

function matchesConversation<T extends { sessionId: unknown }>(
  conversation: T | undefined,
  params: Pick<GeminiCliHistoryRequest, "cliSessionId">,
): conversation is T {
  if (conversation?.sessionId !== params.cliSessionId) {
    return false;
  }
  return true;
}

async function indexConversation(
  handle: FileHandle,
  params: GeminiCliHistoryRequest,
  position = 0,
) {
  const metadata: Record<string, unknown> =
    position > 0 ? await readMetadata(handle, params.abortSignal) : {};
  const messages = new Map<string, NativeMessage>();
  const amend = (value: unknown, range: RecordRange, update: number) => {
    const patch = asOptionalRecord(value);
    const message = typeof patch?.id === "string" ? messages.get(patch.id) : undefined;
    if (!patch || !message) {
      return;
    }
    if (patch.content !== undefined) {
      setMessageContent(message, patch.content, params);
    }
    if (message.type === "gemini" && Array.isArray(patch.toolCalls)) {
      message.amendments.push({ ...range, update });
    }
  };
  for await (const { raw, ...range } of readJsonLines(handle, params.abortSignal, position)) {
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
    const patch = asOptionalRecord(record.$patch);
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
    } else if (patch) {
      amend(patch, range, -1);
      if (Array.isArray(patch.updates)) {
        patch.updates.forEach((update, index) => amend(update, range, index));
      }
      for (const id of Array.isArray(patch.removeIds) ? patch.removeIds : []) {
        if (typeof id === "string") {
          messages.delete(id);
        }
      }
      if (Array.isArray(patch.orderIds)) {
        const ordered = new Map<string, NativeMessage>();
        for (const id of patch.orderIds) {
          const message = typeof id === "string" ? messages.get(id) : undefined;
          if (message) {
            ordered.set(message.id, message);
          }
        }
        for (const id of ordered.keys()) {
          messages.delete(id);
        }
        for (const [id, message] of ordered) {
          messages.set(id, message);
        }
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
        if (Array.isArray(update.messages)) {
          if (asOptionalRecord(record.$set)) {
            messages.clear();
          }
          update.messages.forEach((value, index) => {
            const message = messageRecord(value, range, params, index);
            if (message) {
              messages.set(message.id, message);
            }
          });
        }
        for (const key of ["sessionId", "projectHash"]) {
          if (key in update) {
            metadata[key] = update[key];
          }
        }
      }
    }
  }
  return metadata.sessionId && metadata.projectHash
    ? { sessionId: metadata.sessionId, messages: [...messages.values()] }
    : undefined;
}

async function readMessage(
  handle: FileHandle,
  source: NativeMessage,
  signal?: AbortSignal,
  checkpoint?: unknown,
) {
  const stored = asOptionalRecord(
    source.inMessages === undefined ? await readValue(handle, source, signal) : checkpoint,
  );
  const messages = asOptionalRecord(stored?.$set)?.messages ?? stored?.messages;
  const record =
    source.inMessages === undefined
      ? stored
      : Array.isArray(messages)
        ? asOptionalRecord(messages[source.inMessages])
        : undefined;
  for (const { update, ...range } of source.amendments) {
    const value = asOptionalRecord(await readValue(handle, range, signal));
    const container = asOptionalRecord(value?.$patch);
    const patch =
      update < 0
        ? container
        : Array.isArray(container?.updates)
          ? asOptionalRecord(container.updates[update])
          : undefined;
    if (!record || !patch) {
      continue;
    }
    if (
      record.type === "gemini" &&
      Array.isArray(record.toolCalls) &&
      Array.isArray(patch.toolCalls)
    ) {
      for (const toolPatch of patch.toolCalls) {
        const amendment = asOptionalRecord(toolPatch);
        if (typeof amendment?.id !== "string") {
          continue;
        }
        const call = asOptionalRecord(
          record.toolCalls.find((entry) => asOptionalRecord(entry)?.id === amendment.id),
        );
        if (call && "result" in amendment) {
          call.result = amendment.result;
        }
      }
    }
  }
  return record;
}

async function readConversation(
  handle: FileHandle,
  params: GeminiCliHistoryRequest,
  position = 0,
): Promise<GeminiCliHistoryResult | undefined> {
  if (position > (await handle.stat()).size) {
    return undefined;
  }
  const conversation = await indexConversation(handle, params, position);
  if (!matchesConversation(conversation, params)) {
    return undefined;
  }
  const terminal = conversation.messages.at(-1);
  const terminalMessageId = terminal?.terminalMatches ? terminal.id : undefined;
  const toolResults: GeminiCliHistoryResult["toolResults"] = [];
  const selected = new Set(params.replyIds);
  let pending: NativeMessage[] = [];
  let retainedChars = 0;
  let checkpoint: (RecordRange & { record: unknown }) | undefined;
  for (const message of selected.size ? conversation.messages : []) {
    params.abortSignal?.throwIfAborted();
    if (message.userPrompt) {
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
      if (
        source.inMessages !== undefined &&
        (checkpoint?.start !== source.start || checkpoint.end !== source.end)
      ) {
        checkpoint = {
          start: source.start,
          end: source.end,
          record: await readValue(handle, source, params.abortSignal),
        };
      }
      const record = await readMessage(handle, source, params.abortSignal, checkpoint?.record);
      for (const value of Array.isArray(record?.toolCalls) ? record.toolCalls : []) {
        const call = asOptionalRecord(value);
        if (!call || typeof call.id !== "string" || !Array.isArray(call.result)) {
          continue;
        }
        const responseParts = hasFunctionResponse(call.result);
        const text = sliceUtf16Safe(
          call.result
            .flatMap((part: unknown) => {
              const block = asOptionalRecord(part);
              const response = asOptionalRecord(block?.functionResponse);
              return response?.response !== undefined &&
                (typeof response.id !== "string" || response.id === call.id)
                ? [
                    typeof response.response === "string"
                      ? response.response
                      : JSON.stringify(response.response),
                  ]
                : !responseParts && typeof block?.text === "string"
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

async function* recordingFiles(params: {
  homeDir: string;
  cliSessionId: string;
  abortSignal?: AbortSignal;
}) {
  const geminiDir = path.join(params.homeDir, ".gemini");
  const tmpDir = path.join(geminiDir, "tmp");
  for (const directory of [geminiDir, tmpDir]) {
    if (!(await fs.lstat(directory)).isDirectory()) {
      return;
    }
  }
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
        !file.name.endsWith("-" + params.cliSessionId.slice(0, 8) + ".jsonl")
      ) {
        continue;
      }
      yield path.join(".gemini", "tmp", project.name, "chats", file.name);
    }
  }
}

export async function captureGeminiCliNativeTurn(params: {
  homeDir: string;
  cliSessionId?: string;
  abortSignal?: AbortSignal;
}): Promise<GeminiCliTurnStart | undefined> {
  if (!params.cliSessionId) {
    return { position: 0 };
  }
  const home = await root(params.homeDir);
  const requested = { ...params, cliSessionId: params.cliSessionId };
  for await (const file of recordingFiles(requested)) {
    try {
      await using opened = await home.open(file, { symlinks: "reject", hardlinks: "reject" });
      const conversation = await readMetadata(opened.handle, params.abortSignal);
      if (
        matchesConversation(conversation, requested) &&
        conversation.projectHash &&
        !conversation.messages
      ) {
        return { file, position: (await opened.handle.stat()).size };
      }
    } catch {
      params.abortSignal?.throwIfAborted();
    }
  }
  return { position: 0 };
}

export async function readGeminiCliNativeHistory(
  params: GeminiCliHistoryRequest,
): Promise<GeminiCliHistoryResult | undefined> {
  const home = await root(params.homeDir);
  const files = params.start?.file ? [params.start.file] : recordingFiles(params);
  for await (const file of files) {
    try {
      await using opened = await home.open(file, { symlinks: "reject", hardlinks: "reject" });
      if (params.start && !params.start.file) {
        const conversation = await readMetadata(opened.handle, params.abortSignal);
        if (!matchesConversation(conversation, params)) {
          continue;
        }
      }
      const result = await readConversation(opened.handle, params, params.start?.position ?? 0);
      if (result) {
        return result;
      }
    } catch {
      params.abortSignal?.throwIfAborted();
    }
  }
  return undefined;
}
