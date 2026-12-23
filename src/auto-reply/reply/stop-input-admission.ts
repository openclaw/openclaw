import { readChannelContextGatewayContextResolver } from "../../channels/message-access/admission-evidence.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isPendingChatRecovery } from "../../infra/operator-authority-error.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { captureWaitingRestartTurns } from "../../sessions/session-restart-waiting-turns.js";
import { resolveCommandAuthorizationAsync } from "../command-auth.js";
import { resolveCommandBody } from "../command-turn-context.js";
import type { MsgContext } from "../templating.js";
import { isAbortRequestText } from "./abort-primitives.js";
import { stripMentions } from "./mentions.js";

export function waitForInputOrStop(
  admit: () => Promise<void> | undefined,
  target: {
    ctx: MsgContext;
    sessionKey: string | undefined;
    agentId: string;
    readConfig: () => OpenClawConfig;
  },
): Promise<void> | undefined {
  const { ctx, sessionKey, agentId, readConfig } = target;
  const isWaiting = () =>
    captureWaitingRestartTurns(
      { sessionKeys: [sessionKey], agentId },
      readChannelContextGatewayContextResolver(ctx) ??
        getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
    ).turns.length > 0;
  const isAuthorizedStop = async () => {
    const cfg = readConfig();
    const body = resolveCommandBody(ctx) ?? "";
    const text = ctx.ChatType === "group" ? stripMentions(body, ctx, cfg, agentId) : body;
    return (
      isAbortRequestText(text) &&
      (
        await resolveCommandAuthorizationAsync({
          ctx,
          cfg,
          commandAuthorized: ctx.CommandAuthorized === true,
        })
      ).isAuthorizedSender
    );
  };
  if (isWaiting()) {
    return isAuthorizedStop().then((stop) => (stop ? undefined : admit()));
  }
  return admit()?.catch(async (error: unknown) => {
    if (!isPendingChatRecovery(error) || !isWaiting() || !(await isAuthorizedStop())) {
      throw error;
    }
  });
}
