import { readActiveGatewayLockIdentity } from "../infra/gateway-lock.js";
import { awaitWithinDeadline } from "../utils/absolute-deadline.js";
import { mergeGatewayServiceEnv } from "./service-env-merge.js";
import type { GatewayServiceCommandConfig, GatewayServiceEnv } from "./service-types.js";

export function readStartupGatewayOwner(
  env: GatewayServiceEnv,
  command: GatewayServiceCommandConfig,
  deadlineMs: number,
) {
  return awaitWithinDeadline(
    () => {
      const timeoutMs = Math.max(1, Math.ceil(deadlineMs - performance.now()));
      return readActiveGatewayLockIdentity({
        env: mergeGatewayServiceEnv(env, command),
        includeEmbedded: true,
        requireInspection: true,
        timeoutMs,
        signal: AbortSignal.timeout(timeoutMs),
      });
    },
    deadlineMs,
    () => performance.now(),
  );
}
