import type { ChatComposerMetadataResult } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-operator-authority.types.js";
import { isDefaultAgentRuntimeId } from "../../agents/agent-runtime-id.js";
import { readSessionRuntimeOwnershipAsync } from "../../agents/harness/session-runtime-ownership.js";
import { findSelectedCatalogEntry } from "../../agents/model-catalog-lookup.js";
import { modelKey } from "../../agents/model-ref-shared.js";
import { resolveCliRuntimeTwinRoute } from "../../agents/model-runtime-aliases.js";
import { getPublishedPreparedModelCatalogOwnerSnapshot } from "../../agents/prepared-model-catalog.js";
import { resolveSessionConfiguredDefault } from "../../agents/session-model-ref.js";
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
  request: input,
  authority,
  recovery,
  audioInput,
  publicationScope,
  assertCurrent,
}: Pick<GatewayRequestHandlerOptions, "context" | "client"> & {
  request: PreparedModelsListRequest;
  authority?: AdmittedRunOperatorAuthority;
  recovery?: Promise<void>;
  audioInput?: "file" | "clip" | "legacy";
  publicationScope: ChatMetadataReadParams;
  assertCurrent: () => void;
}) {
  const { agentId, params, readScope } = input;
  const runtimeOwnership =
    readScope && params.view !== "provider-config"
      ? await readSessionRuntimeOwnershipAsync({
          ...readScope,
          config: context.getRuntimeConfig(),
          assertCurrent,
        })
      : undefined;
  const modelRef = runtimeOwnership?.modelRef;
  const pinnedRuntime = modelRef && resolveSessionCatalogRuntime(readScope?.sessionEntry);
  const scope: ChatMetadataReadParams | undefined =
    readScope && modelRef ? { ...readScope, turnModel: { ...modelRef, pinnedRuntime } } : readScope;
  const request = scope === readScope ? input : { ...input, readScope: scope };
  const retained =
    recovery && !params.refresh
      ? await context.readPreparedModelsList?.(request, { retainedOnly: true })
      : undefined;
  if (recovery && !retained) {
    await recovery;
    assertCurrent();
  }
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
      const turn = scope?.turnModel;
      const operatorModelPolicy = presentation?.modelPolicy;
      const turnTarget: ChatMetadataReadParams["turnModel"] =
        turn?.probeFallback && operatorModelPolicy && !operatorModelPolicy.allows(turn)
          ? turn.probeFallback
          : turn;
      const recording = recordingDecision({
        discovered,
        cfg: currentConfig,
        agentId,
        scope,
        draft: params.sessionKey ? undefined : params.recordingTarget,
        operatorModelPolicy,
        turnTarget,
        result,
        catalog,
      });
      return {
        catalog: { ...catalog, recording },
        restricted: Boolean(policy),
        current: turnTarget,
        operatorModelPolicy,
        cliRuntimeBindings: preparedRecordingCatalog.get(result.models)?.projector
          .cliRuntimeBindings,
      };
    }
    return { catalog, restricted: Boolean(policy) };
  };
}

export async function prepareChatComposerMetadata(
  { client, context }: Pick<GatewayRequestHandlerOptions, "client" | "context">,
  scope: ChatMetadataReadParams,
  assertCurrent: () => void,
) {
  const { agentId, sessionKey, requesterProfileId } = scope;
  const { ensureGatewayPreparedModelRuntimeReady } =
    await import("../../agents/prepared-model-runtime.js");
  assertCurrent();
  const recovery = ensureGatewayPreparedModelRuntimeReady({ agentId });
  void recovery.catch(() => undefined);
  const read = await prepareSessionModelsList({
    context,
    client,
    recovery,
    request: {
      agentId,
      requesterProfileId,
      readScope: scope,
      includeManualSelection: true,
      params: { agentId, sessionKey, view: "configured", preparedOnly: true },
    },
    publicationScope: scope,
    assertCurrent,
  });
  return (cfg: OpenClawConfig): ChatComposerMetadataResult => {
    const { catalog, current, operatorModelPolicy, cliRuntimeBindings } = read(cfg);
    const owner = getPublishedPreparedModelCatalogOwnerSnapshot({ agentId, config: cfg });
    void owner?.recheckNativeLogin?.();
    const { models, modelSelectionPolicy } = catalog;
    const target =
      current ?? resolveSessionConfiguredDefault(cfg, agentId, { allowPluginNormalization: false });
    const locked = scope.sessionEntry?.modelSelectionLocked;
    const fallback = !locked && modelSelectionPolicy?.defaultModel;
    const twinScope = { config: cfg, agentId, cliRuntimeBindings: cliRuntimeBindings ?? [] };
    const selected = target && findSelectedCatalogEntry({ catalog: models, ...target });
    const twin =
      !selected && target && cliRuntimeBindings?.length
        ? resolveCliRuntimeTwinRoute({ provider: target.provider, id: target.model }, twinScope)
        : undefined;
    const entry =
      target && operatorModelPolicy?.allows(target) !== false
        ? (selected ??
          (twin?.alias
            ? models.find(
                (model) =>
                  model.agentRuntime?.id === twin.runtime &&
                  resolveCliRuntimeTwinRoute(model, twinScope)?.key === twin.key,
              )
            : undefined))
        : fallback && models.find((model) => modelKey(model.provider, model.id) === fallback);
    let row = current?.unsupportedChat ? null : entry;
    if (row) {
      const runtime = resolveSessionCatalogRuntime(
        scope.sessionEntry,
        current?.replacedOverride || target?.provider !== row.provider || target.model !== row.id
          ? { cfg, provider: row.provider }
          : undefined,
      );
      if (!isDefaultAgentRuntimeId(runtime) && (row.agentRuntime?.id ?? "openclaw") !== runtime) {
        const match = row.runtimeChoices?.find((item) => item.agentRuntime.id === runtime);
        const { id, provider, name, alias, tags, providerName, providerIcon } = row;
        row = match
          ? { id, provider, name, alias, tags, providerName, providerIcon, ...match }
          : null;
      }
    }
    return {
      currentModel: row
        ? (projectModelsProviderPresentation(
            projectModelFastModeCatalog({ models: [row] }, client),
            cfg,
          ).models[0] ?? null)
        : null,
      recording: catalog.recording,
      modelSelectionPolicy,
      sessionModelRevision: catalog.sessionModelRevision,
      refreshFailed: catalog.refreshFailed,
      hasChoices: !locked && models.some((model) => model.manualSelectionAllowed !== false),
      pending: Boolean(catalog.pendingProviders?.length),
    };
  };
}
