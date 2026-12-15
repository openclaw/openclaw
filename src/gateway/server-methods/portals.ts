import {
  ErrorCodes,
  errorShape,
  type PortalSummary,
  validatePortalCloseParams,
  validatePortalListParams,
  validatePortalOpenParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveConversationCapabilityProfile } from "../../agents/conversation-capability-profile.js";
import { isConversationToolAllowed } from "../../agents/conversation-tool-policy-pipeline.js";
import { assertGatewayToolActionAllowed } from "../../agents/gateway-tool-policy.js";
import { getGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { getGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-state.js";
import { admitGatewayPortalOpen, readGatewayRequestAdmission } from "../operator-admission.js";
import { OperatorRefusalError } from "../operator-refusal.js";
import { ADMIN_SCOPE, WRITE_SCOPE } from "../operator-scopes.js";
import {
  createPortalOperations,
  redactPortalSummary,
  type GatewayPortalService,
} from "../portals/portal-service.js";
import { captureSessionPortalTarget } from "../worker-environments/session-portal-target.js";
import { captureSessionEnvironmentToolPolicy } from "./environments.session-tool-policy.js";
import { resolveSessionEnvironmentCaller } from "./environments.session.js";
import { broadcastPortalChange, sessionPortalHandlers } from "./portals.session.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers, RespondFn } from "./types.js";
import { defineValidatedGatewayMethod } from "./validation.js";

function requirePortalService(
  context: Parameters<GatewayRequestHandlers[string]>[0]["context"],
  respond: RespondFn,
) {
  const service = context.portalService;
  if (!service) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "portals unavailable"));
  }
  return service;
}

async function portalOperations(
  options: GatewayRequestHandlerOptions,
  service: GatewayPortalService,
  environmentId?: string,
  openingPort?: number,
) {
  const opening = openingPort !== undefined;
  const admission = readGatewayRequestAdmission(options.client);
  const configuredPermanent = opening && !environmentId && service.isPermanentPort(openingPort);
  if (opening && !configuredPermanent) {
    assertGatewayToolActionAllowed("portal", "open", options.context.getRuntimeConfig());
  }
  const runtime = options.client?.internal?.agentRuntimeIdentity;
  const ambient = options.client?.internal?.syntheticClient
    ? getGatewayToolCallerIdentity()
    : undefined;
  const toolCaller =
    options.client?.internal?.agentToolCaller ??
    runtime ??
    (ambient?.operationalRunInstance ? ambient : undefined);
  if (!environmentId) {
    if (opening) {
      admitGatewayPortalOpen(
        admission,
        configuredPermanent
          ? { kind: "configured-permanent" }
          : {
              kind: "gateway-host",
              isToolAllowed: () => {
                if (toolCaller) {
                  captureSessionEnvironmentToolPolicy(
                    options,
                    {
                      identity: toolCaller,
                      assertCurrent: readGatewayRequestMutationAuthority(options).assertCurrent,
                    },
                    "portal",
                  ).assertAllowed();
                  return true;
                }
                return isConversationToolAllowed(
                  resolveConversationCapabilityProfile({
                    config: options.context.getRuntimeConfig(),
                    senderIsOwner: admission.grant.owner,
                    operatorAuthority: null,
                    pluginMetadataSnapshot: getGatewayPluginMetadataSnapshot(),
                  }),
                  "portal",
                );
              },
            },
      );
    }
    return { operations: createPortalOperations(service), release() {} };
  }
  const { context } = options;
  if (opening) {
    admitGatewayPortalOpen(admission, {
      kind: "attached-environment",
      hasSessionToolCaller: Boolean(toolCaller),
    });
  }
  const environments = context.workerEnvironmentService;
  if (!environments) {
    throw new Error("Conversation environments are unavailable");
  }
  const caller = await resolveSessionEnvironmentCaller(options);
  try {
    const target = opening
      ? admission.grant.owner
        ? { ...environments.captureSessionAttachment(caller.identity), signal: undefined }
        : captureSessionPortalTarget(environments, caller.identity, environmentId)
      : undefined;
    if (opening) {
      captureSessionEnvironmentToolPolicy(options, caller, "portal").assertAllowed();
    }
    const binding = target?.binding ?? environments.findSessionAttachment(caller.identity);
    if (!binding || binding.environmentId !== environmentId) {
      throw new Error("Portal environment is not attached to this conversation");
    }
    const assertCurrent = () => {
      caller.assertCurrent();
      target?.assertCurrent();
      environments.assertSessionAttachment(binding);
    };
    assertCurrent();
    return {
      release: caller.release,
      operations: createPortalOperations(service, {
        ...binding,
        assertCurrent,
        ownershipError: "Portal does not belong to the attached environment",
        async prepareTarget(remotePort) {
          await environments.touchSessionAttachment(binding);
          assertCurrent();
          const connection = await environments.openNodePortal({
            environmentId: binding.environmentId,
            ownerEpoch: binding.ownerEpoch,
            remotePort,
          });
          return {
            ...connection,
            ...(target ? { ownerSignal: target.signal } : {}),
            connect: () =>
              connection.connect(
                target?.assertCurrent ?? (() => environments.assertSessionAttachment(binding)),
                target?.touch ?? (() => environments.touchSessionAttachment(binding)),
              ),
          };
        },
      }),
    };
  } catch (error) {
    caller.release();
    throw error;
  }
}

async function mutatePortal(
  options: GatewayRequestHandlerOptions,
  environmentId: string | undefined,
  mutate: (portals: ReturnType<typeof createPortalOperations>) => Promise<unknown>,
  openingPort?: number,
) {
  const service = requirePortalService(options.context, options.respond);
  if (!service) {
    return;
  }
  let scope: Awaited<ReturnType<typeof portalOperations>> | undefined;
  try {
    scope = await portalOperations(options, service, environmentId, openingPort);
    const result = await mutate(scope.operations);
    broadcastPortalChange(options.context, service);
    options.respond(true, result, undefined);
  } catch (error) {
    options.respond(
      false,
      undefined,
      errorShape(
        error instanceof OperatorRefusalError ? ErrorCodes.FORBIDDEN : ErrorCodes.UNAVAILABLE,
        error instanceof Error ? error.message : String(error),
      ),
    );
  } finally {
    scope?.release();
  }
}

export const portalHandlers: GatewayRequestHandlers = {
  ...sessionPortalHandlers,
  "portal.list": defineValidatedGatewayMethod(
    "portal.list",
    validatePortalListParams,
    async (options) => {
      const { params, respond, context, client } = options;
      const service = requirePortalService(context, respond);
      if (!service) {
        return;
      }
      const scopes = client?.connect.scopes ?? [];
      let portals: PortalSummary[];
      const closedPermanent = params.environmentId ? [] : service.listClosedPermanent();
      try {
        const scope = await portalOperations(options, service, params.environmentId);
        try {
          portals = scope.operations.list().portals;
        } finally {
          scope.release();
        }
      } catch (error) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, String(error)));
        return;
      }
      respond(
        true,
        {
          portals:
            scopes.includes(WRITE_SCOPE) || scopes.includes(ADMIN_SCOPE)
              ? portals
              : portals.map(redactPortalSummary),
          ...(closedPermanent.length > 0 ? { closedPermanent } : {}),
        },
        undefined,
      );
    },
  ),
  "portal.open": defineValidatedGatewayMethod("portal.open", validatePortalOpenParams, (options) =>
    mutatePortal(
      options,
      options.params.environmentId,
      (portals) => portals.open(options.params),
      options.params.port,
    ),
  ),
  "portal.close": defineValidatedGatewayMethod(
    "portal.close",
    validatePortalCloseParams,
    (options) =>
      mutatePortal(options, options.params.environmentId, (portals) =>
        portals.close(options.params.id),
      ),
  ),
};
