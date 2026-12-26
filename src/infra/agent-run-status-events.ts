import type { ChatRunStartupPhase } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { emitAgentEvent } from "./agent-events.js";

export function emitAgentRunStatusEvent(params: {
  runId: string;
  phase: ChatRunStartupPhase | "running_tool";
  reason?: "device";
  sessionKey?: string;
  agentId?: string;
}) {
  emitAgentEvent({
    runId: params.runId,
    stream: "run_status",
    data: { phase: params.phase, ...(params.reason ? { reason: params.reason } : {}) },
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    ...(params.agentId ? { agentId: params.agentId } : {}),
  });
}
