import { attachPluginCommandCreation } from "../../cron/plugin-command-creation.js";
import type { CronStreamExecPolicy } from "../../cron/stream-exec-authority.js";
import { GatewayClientRequestError } from "../../gateway/client.js";
import {
  CALLER_AUTOMATION_METHODS,
  attachCronStreamExecPolicy,
  revokeCronCreatorAuthorityGrant,
} from "../../gateway/cron-creator-authority-grant.js";
import type {
  bindCronManagementGrant,
  bindCronRequesterGrant,
} from "../cron-creator-authority-context.js";
import { assertCronStreamExecPolicyWithoutApproval } from "./cron-tool-write.js";
import { hasInProcessGatewayToolCaller } from "./gateway-caller-availability.js";
import {
  getGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "./gateway-caller-context.js";
import { callGatewayTool } from "./gateway.js";

export function createCronToolGatewayCaller({
  managementAuthority,
  requesterAuthority,
  personalReminder,
  operationSignal,
  readStreamExecPolicy,
  onEffectsStart,
  assertCurrent,
}: {
  managementAuthority: ReturnType<typeof bindCronManagementGrant>;
  requesterAuthority: ReturnType<typeof bindCronRequesterGrant>;
  personalReminder?: boolean;
  operationSignal?: AbortSignal;
  readStreamExecPolicy: () => CronStreamExecPolicy | undefined;
  onEffectsStart?: () => void;
  assertCurrent?: () => void;
}): typeof callGatewayTool {
  return async <T>(...request: Parameters<typeof callGatewayTool>) => {
    operationSignal?.throwIfAborted();
    assertCurrent?.();
    if (request[0] === "cron.add" || request[0] === "cron.update") {
      onEffectsStart?.();
    }
    const identity = getGatewayToolCallerIdentity();
    if (request[0] === "cron.run" && identity?.readOnly) {
      throw new Error("Running automations is not allowed from a read-only turn.");
    }
    const grant = managementAuthority?.mint(request[0], operationSignal);
    const requesterGrant =
      !grant &&
      !identity?.cronCreatorAuthorityGrant &&
      (request[0] === "cron.add" ||
        request[0] === "cron.update" ||
        request[0] === "cron.get" ||
        request[0] === "cron.list" ||
        request[0] === "cron.run" ||
        request[0] === "cron.runs" ||
        (personalReminder && CALLER_AUTOMATION_METHODS.some((method) => method === request[0])))
        ? (requesterAuthority ?? identity?.mintCronRequesterGrant)?.(operationSignal)
        : undefined;
    if (personalReminder && !requesterGrant && !identity?.cronCreatorAuthorityGrant) {
      throw new Error("Personal reminder requester authority is no longer active.");
    }
    if ((grant || requesterGrant) && !identity) {
      throw new Error(
        "Automation management requires the active configured channel owner or Control UI administrator turn.",
      );
    }
    const streamExecPolicy = readStreamExecPolicy();
    if (streamExecPolicy && (request[0] === "cron.add" || request[0] === "cron.update")) {
      const policyGrant = grant ?? requesterGrant ?? identity?.cronCreatorAuthorityGrant;
      if (policyGrant) {
        attachCronStreamExecPolicy(policyGrant, streamExecPolicy);
      } else {
        await assertCronStreamExecPolicyWithoutApproval(streamExecPolicy);
      }
    }
    operationSignal?.throwIfAborted();
    assertCurrent?.();
    request[2] = attachPluginCommandCreation(
      request[0],
      request[2],
      hasInProcessGatewayToolCaller(),
    );
    try {
      const result =
        (grant || requesterGrant) && identity
          ? await withGatewayToolCallerIdentity(
              {
                ...identity,
                ...(grant ? { cronManagementGrant: grant } : {}),
                ...(requesterGrant ? { cronCreatorAuthorityGrant: requesterGrant } : {}),
              },
              () => callGatewayTool<T>(...request),
            )
          : await callGatewayTool<T>(...request);
      operationSignal?.throwIfAborted();
      assertCurrent?.();
      return result;
    } finally {
      if (requesterGrant) {
        revokeCronCreatorAuthorityGrant(requesterGrant.token);
      }
    }
  };
}

export function isOlderGatewayRejectingParam(
  error: unknown,
  method: string,
  param: string,
): boolean {
  return (
    error instanceof GatewayClientRequestError &&
    error.gatewayCode === "INVALID_REQUEST" &&
    error.message.includes(`invalid ${method} params`) &&
    error.message.includes(`unexpected property '${param}'`)
  );
}
