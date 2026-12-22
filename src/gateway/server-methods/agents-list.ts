import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_IDS,
  hasGatewayClientCap,
} from "../../../packages/gateway-protocol/src/client-info.js";
import { validateAgentsListParams } from "../../../packages/gateway-protocol/src/index.js";
import { listAgentIds, resolveAgentConfig } from "../../agents/agent-scope-config.js";
import { prepareOperatorModelPresentation } from "../operator-model-presentation.js";
import {
  authorizeCurrentOperatorRoleScopes,
  resolveOperatorRolePolicy,
} from "../operator-role-policy.js";
import type { PreparedGatewayModelCatalog } from "../server-model-catalog.types.js";
import { resolveAttendedSessionPermissionDefault } from "../session-create-permission-default.js";
import { listAgentsForGateway } from "../session-utils-store.js";
import { workerInferenceMetadata } from "../worker-environments/inference-placement.js";
import { dispatchableWorkerProfileIds, listWorkerProfiles } from "./environments.profiles.js";
import {
  readPreparedServerMethodModelCatalog,
  readPreparedServerMethodModelCatalogs,
} from "./optional-model-catalog.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

export const agentListHandlers: GatewayRequestHandlers = {
  "agents.list": defineValidatedGatewayHandler(
    "agents.list",
    validateAgentsListParams,
    async ({ params, respond, context, client }) => {
      const cfg = context.getRuntimeConfig();
      const emptyAgentAllowlist = resolveOperatorRolePolicy(client, cfg)?.agents?.length === 0;
      const compact = hasGatewayClientCap(
        client?.connect.caps,
        GATEWAY_CLIENT_CAPS.AGENT_LIST_COMPACT,
      );
      const agentIds = compact || emptyAgentAllowlist ? [] : listAgentIds(cfg);
      const modelCatalogByAgentId =
        agentIds.length === 0
          ? new Map<string, PreparedGatewayModelCatalog | undefined>()
          : context.readPreparedGatewayModelCatalogBatch
            ? await readPreparedServerMethodModelCatalogs(context, agentIds, {
                includeSessionRowPolicy: false,
              })
            : new Map(
                await Promise.all(
                  agentIds.map(
                    async (agentId) =>
                      [
                        agentId,
                        await readPreparedServerMethodModelCatalog(context, {
                          agentId,
                          includeSessionRowPolicy: false,
                        }),
                      ] as const,
                  ),
                ),
              );
      const projectionOptions = {
        modelCatalogByAgentId,
        compact,
        includeSystem: hasGatewayClientCap(client?.connect.caps, GATEWAY_CLIENT_CAPS.AGENT_KIND),
        httpAvatarBasePath:
          client?.connect.client.id === GATEWAY_CLIENT_IDS.CONTROL_UI
            ? (cfg.gateway?.controlUi?.basePath ?? "")
            : undefined,
      };
      const initialAllowedAgents = emptyAgentAllowlist
        ? []
        : resolveOperatorRolePolicy(client, context.getRuntimeConfig())?.agents;
      const selectedAgentIds =
        initialAllowedAgents && initialAllowedAgents !== "*"
          ? new Set(initialAllowedAgents)
          : undefined;
      const result = await listAgentsForGateway(cfg, {
        ...projectionOptions,
        agentIds: selectedAgentIds,
      });
      const currentConfig = context.getRuntimeConfig();
      const roleError = authorizeCurrentOperatorRoleScopes(client, currentConfig);
      if (roleError) {
        respond(false, undefined, roleError);
        return;
      }
      const allowedAgents = resolveOperatorRolePolicy(client, currentConfig)?.agents;
      const visibleAgents =
        allowedAgents && allowedAgents !== "*"
          ? result.agents.filter((agent) => allowedAgents.includes(agent.id))
          : result.agents;
      const agents = compact
        ? visibleAgents
        : visibleAgents.map((agent) => {
            const newSessionPermissionMode = resolveAttendedSessionPermissionDefault(
              resolveAgentConfig(currentConfig, agent.id)?.newSessionPermissionMode,
              client?.connect.scopes ?? [],
            );
            return newSessionPermissionMode === agent.newSessionPermissionMode
              ? agent
              : Object.assign(agent, { newSessionPermissionMode });
          });
      const policy = compact
        ? undefined
        : prepareOperatorModelPresentation({
            cfg: currentConfig,
            policyConfig: context.getCommittedRuntimeConfig?.() ?? currentConfig,
            client,
          });
      const required = currentConfig.cloudWorkers?.requiredProfile;
      const profile = required ? currentConfig.cloudWorkers?.profiles?.[required] : undefined;
      const projected =
        params.includeSessionPlacement === true
          ? {
              ...result,
              sessionPlacement: {
                ...(dispatchableWorkerProfileIds(listWorkerProfiles(context), {
                  context,
                  client,
                }).some((id) => !required || id === required)
                  ? { hasDispatchableCloudProfile: true as const }
                  : {}),
                ...(required
                  ? {
                      requiredProfile: {
                        id: required,
                        ...(profile
                          ? {
                              providerId: profile.provider,
                              executionModes: (["worker-turn", "remote-exec"] as const).filter(
                                (mode) =>
                                  context.workerEnvironmentService?.supportsExecutionMode(
                                    required,
                                    mode,
                                  ) === true,
                              ),
                              ...workerInferenceMetadata({
                                providerId: profile.provider,
                                profileSnapshot: profile,
                              }),
                            }
                          : {}),
                      },
                    }
                  : {}),
              },
            }
          : result;
      respond(
        true,
        {
          ...projected,
          agents: policy
            ? agents.map((agent) =>
                policy
                  .forAgent(agent.id, modelCatalogByAgentId.get(agent.id)?.entries)
                  .agent(agent),
              )
            : agents,
        },
        undefined,
      );
    },
  ),
};
