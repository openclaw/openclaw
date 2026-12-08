import type { AgentActivityItem } from "../../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { unwrapToolCallForDisplay } from "../../../../../src/agents/tool-display-call.js";
import type { GatewaySessionRow } from "../../../api/types.ts";
import type { ToolCard } from "../../../lib/chat/chat-types.ts";
import { resolveToolDisplayIdentity } from "../../../lib/chat/tool-display-identity.ts";
import { addressedSession } from "../chat-spawned-subagent.ts";
import type { resolveToolOperationLabel } from "./chat-tool-operation-copy.ts";

export type ActivityHeadline = Pick<AgentActivityItem, "name" | "commandBearing"> & {
  compaction?: boolean;
  key: string;
  title: string;
  status: AgentActivityItem["status"];
};

/** Select the recorded operation; execution containers never replace a child's action. */
export function selectActivityHeadline(
  activity: readonly AgentActivityItem[],
  raw?: {
    preparedByCard: ReadonlyMap<ToolCard, AgentActivityItem>;
    label: typeof resolveToolOperationLabel;
  },
  subagentSessions?: readonly GatewaySessionRow[],
  recordedStopNames?: ReadonlyMap<string, string>,
): ActivityHeadline | undefined {
  // Status notes describe the run, not an operation, so they never own the headline.
  const operations = activity.filter((item) => item.kind !== "status");
  const latest = operations.at(-1);
  const urgent = latest?.status === "failed" || latest?.status === "blocked";
  const operation = urgent
    ? latest
    : (operations.findLast((item) => item.status === "running") ?? latest);
  if (!operation) {
    return undefined;
  }
  const status = operation.status;
  // The latest prepared outcome owns the headline even when the raw card lags.
  const callId = operation.toolCallId;
  let operationLabel: string | undefined;
  let hasRawCard = false;
  if (callId && raw) {
    for (const [card, recorded] of raw.preparedByCard) {
      if (recorded !== operation) {
        continue;
      }
      hasRawCard = true;
      const addressed = addressedSession(card, subagentSessions, recordedStopNames);
      const toolName = unwrapToolCallForDisplay(card).name.trim().toLowerCase();
      const outcome =
        status === "completed"
          ? "succeeded"
          : (status ?? (operation.unpairedCall ? "unrecorded" : "unknown"));
      operationLabel =
        addressed &&
        !addressed.name &&
        toolName !== "sessions_history" &&
        toolName !== "agents_wait"
          ? operation.title
          : raw.label(card, outcome, addressed, operation.meta);
      if (operationLabel) {
        break;
      }
    }
  }
  return operation.title.trim()
    ? {
        key: operation.toolCallId ?? operation.itemId,
        title:
          operationLabel ??
          (operation.name === "exec" || !hasRawCard ? operation.meta : undefined) ??
          (operation.status && operation.title === resolveToolDisplayIdentity(operation.name).label
            ? ""
            : operation.title),
        name: operation.name,
        commandBearing: operation.commandBearing,
        status: urgent ? status : operation.status,
        compaction: operation.kind === "compaction",
      }
    : undefined;
}
