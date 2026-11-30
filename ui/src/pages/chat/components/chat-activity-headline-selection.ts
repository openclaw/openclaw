import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentActivityItem } from "../../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { unwrapToolCallForDisplay } from "../../../../../src/agents/tool-display-call.js";
import { AUTOMATIONS_TOOL_NAME } from "../../../../../src/agents/tools/automations-tool-name.js";
import type { GatewaySessionRow } from "../../../api/types.ts";
import type { ToolCard } from "../../../lib/chat/chat-types.ts";
import { resolveToolDisplayIdentity } from "../../../lib/chat/tool-display-identity.ts";
import { addressedSession } from "../chat-spawned-subagent.ts";
import { catalogToolOperation } from "./chat-tool-operation-copy.ts";
import { resolveToolOperationLabel } from "./chat-tool-row-presentation.ts";

export type ActivityHeadline = Pick<AgentActivityItem, "name" | "commandBearing"> & {
  compaction?: boolean;
  key: string;
  title: string;
  status: AgentActivityItem["status"];
};

/** Select the recorded operation; execution containers never replace a child's action. */
export function selectActivityHeadline(
  activity: readonly AgentActivityItem[],
  preparedByCard: ReadonlyMap<ToolCard, AgentActivityItem>,
  subagentSessions?: readonly GatewaySessionRow[],
  recordedStopNames?: ReadonlyMap<string, string>,
): ActivityHeadline | undefined {
  const latest = activity.at(-1);
  const urgent = latest?.status === "failed" || latest?.status === "blocked";
  const operation = urgent
    ? latest
    : (activity.findLast((item) => item.status === "running") ?? latest);
  if (!operation) {
    return undefined;
  }
  const status = operation.status;
  // The latest prepared outcome owns the headline even when the raw card lags.
  const callId = operation.toolCallId;
  let operationLabel: string | undefined;
  let hasRawCard = false;
  if (callId) {
    for (const [card, recorded] of preparedByCard) {
      if (recorded !== operation) {
        continue;
      }
      hasRawCard = true;
      const addressed = addressedSession(card, subagentSessions, recordedStopNames);
      const call = unwrapToolCallForDisplay(card);
      const toolName = call.name.trim().toLowerCase();
      const outcome = status === "completed" ? "succeeded" : (status ?? "unknown");
      operationLabel =
        (toolName === AUTOMATIONS_TOOL_NAME
          ? catalogToolOperation(card, outcome)?.label
          : undefined) ??
        (addressed &&
        !addressed.name &&
        toolName !== "sessions_history" &&
        toolName !== "agents_wait"
          ? operation.title
          : resolveToolOperationLabel(card, outcome, addressed, operation.meta));
      if (
        outcome === "running" &&
        asNullableRecord(call.args)?.dryRun !== true &&
        operationLabel === resolveToolDisplayIdentity(toolName).label
      ) {
        operationLabel = catalogToolOperation(card, outcome, addressed)?.label ?? operationLabel;
      }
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
