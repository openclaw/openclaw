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
    outcome: string;
    providerHints?: readonly string[];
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
        message: [
          action.outcome,
          "If the user asked for a specific task that needs this plugin, continue it with the available tools without asking them to repeat it. Respect any later cancellation.",
          ...(action.providerHints?.length
            ? [
                ...action.providerHints,
                "Briefly explain the relevant provider setup instead of listing suggestions. Distinguish installed from selected. Offer to switch an existing default only when useful. Ask before changing defaults unless already requested; never probe or spend credits just to suggest a provider.",
              ]
            : [
                "If the user only picked the plugin, suggest two or three concise actions they could ask for next. Use the tool descriptions available for this plugin in the current connection. Offer fewer if needed; do not suggest actions that require another account's consent. Do not access private data or perform an action just to suggest it.",
              ]),
        ].join(" "),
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
