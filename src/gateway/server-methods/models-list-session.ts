import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { ModelsListResult } from "../../../packages/gateway-protocol/src/schema/model-catalog.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-operator-authority.types.js";
import { readSessionRuntimeOwnershipAsync } from "../../agents/harness/session-runtime-ownership.js";
import { resolveDefaultModelForAgent } from "../../agents/model-selection-config.js";
import {
  allowsStoredModelOverride,
  createModelVisibilityPolicy,
} from "../../agents/model-visibility-policy.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-state.js";
import {
  prepareOperatorModelPolicyPresentation,
  prepareOperatorModelPresentation,
} from "../operator-model-presentation.js";
import { sessionModelRevision } from "../session-model-revision.js";
import type { ChatMetadataReadParams } from "./chat-metadata-contract.js";
import {
  projectSessionModelCatalog,
  retainSessionModelChoice,
} from "./chat-metadata-session-projection.js";
import type { PreparedModelsListRequest } from "./models-list-context.js";
import { buildModelsListResult } from "./models-list-result.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export async function prepareSessionModelsList({
  context,
  client,
  request,
  authority,
  retained,
  publicationScope,
  assertCurrent,
}: Pick<GatewayRequestHandlerOptions, "context" | "client"> & {
  request: PreparedModelsListRequest;
  authority?: AdmittedRunOperatorAuthority;
  retained?: ModelsListResult;
  publicationScope: ChatMetadataReadParams;
  assertCurrent: () => void;
}) {
  const { agentId, params, readScope: scope } = request;
  const prepared =
    retained ??
    (params.refresh !== true ? await context.readPreparedModelsList?.(request) : undefined);
  const result =
    prepared ??
    (await buildModelsListResult({
      source: { kind: "gateway", context },
      ...request,
      publicationScope,
    }));
  const runtimeOwnership =
    scope && params.view !== "provider-config"
      ? await readSessionRuntimeOwnershipAsync({
          ...scope,
          config: context.getRuntimeConfig(),
          assertCurrent,
        })
      : undefined;
  return (currentConfig: OpenClawConfig) => {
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
                    scope.turnModel,
                  ),
                }
              : {}),
            models: projectSessionModelCatalog(
              scope ?? { agentId },
              params.view === "configured" && !params.provider
                ? retainSessionModelChoice(result.models, scope)
                : result.models,
              currentConfig,
              runtimeOwnership,
            ),
          }
        : result;
    const presentation = authority
      ? prepareOperatorModelPolicyPresentation({
          cfg: currentConfig,
          policy: authority.modelPolicy,
          rolePolicy: authority.rolePolicy,
          scopes: authority.scopes,
          metadataSnapshot: getGatewayPluginMetadataSnapshot(),
        })
      : prepareOperatorModelPresentation({
          cfg: currentConfig,
          policyConfig: context.getCommittedRuntimeConfig?.() ?? currentConfig,
          client,
        });
    const policy = presentation?.forAgent(
      agentId,
      projected.models,
      scope,
      projected.modelSelectionPolicy,
    );
    const resolveAllowedModel =
      policy?.resolveAllowedModel ??
      ((model: NonNullable<ChatMetadataReadParams["turnModel"]>) => {
        const normalization = {
          cfg: currentConfig,
          agentId,
          manifestPlugins: getGatewayPluginMetadataSnapshot() ?? [],
          allowPluginNormalization: false,
          allowManifestNormalization: true,
        };
        const primary = resolveDefaultModelForAgent(normalization);
        const visibility = createModelVisibilityPolicy({
          ...normalization,
          catalog: projected.models,
          defaultProvider: primary?.provider ?? model.provider,
          defaultModel: primary,
        });
        if (allowsStoredModelOverride(visibility, model, scope?.sessionEntry)) {
          return model;
        }
        return projected.modelSelectionPolicy
          ? (parseProviderModelRef(projected.modelSelectionPolicy.defaultModel ?? "") ?? undefined)
          : primary;
      });
    return {
      catalog: policy ? policy.catalog(projected) : projected,
      restricted: Boolean(policy),
      resolveAllowedModel,
    };
  };
}
