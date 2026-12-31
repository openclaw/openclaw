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
import { gatewayStartupUnavailableDetails } from "../../../packages/gateway-protocol/src/startup-unavailable.js";
import { tryResolveAmbientOwnerAgentId } from "../../agents/agent-scope-config.js";
import { getPublishedPreparedModelCatalogOwnerSnapshot } from "../../agents/prepared-model-catalog.js";
import {
  isPreparedModelRuntimeMissingOwnerError,
  PreparedModelRuntimePublicationSupersededError,
} from "../../agents/prepared-model-runtime.errors.js";
import { applyRemoteModelCatalogUpdate } from "../../agents/prepared-model-runtime.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { roleScopesAllow } from "../../shared/operator-scope-compat.js";
import { ModelAccountConnectAuthorityError } from "../model-account-connect-errors.js";
import { authorizeCurrentOperatorRoleScopes } from "../operator-role-policy.js";
import { READ_SCOPE, SESSION_READ_SCOPE } from "../operator-scopes.js";
import { projectModelFastModeCatalog } from "../session-fast-mode-presentation.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { resolveAgentIdOrRespondError } from "./agent-id-shared.js";
import type { ChatMetadataReadParams } from "./chat-metadata-contract.js";
import { ChatMetadataStartingError } from "./chat-metadata-facts.js";
import { resolveChatMetadataReadParams } from "./chat-metadata-handler.js";
import { UnknownModelCatalogProviderError } from "./models-list-capabilities.js";
import type { PreparedModelsListRequest } from "./models-list-context.js";
import { prepareSessionModelsList } from "./models-list-session.js";
import { projectModelsProviderPresentation } from "./models-provider-presentation.js";
import { createPreparedReadHandler } from "./prepared-read.js";
import type { GatewayRequestHandlers } from "./types.js";
import { preparePersonalModelAccountSelection } from "./users-model-account-access.js";
import { assertValidParams } from "./validation.js";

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
        const replied = createDeferredCore();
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
              setTimeout(replied.resolve, 1_000).unref();
              void owner
                ?.loadFullModelCatalog?.({
                  changedOnly: true,
                  startAfter: replied.promise,
                  ...(params.provider ? { providerIds: [params.provider] } : {}),
                })
                .catch(() => undefined);
              void owner?.loadNativeModelCatalog?.().catch(() => undefined);
            }
          })
          .catch(() => undefined);
        return {
          assertCurrent,
          release: () => {
            replied.resolve();
            preparedScope.release?.();
          },
          run: async (respond) => {
            const includeManualSelection = hasGatewayClientCap(
              client?.connect.caps,
              GATEWAY_CLIENT_CAPS.MODEL_SELECTION_POLICY,
            );
            let accountLinksCurrent: (() => boolean) | undefined;
            const request: PreparedModelsListRequest = {
              agentId: resolved.agentId,
              params,
              ...(hasGatewayClientCap(
                client?.connect.caps,
                GATEWAY_CLIENT_CAPS.MODEL_CATALOG_REFRESH_WAIT,
              )
                ? { waitForCatalogRefresh: true as const }
                : {}),
              includeManualSelection,
              requesterProfileId: preparedScope.requesterProfileId,
              readScope: scope,
              bindAccountLinks: (isCurrent) => {
                accountLinksCurrent = isCurrent;
              },
            };
            const retained =
              params.refresh !== true
                ? await context.readPreparedModelsList?.(request, { retainedOnly: true })
                : undefined;
            if (!retained) {
              await recovery;
              assertCurrent();
            }
            const readModels = await prepareSessionModelsList({
              context,
              client,
              request,
              retained,
              publicationScope: preparedScope,
              assertCurrent,
            });
            const publish = () => {
              assertCurrent();
              if (accountLinksCurrent?.() === false) {
                throw new PreparedModelRuntimePublicationSupersededError(
                  "Model account selection changed. Retry the request.",
                );
              }
              const currentConfig = context.getRuntimeConfig();
              const { catalog, restricted } = readModels(currentConfig);
              respond(
                true,
                projectModelsProviderPresentation(
                  projectModelFastModeCatalog(catalog, client),
                  currentConfig,
                  params.view !== "all" && !params.provider && !scope && !restricted,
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
    (error, { req, respond }) => {
      let failure: ErrorShape;
      if (error instanceof UnknownModelCatalogProviderError) {
        failure = errorShape(ErrorCodes.INVALID_REQUEST, error.message);
      } else if (error instanceof SessionMutationAuthorizationChangedError) {
        failure = error.error;
      } else if (isPreparedModelRuntimeMissingOwnerError(error)) {
        failure = errorShape(ErrorCodes.UNAVAILABLE, error.message, {
          retryable: true,
          retryAfterMs: 0,
          ...(error instanceof ChatMetadataStartingError
            ? { details: { ...gatewayStartupUnavailableDetails(), method: req.method } }
            : {}),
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
