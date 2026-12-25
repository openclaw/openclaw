import type { AgentActivityItem } from "../../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { unwrapToolCallForDisplay } from "../../../../../src/agents/tool-display-call.js";
import type { GatewaySessionRow } from "../../../api/types.ts";
import type { ToolCard } from "../../../lib/chat/chat-types.ts";
import { hasRecordedResult, projectCheck } from "../../../lib/chat/tool-call-grouping.ts";
import { resolveToolDisplayIdentity } from "../../../lib/chat/tool-display-identity.ts";
import { addressedSession } from "../chat-spawned-subagent.ts";
import type { resolveToolOperation } from "./chat-tool-operation-copy.ts";

export type ActivityHeadline = Pick<
  AgentActivityItem,
  "name" | "commandBearing" | "unpairedCall"
> & {
  compaction?: boolean;
  delivery?: boolean;
  key: string;
  title: string;
  status: AgentActivityItem["status"];
};

export function selectActivityHeadline(
  activity: readonly AgentActivityItem[],
  raw?: {
    cards: ReadonlyMap<AgentActivityItem, ToolCard>;
    operation: typeof resolveToolOperation;
  },
  subagentSessions?: readonly GatewaySessionRow[],
  recordedStopNames?: ReadonlyMap<string, string>,
): ActivityHeadline | undefined {
  const operations = activity.filter((item) => item.kind !== "status");
  const latest = operations.at(-1);
  const urgent = latest?.status === "failed" || latest?.status === "blocked";
  const running = operations.findLast((item) => item.status === "running");
  const operation = urgent ? latest : (running ?? latest);
  if (!operation) {
    return undefined;
  }
  const status = operation.status;
  const card = raw?.cards.get(operation);
  let operationLabel: string | undefined;
  let delivery = false;
  if (card && raw) {
    const call = unwrapToolCallForDisplay(card);
    const toolName = call.name.trim().toLowerCase();
    const settled = hasRecordedResult(operation);
    if (settled && projectCheck(call)) {
      return undefined;
    }
    const addressed = addressedSession(card, subagentSessions, recordedStopNames);
    const outcome =
      status === "completed"
        ? "succeeded"
        : (status ?? (operation.unpairedCall ? "unrecorded" : "unknown"));
    const description = raw.operation(card, outcome, addressed, operation.meta);
    const stopped = status === "blocked" || status === "skipped";
    if ((settled || stopped) && !running && activity.length > 1 && description.delivery) {
      return undefined;
    }
    delivery =
      (outcome === "failed" || outcome === "unknown" || outcome === "blocked") &&
      Boolean(description.delivery);
    operationLabel =
      !delivery &&
      addressed &&
      !addressed.name &&
      !(toolName === "sessions_send" && outcome === "succeeded") &&
      toolName !== "sessions_history" &&
      toolName !== "agents_wait"
        ? operation.title
        : description.label;
  }
  return operation.title.trim()
    ? {
        key: operation.toolCallId ?? operation.itemId,
        title:
          operationLabel ??
          (operation.name === "exec" || !card ? operation.meta : undefined) ??
          (operation.status && operation.title === resolveToolDisplayIdentity(operation.name).label
            ? ""
            : operation.title),
        name: operation.name,
        commandBearing: operation.commandBearing,
        status,
        delivery,
        unpairedCall: operation.unpairedCall,
        compaction: operation.kind === "compaction",
      }
    : undefined;
}
