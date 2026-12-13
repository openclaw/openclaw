import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  type ErrorShape,
  errorShape,
  validateModelsListParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { tryResolveAmbientOwnerAgentId } from "../../agents/agent-scope-config.js";
import { readSessionRuntimeOwnershipAsync } from "../../agents/harness/session-runtime-ownership.js";
import { getPublishedPreparedModelCatalogOwnerSnapshot } from "../../agents/prepared-model-catalog.js";
import { isPreparedModelRuntimeMissingOwnerError } from "../../agents/prepared-model-runtime.errors.js";
import { applyRemoteModelCatalogUpdate } from "../../agents/prepared-model-runtime.js";
import { roleScopesAllow } from "../../shared/operator-scope-compat.js";
import { ModelAccountConnectAuthorityError } from "../model-account-connect-errors.js";
import { prepareOperatorModelPresentation } from "../operator-model-presentation.js";
import { authorizeCurrentOperatorRoleScopes } from "../operator-role-policy.js";
import { READ_SCOPE, SESSION_READ_SCOPE } from "../operator-scopes.js";
import { projectModelFastModeCatalog } from "../session-fast-mode-presentation.js";
import { sessionModelRevision } from "../session-model-revision.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { resolveAgentIdOrRespondError } from "./agent-id-shared.js";
import type { ChatMetadataReadParams } from "./chat-metadata-contract.js";
import { resolveChatMetadataReadParams } from "./chat-metadata-handler.js";
import { projectSessionModelCatalog } from "./chat-metadata-session-projection.js";
import { UnknownModelCatalogProviderError } from "./models-list-capabilities.js";
import { buildModelsListResult } from "./models-list-result.js";
import { projectModelsProviderPresentation } from "./models-provider-presentation.js";
import { createPreparedReadHandler } from "./prepared-read.js";
import type { GatewayRequestHandlers } from "./types.js";
import { preparePersonalModelAccountSelection } from "./users-model-account-access.js";
import { assertValidParams } from "./validation.js";

// Ordinary reads serve published rows while the catalog owner relists aged provider listings and
// acquires native inventory in the background.
export const modelsHandlers: GatewayRequestHandlers = {
  "models.list": createPreparedReadHandler(
    async (options) => {
      const { params, respond: respondToCaller, context, client } = options;
      if (!assertValidParams(params, validateModelsListParams, "models.list", respondToCaller)) {
        return undefined;
      }
      let scope: ChatMetadataReadParams | undefined;
      let publicationScope: ChatMetadataReadParams | undefined;
      try {
        const scoped = Boolean(params.sessionKey || params.authProfileId);
        const draftAccountSelection =
          !params.sessionKey && params.authProfileId
            ? await preparePersonalModelAccountSelection(
                options,
                params.authProfileId,
                SESSION_READ_SCOPE,
              )
            : undefined;
        scope = scoped
          ? await resolveChatMetadataReadParams(options, params, draftAccountSelection)
          : undefined;
        if (scoped && !scope) {
          return undefined;
        }
        const cfg = context.getRuntimeConfig();
        const resolved =
          scope ??
          resolveAgentIdOrRespondError({
            rawAgentId: params.agentId ?? tryResolveAmbientOwnerAgentId(cfg),
            respond: respondToCaller,
            cfg,
          });
        if (!resolved) {
          return undefined;
        }
        if (!scope) {
          const roleError = authorizeCurrentOperatorRoleScopes(client, cfg);
          if (roleError) {
            respondToCaller(false, undefined, roleError);
            return undefined;
          }
          const scopes = client?.connect.scopes ?? [];
          const limitedSessionRead =
            roleScopesAllow({
              role: "operator",
              requestedScopes: [SESSION_READ_SCOPE],
              allowedScopes: scopes,
            }) &&
            !roleScopesAllow({
              role: "operator",
              requestedScopes: [READ_SCOPE],
              allowedScopes: scopes,
            });
          if (limitedSessionRead) {
            scope = await resolveChatMetadataReadParams(options, { agentId: resolved.agentId });
            if (!scope) {
              return undefined;
            }
          }
        }
        publicationScope =
          scope ?? (await resolveChatMetadataReadParams(options, { agentId: resolved.agentId }));
        if (!publicationScope) {
          return undefined;
        }
        const preparedScope = publicationScope;
        const assertCurrent = () => {
          preparedScope.draftAccountSelection?.assertCurrent();
          preparedScope.assertCurrent?.();
        };
        const { ensureGatewayPreparedModelRuntimeReady } =
          await import("../../agents/prepared-model-runtime.js");
        assertCurrent();
        const recovery = ensureGatewayPreparedModelRuntimeReady({ agentId: resolved.agentId });
        // Shared and cached responses skip run, so every reader renews in the background here.
        void recovery
          .then(() => {
            if (params.refresh === true) {
              return;
            }
            const owner = getPublishedPreparedModelCatalogOwnerSnapshot({
              agentId: resolved.agentId,
              config: cfg,
            });
            void owner?.recheckNativeLogin?.();
            if (!params.preparedOnly && params.view !== "provider-config") {
              owner?.refreshExpiredModelCatalog?.();
              void owner
                ?.loadFullModelCatalog?.({
                  changedOnly: true,
                  ...(params.provider ? { providerIds: [params.provider] } : {}),
                })
                .catch(() => undefined);
              void owner?.loadNativeModelCatalog?.().catch(() => undefined);
            }
          })
          .catch(() => undefined);
        return {
          assertCurrent,
          release: preparedScope.release,
          run: async (respond) => {
            const includeManualSelection = hasGatewayClientCap(
              client?.connect.caps,
              GATEWAY_CLIENT_CAPS.MODEL_SELECTION_POLICY,
            );
            const listParams = () => ({
              agentId: resolved.agentId,
              params,
              includeManualSelection,
              requesterProfileId: preparedScope.requesterProfileId,
              readScope: scope,
            });
            // A warm picker serves validated rows while the shared recovery continues.
            let prepared =
              params.refresh !== true
                ? await context.readPreparedModelsList?.(listParams(), { retainedOnly: true })
                : undefined;
            if (!prepared) {
              await recovery;
              assertCurrent();
              if (params.refresh !== true) {
                prepared = await context.readPreparedModelsList?.(listParams());
              }
            }
            const result =
              prepared ??
              (await buildModelsListResult({
                source: { kind: "gateway", context },
                ...listParams(),
                publicationScope: preparedScope,
              }));
            const runtimeOwnership =
              scope && params.view !== "provider-config"
                ? await readSessionRuntimeOwnershipAsync({
                    ...scope,
                    config: context.getRuntimeConfig(),
                    assertCurrent,
                  })
                : undefined;
            const publish = () => {
              assertCurrent();
              const currentConfig = context.getRuntimeConfig();
              const projected =
                params.view !== "provider-config"
                  ? {
                      ...result,
                      ...(scope?.sessionKey
                        ? {
                            sessionModelRevision: sessionModelRevision(
                              scope.sessionEntry,
                              scope.workerInference,
                              runtimeOwnership ?? null,
                            ),
                          }
                        : {}),
                      models: projectSessionModelCatalog(
                        scope ?? { agentId: resolved.agentId },
                        result.models,
                        currentConfig,
                        runtimeOwnership,
                      ),
                    }
                  : result;
              const policy = prepareOperatorModelPresentation({
                cfg: currentConfig,
                policyConfig: context.getCommittedRuntimeConfig?.() ?? currentConfig,
                client,
              })?.forAgent(resolved.agentId, projected.models);
              respond(
                true,
                projectModelsProviderPresentation(
                  projectModelFastModeCatalog(
                    policy ? policy.catalog(projected) : projected,
                    client,
                  ),
                  currentConfig,
                  // Settings reads the configured catalog; only unrestricted whole-catalog
                  // reads may also disclose configured providers with no model rows.
                  params.view !== "all" && !params.provider && !scope && !policy,
                ),
                undefined,
              );
            };
            if (preparedScope.withCurrent) {
              await preparedScope.withCurrent(publish);
            } else {
              publish();
            }
            if (params.refresh === true) {
              void Promise.resolve()
                .then(() => applyRemoteModelCatalogUpdate(context.getRuntimeConfig))
                .catch((error: unknown) => {
                  context.logGateway.warn("remote model catalog adoption failed", {
                    error: String(error),
                  });
                });
            }
          },
        };
      } catch (error) {
        (publicationScope ?? scope)?.release?.();
        throw error;
      }
    },
    (error, { respond }) => {
      let failure: ErrorShape;
      if (error instanceof UnknownModelCatalogProviderError) {
        failure = errorShape(ErrorCodes.INVALID_REQUEST, error.message);
      } else if (error instanceof SessionMutationAuthorizationChangedError) {
        failure = error.error;
      } else if (isPreparedModelRuntimeMissingOwnerError(error)) {
        failure = errorShape(ErrorCodes.UNAVAILABLE, error.message, {
          retryable: true,
          retryAfterMs: 0,
        });
      } else if (error instanceof ModelAccountConnectAuthorityError) {
        failure = errorShape(ErrorCodes.FORBIDDEN, error.message);
      } else {
        throw error;
      }
      respond(false, undefined, failure);
    },
  ),
};
