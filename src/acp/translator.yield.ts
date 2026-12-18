import { safeParseJsonRecord } from "@openclaw/normalization-core";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeAcceptedSessionSpawnResult } from "../agents/accepted-session-spawn.js";
import type { GatewayClient } from "../gateway/client.js";
import { messageSubagentCompletions } from "../shared/subagent-completion.js";
import { requestChatHistory } from "./translator.replay.js";

type YieldedChildren = Map<string, string>;

export function recordYieldedChildren(
  children: YieldedChildren,
  runId: string,
  messages: unknown[],
) {
  for (const entry of messages) {
    const message = asRecord(entry);
    if (
      message.role !== "toolResult" ||
      message.toolName !== "sessions_spawn" ||
      asRecord(message["__openclaw"]).runId !== runId
    ) {
      continue;
    }
    const text = Array.isArray(message.content)
      ? message.content.map(asRecord).find((part) => part.type === "text")?.text
      : undefined;
    const spawn =
      normalizeAcceptedSessionSpawnResult(message) ??
      normalizeAcceptedSessionSpawnResult({
        details: typeof text === "string" ? safeParseJsonRecord(text) : undefined,
      });
    if (spawn?.expectsCompletionMessage) {
      children.set(spawn.runId, spawn.childSessionKey);
    }
  }
}

export function takeYieldSuccessor(children: YieldedChildren, entry: unknown): string | undefined {
  const metadata = asRecord(asRecord(entry)["__openclaw"]);
  if (
    asRecord(metadata.continuation).source !== "subagent" ||
    typeof metadata.runId !== "string" ||
    !metadata.runId
  ) {
    return;
  }
  let matched = false;
  for (const child of messageSubagentCompletions(entry)) {
    if (children.get(child.runId) === child.sessionKey) {
      children.delete(child.runId);
      matched = true;
    }
  }
  return matched ? metadata.runId : undefined;
}

type HistoryPage = {
  messages?: unknown[];
  sessionId?: string;
  hasMore?: boolean;
  nextOffset?: number;
};

export async function readYieldHistory(
  gateway: GatewayClient,
  sessionKey: string,
  originalId: string,
  signal?: AbortSignal,
) {
  const pages: unknown[][] = [];
  let offset: number | undefined;
  let sessionId: string | undefined;
  for (let i = 0; i < 10; i++) {
    const page = await requestChatHistory<HistoryPage>(
      gateway,
      {
        sessionKey,
        limit: 200,
        ...(offset === undefined ? {} : { offset }),
      },
      signal,
    );
    if (sessionId && sessionId !== page.sessionId) {
      throw new Error("Session changed during yield recovery");
    }
    sessionId = page.sessionId;
    const messages = page.messages ?? [];
    const start = messages.findIndex((row) => {
      const message = asRecord(row);
      return (
        message.role === "user" &&
        asRecord(message["__openclaw"]).idempotencyKey === originalId + ":user"
      );
    });
    pages.unshift(messages.slice(start + 1));
    if (start >= 0 || !page.hasMore) {
      return pages.flat();
    }
    if (
      typeof page.nextOffset !== "number" ||
      !Number.isSafeInteger(page.nextOffset) ||
      page.nextOffset <= (offset ?? 0)
    ) {
      break;
    }
    offset = page.nextOffset;
  }
  throw new Error("Incomplete history during yield recovery");
}
