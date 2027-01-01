import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import type { CliBackendVisitForkHistory } from "openclaw/plugin-sdk/cli-backend";
import { root } from "openclaw/plugin-sdk/file-access-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

type RecordRange = { start: number; end: number };
type NativeMessage = RecordRange & {
  id: string;
  type: unknown;
  timestamp: number;
  userPrompt: boolean;
  hasText: boolean;
  amendments: (RecordRange & { update: number })[];
  inMessages?: number;
};

function hasFunctionResponse(content: unknown): boolean {
  return Array.isArray(content) && content.some((part) => asOptionalRecord(part)?.functionResponse);
}

function setMessageContent(message: NativeMessage, content: unknown) {
  message.userPrompt = message.type === "user" && !hasFunctionResponse(content);
  message.hasText =
    typeof content === "string"
      ? Boolean(content.trim())
      : Array.isArray(content) &&
        content.some((part) => {
          const text = asOptionalRecord(part)?.text;
          return typeof text === "string" && Boolean(text.trim());
        });
}

function messageRecord(
  value: unknown,
  range: RecordRange,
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
    hasText: false,
    amendments: [],
    inMessages,
  };
  setMessageContent(message, record.content);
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

async function* readJsonLines(handle: FileHandle, signal?: AbortSignal) {
  let start = 0;
  let offset = 0;
  let pending: Buffer[] = [];
  for await (const chunk of handle.createReadStream({ autoClose: false, signal })) {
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

async function indexConversation(handle: FileHandle, signal?: AbortSignal) {
  const metadata: Record<string, unknown> = {};
  const messages = new Map<string, NativeMessage>();
  const amend = (value: unknown, range: RecordRange, update: number) => {
    const patch = asOptionalRecord(value);
    const message = typeof patch?.id === "string" ? messages.get(patch.id) : undefined;
    if (!patch || !message) {
      return;
    }
    if (patch.content !== undefined) {
      setMessageContent(message, patch.content);
    }
    if (message.type === "gemini" && Array.isArray(patch.toolCalls)) {
      message.amendments.push({ ...range, update });
    }
  };
  for await (const { raw, ...range } of readJsonLines(handle, signal)) {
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
      const message = messageRecord(record, range);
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
            const message = messageRecord(value, range, index);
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
    ? { nativeId: metadata.sessionId, messages: [...messages.values()] }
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

async function visitConversation(
  handle: FileHandle,
  context: Parameters<CliBackendVisitForkHistory>[0],
  visit: Parameters<CliBackendVisitForkHistory>[1],
): Promise<boolean> {
  const conversation = await indexConversation(handle, context.abortSignal);
  if (conversation?.nativeId !== context.nativeId) {
    return false;
  }
  let turnId: string | undefined;
  const turns = conversation.messages.map((message) => {
    if (message.userPrompt || !turnId) {
      turnId = message.id;
    }
    return turnId;
  });
  const selected = new Map<number, number>();
  const ends = new Map<string, number>();
  for (const turn of context.turns) {
    const index = conversation.messages.findLastIndex(
      (message) =>
        message.type === "gemini" &&
        message.hasText &&
        message.timestamp >= turn.startedAt &&
        message.timestamp <= turn.completedAt,
    );
    if (index >= 0) {
      selected.set(index, turn.index);
      const id = turns[index]!;
      ends.set(id, Math.max(ends.get(id) ?? -1, index));
    }
  }
  if (!selected.size) {
    return false;
  }
  let checkpoint: (RecordRange & { record: unknown }) | undefined;
  for (const [index, source] of conversation.messages.entries()) {
    const id = turns[index]!;
    if (source.type !== "gemini" || index > (ends.get(id) ?? -1)) {
      continue;
    }
    if (
      source.inMessages !== undefined &&
      (checkpoint?.start !== source.start || checkpoint.end !== source.end)
    ) {
      checkpoint = { ...source, record: await readValue(handle, source, context.abortSignal) };
    }
    const record = await readMessage(handle, source, context.abortSignal, checkpoint?.record);
    const content: Record<string, unknown>[] = [];
    for (const value of Array.isArray(record?.toolCalls) ? record.toolCalls : []) {
      const call = asOptionalRecord(value);
      if (!call || typeof call.id !== "string" || !Array.isArray(call.result)) {
        continue;
      }
      const responseParts = hasFunctionResponse(call.result);
      const text = call.result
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
        .join("\n");
      if (text) {
        content.push({
          type: "tool_result",
          tool_use_id: call.id,
          name: typeof call.name === "string" ? call.name : "tool",
          content: text,
          is_error: call.status === "error",
        });
      }
    }
    visit({
      turnId: id,
      replyIndex: selected.get(index),
      content,
      timestamp: Number.isFinite(source.timestamp) ? source.timestamp : undefined,
    });
  }
  return true;
}

async function* recordingFiles(homeDir: string, nativeId: string, signal?: AbortSignal) {
  const geminiDir = path.join(homeDir, ".gemini");
  const tmpDir = path.join(geminiDir, "tmp");
  for (const directory of [geminiDir, tmpDir]) {
    if (!(await fs.lstat(directory)).isDirectory()) {
      return;
    }
  }
  for await (const project of await fs.opendir(tmpDir)) {
    signal?.throwIfAborted();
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
      signal?.throwIfAborted();
      if (
        file.isFile() &&
        file.name.startsWith("session-") &&
        file.name.endsWith("-" + nativeId.slice(0, 8) + ".jsonl")
      ) {
        yield path.join(".gemini", "tmp", project.name, "chats", file.name);
      }
    }
  }
}

export const visitGeminiCliForkHistory: CliBackendVisitForkHistory = async (context, visit) => {
  const homeDir = context.env.GEMINI_CLI_HOME;
  if (!homeDir || !context.turns.length) {
    return false;
  }
  try {
    const home = await root(homeDir);
    for await (const file of recordingFiles(homeDir, context.nativeId, context.abortSignal)) {
      try {
        await using opened = await home.open(file, { symlinks: "reject", hardlinks: "reject" });
        if (await visitConversation(opened.handle, context, visit)) {
          return true;
        }
      } catch {
        context.abortSignal?.throwIfAborted();
      }
    }
  } catch {
    context.abortSignal?.throwIfAborted();
  }
  return false;
};
