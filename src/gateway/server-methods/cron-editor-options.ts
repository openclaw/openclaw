import type { CronAddOptions } from "../../cron/service/job-options.types.js";
import { readGatewayDeviceSourceAuthority } from "../device-revocation.js";
import type { CronCallerScope } from "./cron-caller-scope.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
export function isDirectCronControlUi(
  caller: Pick<GatewayRequestHandlerOptions, "client" | "hasCurrentClientAuthority">,
) {
  const directControlUi =
    caller.client?.internal?.authenticatedControlUi === true &&
    !caller.client.internal.syntheticClient &&
    !caller.client.internal.agentRuntimeIdentity &&
    !caller.client.internal.agentToolCaller &&
    Boolean(caller.client.connId) &&
    readGatewayDeviceSourceAuthority(caller.hasCurrentClientAuthority) !== undefined;
  return directControlUi;
}
export function cronEditorOptions(
  callerScope: CronCallerScope | undefined,
  client: GatewayRequestHandlerOptions["client"],
  operatorCapture: Pick<CronAddOptions, "operatorSource" | "directGatewayCapture"> | undefined,
  operatorSourceExecutionRevision: string | undefined,
) {
  return {
    editorProfileId:
      callerScope?.creatorProfileId ??
      client?.internal?.operatorRunAuthority?.recoverySnapshot?.profileId ??
      client?.authenticatedUserProfile?.profileId ??
      operatorCapture?.operatorSource?.snapshot.profileId,
    ...(operatorCapture?.operatorSource
      ? {
          operatorSource: operatorCapture.operatorSource,
          operatorSourceExecutionRevision,
          directGatewayCapture: operatorCapture.directGatewayCapture,
        }
      : {}),
  };
}
