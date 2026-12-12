import {
  currentExecRequestOwners,
  execRequestAbortSignal,
  withExecRequestInvocation,
} from "../../infra/exec-request-context.js";
import { readSessionWorkStart } from "../session-work-start.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export function withGatewayRequestExecCustody<T>(
  request: Pick<
    GatewayRequestHandlerOptions,
    | "req"
    | "client"
    | "signal"
    | "hasCurrentClientAuthority"
    | "sessionMutationCommitGuard"
    | "sessionAccessAuthority"
    | "sessionMutationAuthorization"
  >,
  run: (
    assertCurrent: () => void,
    signal: AbortSignal | undefined,
    assertPreparationCurrent: () => void,
  ) => Promise<T>,
): Promise<T> {
  const { client } = request;
  const authority = client?.internal?.operatorRunAuthority;
  const profileId = authority?.profileId ?? client?.authenticatedUserProfile?.profileId;
  const gatewayAccessGrant =
    authority?.gatewayAccessGrant ?? client?.internal?.operatorAccessAuthority?.gatewayAccessGrant;
  const target =
    request.sessionAccessAuthority?.target ?? request.sessionMutationAuthorization?.admittedTarget;
  const start = readSessionWorkStart(target);
  const requestAuthority = readGatewayRequestMutationAuthority(request);
  const assertSourceCurrent = () => {
    request.signal?.throwIfAborted();
    start?.assertTargetCurrent();
    requestAuthority.assertPreparationCurrent();
  };
  assertSourceCurrent();
  return withExecRequestInvocation(
    {
      ...(target
        ? { agentId: target.agentId, sessionKey: target.sessionKey, sessionId: target.sessionId }
        : {}),
      ownerConnId: client?.connId,
      initiatingPersonalOperator: authority,
      ...(start?.storePath ? { storePath: start.storePath } : {}),
      ...(start?.workerRequester
        ? { workerRequester: start.workerRequester }
        : profileId
          ? {
              workerRequester: { profileId, ...(gatewayAccessGrant ? { gatewayAccessGrant } : {}) },
            }
          : {}),
    },
    request.signal,
    () => {
      const signal = execRequestAbortSignal(currentExecRequestOwners(), request.signal);
      const assertPreparationCurrent = () => {
        signal?.throwIfAborted();
        assertSourceCurrent();
      };
      return run(
        () => {
          assertPreparationCurrent();
          requestAuthority.assertCurrent();
        },
        signal,
        assertPreparationCurrent,
      );
    },
    assertSourceCurrent,
  );
}
