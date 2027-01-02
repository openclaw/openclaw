import { runWithCronCreatorAuthorityCapability } from "../../agents/cron-creator-authority-context.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { authorizeOperatorScopesForMethod } from "../method-scopes.js";
import { isGatewayUiAdmin } from "../operator-scopes.js";
import { isReplayedUserInput } from "../queued-chat-input-admission.js";
import { createGatewayChatCronCreatorAuthority } from "./chat-cron-creator-authority.js";
import type { ChatSendExternalAuthorityAdmission } from "./chat-send-external-authority-contract.js";
import { handleChatSend } from "./chat-send-handler.js";
import { isDirectGatewayChatUserTurn } from "./cron-creator-authority-admission.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

const externalAuthorityAdmission: ChatSendExternalAuthorityAdmission = {
  allowsDashboardReads: (params) =>
    (params.client?.internal?.authenticatedControlUi === true || isGatewayUiAdmin(params.client)) &&
    authorizeOperatorScopesForMethod("chat.send", params.client?.connect.scopes ?? []).allowed &&
    isDirectGatewayChatUserTurn({
      ...params,
      resolvedSessionKey: params.sessionKey,
      isIncognito: params.isIncognitoEntry || isIncognitoSessionKey(params.sessionKey),
      isDirectExternalUser: true,
    }),
  resolve: (params) => {
    return createGatewayChatCronCreatorAuthority({
      ...params,
      resolvedSessionKey: params.sessionKey,
      isIncognito: params.isIncognitoEntry || isIncognitoSessionKey(params.sessionKey),
      isDirectExternalUser: true,
      isReplayedUserTurn: isReplayedUserInput(params.runId, params.client),
    });
  },
  run: (capability, run, signal) => runWithCronCreatorAuthorityCapability(capability, run, signal),
};

export function handleDirectExternalChatSend(
  options: GatewayRequestHandlerOptions,
  onAdmissionOwned?: () => Promise<boolean>,
): Promise<void> {
  return handleChatSend(options, onAdmissionOwned, externalAuthorityAdmission);
}
