import type { ModelsListResult } from "../../../packages/gateway-protocol/src/schema/model-catalog.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-operator-authority.types.js";
import { readSessionRuntimeOwnershipAsync } from "../../agents/harness/session-runtime-ownership.js";
import { getPendingPreparedModelRuntimeReplacement } from "../../agents/prepared-model-catalog.js";
import { PreparedModelRuntimeOwnerNotPublishedError } from "../../agents/prepared-model-runtime.errors.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-state.js";
import {
  prepareOperatorModelPolicyPresentation,
  prepareOperatorModelPresentation,
} from "../operator-model-presentation.js";
import { sessionModelRevision } from "../session-model-revision.js";
import type { ChatMetadataReadParams } from "./chat-metadata-contract.js";
import { projectSessionModelCatalog } from "./chat-metadata-session-projection.js";
import type { PreparedModelsListRequest } from "./models-list-context.js";
import { buildModelsListResult } from "./models-list-result.js";
import { recordingDecision } from "./recording-decision.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export async function readRetainedModelsList(
  context: GatewayRequestHandlerOptions["context"],
  request: PreparedModelsListRequest,
) {
  if (request.params.refresh === true) {
    return undefined;
  }
  const retained = await context.readPreparedModelsList?.(request, { retainedOnly: true });
  if (!retained && getPendingPreparedModelRuntimeReplacement() !== undefined) {
    throw new PreparedModelRuntimeOwnerNotPublishedError("Model catalog updating. Retry.");
  }
  return retained;
}

export async function prepareSessionModelsList({
  context,
  client,
  request,
  authority,
  retained,
  audioInput,
  publicationScope,
  assertCurrent,
}: Pick<GatewayRequestHandlerOptions, "context" | "client"> & {
  request: PreparedModelsListRequest;
  authority?: AdmittedRunOperatorAuthority;
  retained?: ModelsListResult;
  audioInput?: "file" | "clip" | "legacy";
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
  const discovered =
    audioInput === "legacy" &&
    result.models.some(
      (row) =>
        row.provider === scope?.turnModel?.provider &&
        row.id === scope?.turnModel.model &&
        !row.input?.includes("audio"),
    )
      ? await context.loadGatewayModelCatalogSnapshot?.({ agentId, readOnly: true })
      : undefined;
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
                  ),
                }
              : {}),
            models: projectSessionModelCatalog(
              scope ?? { agentId },
              result.models,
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
    const policy = presentation?.forAgent(agentId, projected.models);
    const catalog = policy ? policy.catalog(projected) : projected;
    if (
      params.view === "configured" &&
      !params.provider &&
      (audioInput ||
        request.includeManualSelection ||
        currentConfig.gateway?.controlUi?.experimental?.audioRecordings)
    ) {
      const recording = recordingDecision({
        discovered,
        cfg: currentConfig,
        agentId,
        scope,
        draft: params.sessionKey ? undefined : params.recordingTarget,
        operatorModelPolicy: presentation?.modelPolicy,
        result,
        catalog,
      });
      return { catalog: { ...catalog, recording }, restricted: Boolean(policy) };
    }
    return { catalog, restricted: Boolean(policy) };
  };
}
