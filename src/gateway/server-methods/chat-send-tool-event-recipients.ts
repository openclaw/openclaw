import {
  isRpcSourceActive,
  listRpcSourceEntriesForTarget,
} from "../../sessions/session-controller.rpc-sources.js";
import { resolveAgentTurnRunObserver } from "../agent-turn/principal.js";
import {
  captureGatewayScopeMatcher,
  captureRuntimeSessionTarget,
} from "../session-runtime-scope.js";
import type { StartChatDispatchParams } from "./chat-send-agent-dispatch.types.js";

export function registerChatSendToolEventRecipients(
  params: Pick<StartChatDispatchParams, "client" | "context"> &
    Pick<StartChatDispatchParams["session"], "sessionKey" | "selectedAgent" | "storePath">,
  runId: string,
): void {
  const { client, context, sessionKey, selectedAgent, storePath } = params;
  const observeRun = resolveAgentTurnRunObserver({
    principal: client,
    registerToolEventRecipient: context.registerToolEventRecipient,
  });
  if (observeRun) {
    observeRun(runId);
    // Register for any other active runs *in the same chat* so late-joining clients
    // (e.g. page refresh mid-response) receive in-progress tool events without
    // leaking cross-session data.
    if (selectedAgent.agentId === undefined) {
      return;
    }
    const matchesGateway = captureGatewayScopeMatcher(context.resolveGatewayContext);
    const chat = captureRuntimeSessionTarget(
      { storePath },
      { sessionKey, agentId: selectedAgent.agentId },
    );
    for (const [activeRunId, active] of listRpcSourceEntriesForTarget(chat)) {
      if (activeRunId !== runId && matchesGateway(active.input) && isRpcSourceActive(active)) {
        observeRun(activeRunId);
      }
    }
  }
}
