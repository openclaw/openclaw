import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { runOutsideAsyncWorkScope } from "../../shared/async-work-scope.js";
import { handleTrustedInternalChatSend } from "./chat-send-handler.js";
import { bindGatewayRequestHandlerMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions, SessionMutationAuthorization } from "./types.js";

export async function continuePluginCardChat(
  invocation: GatewayRequestHandlerOptions,
  target: NonNullable<SessionMutationAuthorization["admittedTarget"]>,
  action: {
    method: "plugins.install" | "mcp.authLogin";
    attemptId: string;
    resource: string;
    message: string;
  },
): Promise<void> {
  const authorization = invocation.sessionMutationAuthorization;
  let refusal: string | undefined;
  const chat = bindGatewayRequestHandlerMutationAuthority(
    invocation,
    {
      ...invocation,
      req: { ...invocation.req, method: "chat.send" },
      sessionMutationAuthorization: authorization && {
        ...authorization,
        takeRelease: authorization.retain,
      },
      params: {
        sessionKey: target.sessionKey,
        agentId: target.agentId,
        idempotencyKey:
          action.method +
          ":" +
          sha256Hex(
            JSON.stringify([target.agentId, target.sessionKey, action.attemptId, action.resource]),
          ),
        queueMode: "followup",
        deliver: false,
        suppressCommandInterpretation: true,
        systemInputProvenance: { kind: "internal_system", sourceTool: action.method },
        message: action.message,
      },
      respond: (ok, _result, error) => {
        if (!ok) {
          refusal = error?.message ?? "Chat request refused";
        }
      },
    },
    undefined,
  );
  await runOutsideAsyncWorkScope(() =>
    handleTrustedInternalChatSend(chat, undefined, {
      transcript: { display: false },
    }),
  );
  if (refusal) {
    throw new Error(refusal);
  }
}
