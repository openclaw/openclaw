import type { ChatComposerMetadataResult } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { ModelsListResult } from "../../../packages/gateway-protocol/src/schema/model-catalog.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-operator-authority.types.js";
import { getRegisteredAgentHarness } from "../../agents/harness/registry.js";
import { readSessionRuntimeOwnershipAsync } from "../../agents/harness/session-runtime-ownership.js";
import { findSelectedCatalogEntry } from "../../agents/model-catalog-lookup.js";
import { getPublishedPreparedModelCatalogOwnerSnapshot as publishedOwner } from "../../agents/prepared-model-catalog.js";
import * as runtime from "../../agents/prepared-model-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-state.js";
import { resolveProviderModelCatalogId as catalogId } from "../../plugins/provider-model-routes.js";
import { resolveSessionPinnedHarnessId } from "../../sessions/agent-harness-session-key.js";
import {
  prepareOperatorModelPolicyPresentation,
  prepareOperatorModelPresentation,
} from "../operator-model-presentation.js";
import { projectModelFastModeCatalog } from "../session-fast-mode-presentation.js";
import { sessionModelRevision } from "../session-model-revision.js";
import type { ChatMetadataReadParams } from "./chat-metadata-contract.js";
import { catalogReplacementPending } from "./chat-metadata-model-list.js";
import { projectSessionModelCatalog } from "./chat-metadata-session-projection.js";
import type { PreparedModelsListRequest } from "./models-list-context.js";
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
  const pin = !runtimeOwnership && resolveSessionPinnedHarnessId(scope?.sessionEntry);
  const api = pin ? getRegisteredAgentHarness(pin)?.harness : undefined;
  const noHook = !api?.resolveSessionRuntimeOwnership && !api?.resolveSessionRuntimeOwnershipAsync;
  const { modelRef: ref, auth = noHook ? undefined : "blocked" } = runtimeOwnership ?? {};
  const model = ref && (catalogId({ provider: ref.provider, modelId: ref.model }) ?? ref.model);
  const match = ref && model && findSelectedCatalogEntry({ catalog: result.models, ...ref, model });
  const turnModel = match ? { provider: match.provider, model: match.id } : ref;
  const owner = runtimeOwnership && { ...runtimeOwnership, modelRef: turnModel };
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
              owner,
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
      const valid = ref && presentation?.modelPolicy?.allows(ref) !== false;
      const { recording, ...selection } = recordingDecision({
        present: (m) => {
          const rows = projectSessionModelCatalog(scope ?? { agentId }, [m], currentConfig, owner);
          return (policy ? policy.catalog({ models: rows }).models : rows)[0];
        },
        native: valid && !scope?.turnModel?.unsupportedChat ? auth : auth && "blocked",
        waiting: projected.pendingProviders,
        discovered,
        cfg: currentConfig,
        agentId,
        scope: scope && turnModel ? { ...scope, turnModel } : scope,
        draft: params.sessionKey ? undefined : params.recordingTarget,
        operatorModelPolicy: presentation?.modelPolicy,
        result,
        catalog,
      });
      return { catalog: { ...catalog, recording }, restricted: Boolean(policy), ...selection };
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
  void runtime.ensureGatewayPreparedModelRuntimeReady({ agentId }).catch(() => undefined);
  const params = { agentId, sessionKey, view: "configured", preparedOnly: true } as const;
  const request = { agentId, requesterProfileId, readScope, includeManualSelection: true, params };
  const retained = await context.readPreparedModelsList?.(request, { retainedOnly: true });
  assertCurrent();
  if (!retained && catalogReplacementPending(context.getRuntimeConfig(), agentId)) {
    throw new runtime.PreparedModelRuntimeOwnerNotPublishedError("Model catalog updating. Retry.");
  }
  const source = { context, client, publicationScope: readScope, assertCurrent };
  const read = await prepareSessionModelsList({ ...source, retained, request });
  return (cfg: OpenClawConfig): ChatComposerMetadataResult => {
    const state: { catalog: ModelsListResult } & Partial<ChatComposerMetadataResult> = read(cfg);
    const { catalog, currentModel: row, pending } = state;
    void publishedOwner({ agentId, config: cfg })?.recheckNativeLogin?.();
    const locked = readScope.sessionEntry?.modelSelectionLocked;
    const active = row && projectModelFastModeCatalog({ models: [row] }, client);
    return {
      currentModel: (active && projectModelsProviderPresentation(active, cfg).models[0]) ?? null,
      recording: catalog.recording,
      modelSelectionPolicy: catalog.modelSelectionPolicy,
      sessionModelRevision: catalog.sessionModelRevision,
      refreshFailed: catalog.refreshFailed,
      hasChoices: !locked && catalog.models.some((m) => m.manualSelectionAllowed !== false),
      pending: Boolean(pending || catalog.pendingProviders?.length),
    };
  };
}
