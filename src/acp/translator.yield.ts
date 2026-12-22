import { safeParseJsonRecord } from "@openclaw/normalization-core";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeAcceptedSessionSpawnResult } from "../agents/accepted-session-spawn.js";
import type { GatewayClient } from "../gateway/client.js";
import { NESTED_TOOL_ACTIVITY_CUSTOM_TYPE } from "../sessions/nested-tool-activity.js";
import { messageSubagentCompletions } from "../shared/subagent-completion.js";
import { requestChatHistory } from "./translator.replay.js";

type YieldedChildren = Map<string, string>;

function toolResult(message: Record<string, unknown>) {
  if (message.role === "toolResult") {
    return message;
  }
  if (
    message.role === "custom" &&
    message.customType === NESTED_TOOL_ACTIVITY_CUSTOM_TYPE &&
    Array.isArray(message.content)
  ) {
    return message.content.map(asRecord).find((block) => block.type === "toolResult");
  }
  return undefined;
}

function textDetails(result: Record<string, unknown>) {
  const text = Array.isArray(result.content)
    ? result.content.map(asRecord).find((part) => part.type === "text")?.text
    : undefined;
  return typeof text === "string" ? safeParseJsonRecord(text) : undefined;
}

export function hasPendingYield(
  children: YieldedChildren,
  message: Record<string, unknown>,
  silent: boolean,
) {
  // A partial wake can reply with NO_REPLY alone. History hides that text
  // but retains the completion receipt. A later explicit tool result wins.
  if (silent && messageSubagentCompletions(message).length > 0) {
    return true;
  }
  const result = toolResult(message);
  if (result?.toolName !== "sessions_yield" || result.isError === true) {
    return false;
  }
  const { status, pendingChildren } = asRecord(result.details ?? textDetails(result));
  return (
    status === "already_pending" &&
    Array.isArray(pendingChildren) &&
    pendingChildren.some((entry) => {
      const child = asRecord(entry);
      return (
        child.wakeArmed === true &&
        (child.state === "running" || child.state === "completing") &&
        typeof child.runId === "string" &&
        typeof child.childSessionKey === "string" &&
        children.get(child.runId) === child.childSessionKey
      );
    })
  );
}

export function recordYieldedChildren(
  children: YieldedChildren,
  runId: string,
  messages: unknown[],
) {
  for (const entry of messages) {
    const message = asRecord(entry);
    if (asRecord(message["__openclaw"]).runId !== runId) {
      continue;
    }
    const result = toolResult(message);
    if (result?.toolName !== "sessions_spawn") {
      continue;
    }
    const spawn =
      normalizeAcceptedSessionSpawnResult(result) ??
      normalizeAcceptedSessionSpawnResult({ details: textDetails(result) });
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
    return undefined;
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
