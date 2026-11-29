import { validateChatAbortParams } from "../../../packages/gateway-protocol/src/index.js";
import { formatStopRequest } from "../control-plane-audit.js";
import { captureChatAbortAuthority } from "./chat-abort-authorization.js";
import { handleChatAbortRequest, respondStopContention } from "./chat-abort-handler.js";
import { stopWholeSession } from "./sessions-abort.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

/**
 * `chat.abort`: an exact `runId` stops that run and its children. Without one, it is a
 * whole-session Stop, the same as `sessions.abort`, so it also stops the session's
 * subagents, a dormant target subagent and a yielded parent. An invited participant keeps
 * participation authority: they stop only their own runs, and their Stop cancels no
 * subagents, so their run-less Stop stays on the run handler's session path.
 */
export async function handleChatAbortRpc(options: GatewayRequestHandlerOptions): Promise<void> {
  const { params } = options;
  // A session fence or pending-input discard needs an exact run; the run handler refuses it.
  if (
    !validateChatAbortParams(params) ||
    params.runId !== undefined ||
    params.sessionId !== undefined ||
    params.discardPendingInput !== undefined ||
    captureChatAbortAuthority(options).requester.participationOnly
  ) {
    await handleChatAbortRequest(options);
    return;
  }
  options.context.logGateway.info(formatStopRequest("chat.abort", options.client, params));
  await respondStopContention(options.respond, () =>
    stopWholeSession(
      options,
      {
        method: "chat.abort",
        key: params.sessionKey,
        agentId: params.agentId,
        userInitiated: params.userInitiated,
        preserveSideRuns: params.preserveSideRuns,
      },
      (runIds, aborted, warning) => ({
        ok: true,
        aborted,
        runIds: [...runIds],
        ...(warning ? { warning } : {}),
      }),
    ),
  );
}
