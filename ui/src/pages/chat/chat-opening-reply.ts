import { readChatThreadMessageIdentity } from "../../lib/chat/history-message-identity.ts";
import { readLiveTerminalRunId } from "./terminal-message-identity.ts";

export function isOpeningAssistantReply(row: unknown): boolean {
  const identity = readChatThreadMessageIdentity(row);
  return Boolean(identity?.id && identity.role === "assistant");
}

/** Bridge the gap until the same durable rows arrive via WS. Never dedupe by text. */
export function mergeOpeningReply(current: unknown[], reply: unknown[], runId: string): unknown[] {
  const identity = readChatThreadMessageIdentity;
  const key = (row: unknown) => {
    const id = identity(row);
    return id?.id ? JSON.stringify([id.id, id.role]) : undefined;
  };
  const held = new Set(current.map(key));
  const incoming = reply.filter((row) => {
    const id = key(row);
    return id !== undefined && !held.has(id);
  });
  const hasAssistant = reply.some(isOpeningAssistantReply);
  const retained = hasAssistant
    ? current.filter((row) => key(row) || readLiveTerminalRunId(row) !== runId)
    : current;
  if (!incoming.length) {
    return retained.length === current.length ? current : retained;
  }

  const result = [...retained];
  for (const row of incoming) {
    const sequence = identity(row)?.sequence;
    const later =
      sequence == null
        ? -1
        : result.findIndex((held) => (identity(held)?.sequence ?? -Infinity) > sequence);
    if (later < 0) {
      result.push(row);
    } else {
      result.splice(later, 0, row);
    }
  }
  return result;
}
