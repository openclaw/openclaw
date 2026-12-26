import type { ChatComposerMetadataResult } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { ModelsListResult } from "../../../packages/gateway-protocol/src/schema/model-catalog.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-operator-authority.types.js";
import { readSessionRuntimeOwnershipAsync } from "../../agents/harness/session-runtime-ownership.js";
import { getPublishedPreparedModelCatalogOwnerSnapshot } from "../../agents/prepared-model-catalog.js";
import { ensureGatewayPreparedModelRuntimeReady } from "../../agents/prepared-model-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-state.js";
import {
  prepareOperatorModelPolicyPresentation,
  prepareOperatorModelPresentation,
} from "../operator-model-presentation.js";
import { projectModelFastModeCatalog } from "../session-fast-mode-presentation.js";
import { sessionModelRevision } from "../session-model-revision.js";
import type { ChatMetadataReadParams } from "./chat-metadata-contract.js";
import {
  projectSessionModelCatalog,
  resolveSessionCatalogRuntime,
} from "./chat-metadata-session-projection.js";
import { preparedRecordingCatalog, type PreparedModelsListRequest } from "./models-list-context.js";
import { buildModelsListResult } from "./models-list-result.js";
import { projectModelsProviderPresentation } from "./models-provider-presentation.js";
import { recordingDecision } from "./recording-decision.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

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
    const native = runtimeOwnership?.modelRef;
    const runtime = native && resolveSessionCatalogRuntime(scope?.sessionEntry);
    const prepare = preparedRecordingCatalog.get(result.models)?.project;
    const rows =
      native && runtime && prepare
        ? result.models.map((row) =>
            row.provider === native.provider && row.id === native.model
              ? prepare(row, runtime)
              : row,
          )
        : result.models;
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
              rows,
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
      const { recording, currentModel, pending } = recordingDecision({
        present: (row) => {
          const models = projectSessionModelCatalog(
            scope ?? { agentId },
            [row],
            currentConfig,
            runtimeOwnership,
          );
          return (policy ? policy.catalog({ models }).models : models)[0];
        },
        waiting: projected.pendingProviders,
        discovered,
        cfg: currentConfig,
        agentId,
        scope: native && scope ? { ...scope, turnModel: native } : scope,
        draft: params.sessionKey ? undefined : params.recordingTarget,
        operatorModelPolicy: presentation?.modelPolicy,
        result,
        catalog,
      });
      const models = { ...catalog, recording };
      return { catalog: models, restricted: Boolean(policy), currentModel, pending };
    }
    return { catalog, restricted: Boolean(policy) };
  };
}

export async function prepareChatComposerMetadata(
  { client, context }: Pick<GatewayRequestHandlerOptions, "client" | "context">,
  readScope: ChatMetadataReadParams,
  assertCurrent: () => void,
) {
  const { agentId, sessionKey, requesterProfileId } = readScope;
  assertCurrent();
  const recovery = ensureGatewayPreparedModelRuntimeReady({ agentId });
  void recovery.catch(() => undefined);
  const params = { agentId, sessionKey, view: "configured", preparedOnly: true } as const;
  const request = { agentId, requesterProfileId, readScope, includeManualSelection: true, params };
  const retained = await context.readPreparedModelsList?.(request, { retainedOnly: true });
  if (!retained) {
    await recovery;
    assertCurrent();
  }
  const read = await prepareSessionModelsList({
    context,
    client,
    retained,
    request,
    publicationScope: readScope,
    assertCurrent,
  });
  return (cfg: OpenClawConfig): ChatComposerMetadataResult => {
    const { catalog, currentModel: row, pending } = read(cfg);
    const owner = getPublishedPreparedModelCatalogOwnerSnapshot({ agentId, config: cfg });
    void owner?.recheckNativeLogin?.();
    const { models, modelSelectionPolicy } = catalog;
    const locked = readScope.sessionEntry?.modelSelectionLocked;
    const active = row && projectModelFastModeCatalog({ models: [row] }, client);
    return {
      currentModel: (active && projectModelsProviderPresentation(active, cfg).models[0]) ?? null,
      recording: catalog.recording,
      modelSelectionPolicy,
      sessionModelRevision: catalog.sessionModelRevision,
      refreshFailed: catalog.refreshFailed,
      hasChoices: !locked && models.some((model) => model.manualSelectionAllowed !== false),
      pending: Boolean(pending || catalog.pendingProviders?.length),
    };
  };
}
