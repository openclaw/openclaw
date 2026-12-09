import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { authorizeOperatorScopesForMethod } from "../method-scopes.js";
import { isGatewayUiAdmin } from "../operator-scopes.js";
import { chatCronAdmission } from "./chat-send-external-authority-contract.js";
import { handleChatSend } from "./chat-send-handler.js";
import { isDirectGatewayUserClient } from "./cron-creator-authority-admission.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

const externalAuthorityAdmission = chatCronAdmission(
  false,
  (params) =>
    (params.client?.internal?.authenticatedControlUi === true || isGatewayUiAdmin(params.client)) &&
    authorizeOperatorScopesForMethod("chat.send", params.client?.connect.scopes ?? []).allowed &&
    isDirectGatewayUserClient(params.client) &&
    !params.hasExplicitOrigin &&
    !params.isSystemGenerated &&
    !params.hasRestoredCronContinuation &&
    params.turnKind === "main" &&
    !params.inputProvenance &&
    (!params.spawnedBy ||
      (params.isUncontrolledDashboardChild === true &&
        params.client?.internal?.authenticatedControlUi === true &&
        !params.isIncognitoEntry &&
        !isIncognitoSessionKey(params.sessionKey))),
);

/** Authenticated external chat entry; internal re-entry must call handleChatSend directly. */
export function handleDirectExternalChatSend(
  options: GatewayRequestHandlerOptions,
  onAdmissionOwned?: () => Promise<boolean>,
): Promise<void> {
  return handleChatSend(options, onAdmissionOwned, externalAuthorityAdmission);
}
