import { getRpcSourceIdentity } from "../../sessions/session-controller.rpc-sources.js";
import { recordCronDashboardReadOrigin } from "../cron-creator-authority-grant.js";
import { withRepositoryChatDispatch } from "../repository-dispatch.js";
import type { StartChatDispatchParams } from "./chat-send-agent-dispatch.types.js";
import { isDirectGatewayUserClient } from "./cron-creator-authority-admission.js";

/** External input carries only its current caller's capabilities into execution. */
export function runChatSendExternalDispatch<T>(
  params: StartChatDispatchParams,
  dispatch: () => Promise<T>,
): Promise<T> {
  const { externalAuthorityAdmission, cronCreatorAuthority, assertDashboardReadCurrent } = params;
  if (cronCreatorAuthority && externalAuthorityAdmission && assertDashboardReadCurrent) {
    recordCronDashboardReadOrigin(cronCreatorAuthority);
  }
  const run = () =>
    cronCreatorAuthority && externalAuthorityAdmission
      ? externalAuthorityAdmission.run(
          cronCreatorAuthority,
          dispatch,
          params.admission.activeRunAbort.controller.signal,
        )
      : dispatch();
  const assertRepositoryCurrent =
    params.request.goalContinuation && isDirectGatewayUserClient(params.client)
      ? params.admission.operatorAuthority &&
        (() => params.admission.activeRunAbort.controller.signal.throwIfAborted())
      : externalAuthorityAdmission && assertDashboardReadCurrent;
  return assertRepositoryCurrent
    ? withRepositoryChatDispatch(
        {
          client: params.client,
          agentId: params.session.agentId,
          sessionKey: params.session.sessionKey,
          getSessionId: () => getRpcSourceIdentity(params.admission.sourceRef).sessionId,
          runId: params.session.clientRunId,
          assertCurrent: assertRepositoryCurrent,
        },
        run,
      )
    : run();
}
