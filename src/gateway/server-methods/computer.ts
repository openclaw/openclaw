import {
  computerUseForGateway,
  GATEWAY_SERVER_CAPS,
} from "../../../packages/gateway-protocol/src/frame-guards.js";
import {
  ErrorCodes,
  errorShape,
  validateComputerInvokeParams,
  validateComputerStatusParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { computerRunOwner } from "../desktop/computer-owner.js";
import { readGatewayRequestAdmission } from "../operator-admission.js";
import { OperatorRefusalError } from "../operator-refusal.js";
import { hasCurrentPersonalGatewaySource } from "./gateway-personal-caller.js";
import { respondUnavailableOnThrow } from "./response.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

function resolveComputerCaller(
  options: GatewayRequestHandlerOptions,
  purpose: "status" | "invoke" | "close",
): {
  owner: string;
  signal?: AbortSignal;
  ownerSignal?: AbortSignal;
  assertCurrent: () => void;
} {
  const { client, context, sessionMutationCommitGuard } = options;
  if (
    context.gatewayComputerService?.ownerOnly &&
    !readGatewayRequestAdmission(client).grant.owner
  ) {
    throw new OperatorRefusalError("owner-only", { action: "use the signed-in desktop" });
  }
  const identity = client?.internal?.agentRuntimeIdentity;
  const principal = client?.internal?.remoteIngressPrincipal;
  const discovery = purpose === "status" && client?.internal?.syntheticClient === true;
  if (
    !client ||
    (!client.connId && !principal && !discovery) ||
    (client.internal?.syntheticClient && !identity && !discovery)
  ) {
    throw new Error("Gateway computer requires an authenticated operator or admitted agent run");
  }
  const connId = client.connId;
  const signals = [options.signal, client.connectionSignal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  const signal = signals.length > 0 ? AbortSignal.any(signals) : undefined;
  return {
    owner: identity
      ? computerRunOwner(identity.delegatedAuthority)
      : principal
        ? JSON.stringify(["ingress", principal.bindingId])
        : JSON.stringify([discovery ? "discovery" : "operator", connId]),
    signal,
    ...(!identity && !client.internal?.syntheticClient && client.connectionSignal
      ? { ownerSignal: principal?.signal ?? client.connectionSignal }
      : {}),
    assertCurrent: () => {
      sessionMutationCommitGuard?.();
      signal?.throwIfAborted();
      if (principal && !hasCurrentPersonalGatewaySource(client, context)) {
        throw new Error("Gateway computer requester grant is no longer current");
      }
      if (identity && purpose === "invoke") {
        client.internal?.agentToolCaller?.assertCurrent?.();
      } else if (
        !client.internal?.syntheticClient &&
        connId &&
        context.isConnectionActive?.(connId) === false
      ) {
        throw new Error("Gateway computer requester connection is no longer active");
      }
    },
  };
}

export const computerHandlers: GatewayRequestHandlers = {
  "computer.status": async (options) => {
    const { params, respond, context } = options;
    if (!assertValidParams(params, validateComputerStatusParams, "computer.status", respond)) {
      return;
    }
    await respondUnavailableOnThrow(respond, async () => {
      const caller = resolveComputerCaller(options, "status");
      caller.assertCurrent();
      const result = context.gatewayComputerService
        ? await context.gatewayComputerService.status(params)
        : { available: false, configured: false };
      caller.assertCurrent();
      const client = options.client;
      const supportsSteps =
        client?.internal?.syntheticClient === true ||
        client?.connect.caps?.includes(GATEWAY_SERVER_CAPS.COMPUTER_RUN_STEPS) === true;
      respond(
        true,
        result.computerUse
          ? {
              ...result,
              computerUse: computerUseForGateway(result.computerUse, supportsSteps),
            }
          : result,
      );
    });
  },
  "computer.invoke": async (options) => {
    const { params, respond, context } = options;
    if (!assertValidParams(params, validateComputerInvokeParams, "computer.invoke", respond)) {
      return;
    }
    const service = context.gatewayComputerService;
    if (!service) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, "Gateway computer is unavailable"),
      );
      return;
    }
    await respondUnavailableOnThrow(respond, async () => {
      const purpose =
        params.command === "computer.act" && params.params.action === "__close_execution"
          ? "close"
          : "invoke";
      const caller = resolveComputerCaller(options, purpose);
      caller.assertCurrent();
      const payload = await service.invoke({ ...params, ...caller });
      respond(true, { payload });
    });
  },
};
