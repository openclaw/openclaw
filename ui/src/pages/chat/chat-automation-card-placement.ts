import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { messageSubagentCompletions } from "../../../../src/shared/subagent-completion.js";
import { AutomationCreationCardBlock } from "../../lib/chat/automation-creation-card.ts";
import type { ChatItem } from "../../lib/chat/chat-types.ts";
import { readChatThreadMessageIdentity } from "../../lib/chat/history-message-identity.ts";
import { normalizeRoleForGrouping } from "../../lib/chat/message-normalizer.ts";

function automationCardRunId(item: ChatItem): string | null | undefined {
  if (item.kind !== "message") {
    return undefined;
  }
  const message = asRecord(item.message);
  const content = message?.content;
  return Array.isArray(content) && content[0] instanceof AutomationCreationCardBlock
    ? (normalizeOptionalString(message?.runId) ?? null)
    : undefined;
}

/** The turn's answer, tool, and nested-tool rows; any input, notice, or live progress ends it. */
function continuesTurn(item: ChatItem, runId: string | null): boolean {
  if (item.kind === "stream") {
    return true;
  }
  if (item.kind === "notice") {
    return item.activityBoundary === true;
  }
  if (item.kind !== "message" || item.startsTurn) {
    return false;
  }
  const identity = readChatThreadMessageIdentity(item.message);
  const role = normalizeRoleForGrouping(identity?.role ?? "");
  return (
    role !== "user" &&
    role !== "system" &&
    !(runId && identity?.runId && identity.runId !== runId) &&
    messageSubagentCompletions(item.message).length === 0
  );
}

/** Saved automations close the turn that created them, after its final answer. */
export function placeAutomationCardsAtTurnEnd(items: ChatItem[]): ChatItem[] {
  if (!items.some((item) => automationCardRunId(item) !== undefined)) {
    return items;
  }
  const placed: ChatItem[] = [];
  let pending: ChatItem[] = [];
  let pendingRunId: string | null = null;
  for (const item of items) {
    const cardRunId = automationCardRunId(item);
    if (cardRunId !== undefined) {
      pendingRunId = pending.length ? pendingRunId : cardRunId;
      pending.push(item);
      continue;
    }
    if (pending.length && !continuesTurn(item, pendingRunId)) {
      placed.push(...pending);
      pending = [];
    }
    placed.push(item);
  }
  placed.push(...pending);
  return placed;
}
