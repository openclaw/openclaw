import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { GatewayProtocolRequestTimeoutError } from "../../../packages/gateway-client/src/protocol-request.js";
import { parseGatewayPortEnvValue } from "../../config/paths.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { CallGatewayOptions } from "../../gateway/call.js";
import { createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
  type GatewayClientMode,
  type GatewayClientName,
} from "../../utils/message-channel.js";

export const loadMessageGatewayRuntime = createLazyRuntimeModule(
  () => import("./message.gateway.runtime.js"),
);

export const GATEWAY_SEND_RECONCILIATION_TIMEOUT_MS = 60_000;

export async function isUnsettledGatewayRequestTimeout(error: unknown): Promise<boolean> {
  if (error instanceof GatewayProtocolRequestTimeoutError) {
    return error.requestSent;
  }
  if (!(error instanceof Error) || error.name !== "GatewayTransportError") {
    return false;
  }
  const { isGatewayTransportError } = await loadMessageGatewayRuntime();
  return (
    isGatewayTransportError(error) && error.kind === "timeout" && error.requestDispatched === true
  );
}

export async function resolveGatewayIdempotencyKey(idempotencyKey?: string): Promise<string> {
  if (idempotencyKey) {
    return idempotencyKey;
  }
  const { randomIdempotencyKey } = await loadMessageGatewayRuntime();
  return randomIdempotencyKey();
}

export type OutboundGatewayRequest = Pick<
  CallGatewayOptions,
  "method" | "params" | "timeoutMs" | "signal"
>;

export type OutboundGatewayRequestContext = {
  sourceReplyFinal?: boolean;
  sourceReplyToolCallId?: string;
};

export type OutboundMessageGatewayOptionsInput = Pick<
  CallGatewayOptions,
  "config" | "localPortOverride" | "ignoreEnvUrlOverride" | "tlsFingerprint"
> & {
  url?: string;
  token?: string;
  timeoutMs?: number;
  clientName?: GatewayClientName;
  clientDisplayName?: string;
  mode?: GatewayClientMode;
  request?: <T>(
    request: OutboundGatewayRequest,
    context?: OutboundGatewayRequestContext,
  ) => Promise<T>;
  resolveAgentRuntimeIdentityToken?: () => Promise<string | undefined>;
};

export async function hasExplicitMessageGateway(
  gateway?: OutboundMessageGatewayOptionsInput,
): Promise<boolean> {
  if (
    gateway?.request ||
    gateway?.localPortOverride !== undefined ||
    parseGatewayPortEnvValue(process.env.OPENCLAW_GATEWAY_PORT) !== null
  ) {
    return true;
  }
  const { isImplicitLocalGatewayTarget } = await loadMessageGatewayRuntime();
  return !(await isImplicitLocalGatewayTarget(resolveOutboundMessageGatewayOptions(gateway)));
}

export function resolveOutboundMessageGatewayOptions(gateway?: OutboundMessageGatewayOptionsInput) {
  const clientName = gateway?.clientName ?? GATEWAY_CLIENT_NAMES.CLI;
  const mode = gateway?.mode ?? GATEWAY_CLIENT_MODES.CLI;
  const url =
    mode === GATEWAY_CLIENT_MODES.BACKEND || clientName === GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT
      ? undefined
      : gateway?.url;
  return {
    config: gateway?.config,
    localPortOverride: gateway?.localPortOverride,
    ignoreEnvUrlOverride: gateway?.ignoreEnvUrlOverride,
    tlsFingerprint: gateway?.tlsFingerprint,
    url,
    token: gateway?.token,
    timeoutMs: resolveTimerTimeoutMs(
      gateway?.timeoutMs,
      resolveTimeoutMs("infra.message-gateway-options.outbound-message-gateway-options", 10_000),
    ),
    clientName,
    clientDisplayName: gateway?.clientDisplayName,
    mode,
  };
}
