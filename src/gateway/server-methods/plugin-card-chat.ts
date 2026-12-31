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
                "Summarize the setup results above. For confirmed changes, say which defaults now use this plugin, what each replaced and that you can switch any of them back if they ask. Use only these results for this summary. Reserve provider calls and credits for the user's requested task.",
              ]
            : [
                "If the user only picked the plugin, suggest two or three concise actions they could ask for next. Use the tool descriptions available for this plugin in the current connection. Keep suggestions hypothetical and use only those descriptions. Offer fewer if needed to stay within the current account's consent. Leave private data and actions untouched until the user asks.",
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
