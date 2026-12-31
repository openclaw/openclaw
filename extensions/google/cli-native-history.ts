import fs from "node:fs/promises";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { root } from "openclaw/plugin-sdk/file-access-runtime";

type NativeMessage = Record<string, unknown> & { id: string };

export type GeminiCliHistoryRequest = {
  homeDir: string;
  cliSessionId: string;
  terminalText?: string;
  startedAt?: number;
  replyIds?: readonly string[];
  maxBytes: number;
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

function messageRecord(value: unknown, includeTools: boolean): NativeMessage | undefined {
  const record = asOptionalRecord(value);
  return record && typeof record.id === "string"
    ? {
        id: record.id,
        type: record.type,
        content: messageText(record.content),
        timestamp: record.timestamp,
        ...(includeTools ? { toolCalls: record.toolCalls } : {}),
      }
    : undefined;
}

function reconstructConversation(raw: string, includeTools: boolean) {
  let metadata: Record<string, unknown> = {};
  const messages = new Map<string, NativeMessage>();
  for (const line of raw.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    let record: Record<string, unknown> | undefined;
    try {
      record = asOptionalRecord(JSON.parse(line));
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
      const message = messageRecord(record, includeTools);
      if (message) {
        messages.set(message.id, message);
      }
    } else if (asOptionalRecord(record.$set)) {
      metadata = { ...metadata, ...asOptionalRecord(record.$set) };
    } else if (typeof record.sessionId === "string" && typeof record.projectHash === "string") {
      metadata = { ...metadata, ...record };
    }
  }
  if (metadata.sessionId && metadata.projectHash && !Array.isArray(metadata.messages)) {
    return { sessionId: metadata.sessionId, messages: [...messages.values()] };
  }
  try {
    const legacy = asOptionalRecord(JSON.parse(raw));
    if (typeof legacy?.sessionId === "string" && Array.isArray(legacy.messages)) {
      return {
        sessionId: legacy.sessionId,
        messages: legacy.messages.flatMap((value) => {
          const message = messageRecord(value, includeTools);
          return message ? [message] : [];
        }),
      };
    }
  } catch {}
  return undefined;
}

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

async function findConversation(params: GeminiCliHistoryRequest) {
  const geminiDir = path.join(params.homeDir, ".gemini");
  const tmpDir = path.join(geminiDir, "tmp");
  for (const directory of [geminiDir, tmpDir]) {
    if (!(await fs.lstat(directory)).isDirectory()) {
      return undefined;
    }
  }
  const candidates: string[] = [];
  let scanned = 0;
  const projects = await fs.opendir(tmpDir);
  for await (const project of projects) {
    params.abortSignal?.throwIfAborted();
    if (++scanned > 10_000) {
      return undefined;
    }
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
      if (++scanned > 10_000) {
        return undefined;
      }
      if (
        file.isFile() &&
        file.name.startsWith("session-") &&
        [".jsonl", ".json"].some((suffix) =>
          file.name.endsWith(`-${params.cliSessionId.slice(0, 8)}${suffix}`),
        )
      ) {
        candidates.push(path.join(".gemini", "tmp", project.name, "chats", file.name));
      }
    }
  }
  const home = await root(params.homeDir);
  const ordered = candidates.toSorted(
    (a, b) => Number(b.endsWith(".jsonl")) - Number(a.endsWith(".jsonl")),
  );
  for (const file of ordered) {
    params.abortSignal?.throwIfAborted();
    const read = await home.read(file, { maxBytes: params.maxBytes }).catch(() => undefined);
    params.abortSignal?.throwIfAborted();
    if (!read) {
      continue;
    }
    const conversation = reconstructConversation(
      read.buffer.toString("utf8"),
      Boolean(params.replyIds?.length),
    );
    if (conversation?.sessionId === params.cliSessionId) {
      return conversation.messages;
    }
  }
  return undefined;
}

export async function readGeminiCliNativeHistory(
  params: GeminiCliHistoryRequest,
): Promise<GeminiCliHistoryResult | undefined> {
  const messages = await findConversation(params);
  if (!messages) {
    return undefined;
  }
  const terminal = messages.at(-1);
  const terminalMessageId =
    params.terminalText?.trim() &&
    terminal?.type === "gemini" &&
    typeof terminal.timestamp === "string" &&
    params.startedAt !== undefined &&
    Date.parse(terminal.timestamp) >= params.startedAt &&
    messageText(terminal.content).trim() === params.terminalText.trim()
      ? terminal.id
      : undefined;
  const toolResults: GeminiCliHistoryResult["toolResults"] = [];
  const selected = new Set(params.replyIds);
  if (selected.size) {
    let pending: Omit<GeminiCliHistoryResult["toolResults"][number], "externalId">[] = [];
    for (const message of messages) {
      params.abortSignal?.throwIfAborted();
      if (message.type === "user") {
        pending = [];
      }
      if (message.type !== "gemini") {
        continue;
      }
      for (const value of Array.isArray(message.toolCalls) ? message.toolCalls : []) {
        const call = asOptionalRecord(value);
        if (!call || typeof call.id !== "string" || !Array.isArray(call.result)) {
          continue;
        }
        const text = call.result
          .flatMap((part: unknown) => {
            const block = asOptionalRecord(part);
            const response = asOptionalRecord(block?.functionResponse)?.response;
            return response !== undefined
              ? [typeof response === "string" ? response : JSON.stringify(response)]
              : typeof block?.text === "string"
                ? [block.text]
                : [];
          })
          .join("\n");
        if (text) {
          pending.push({
            toolCallId: call.id,
            toolName: typeof call.name === "string" ? call.name : "tool",
            text,
            isError: call.status === "error",
            timestamp: typeof call.timestamp === "string" ? Date.parse(call.timestamp) || 0 : 0,
          });
        }
      }
      if (selected.has(message.id)) {
        toolResults.push(...pending.map((result) => ({ ...result, externalId: message.id })));
        pending = [];
      }
    }
  }
  return { terminalMessageId, toolResults };
}
