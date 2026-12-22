import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import { normalizeModelCompat } from "../plugins/provider-model-compat.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import {
  applyAudioInputModality,
  readLiveModelAudioInputDecision,
  readLiveModelChatCapability,
  projectUpstreamProviderCatalogModel,
  readLiveModelCatalogId,
  type ProjectedUpstreamProviderCatalogModel,
  type UpstreamProviderCatalog,
} from "./provider-catalog-live-normalize.internal.js";

const ENDPOINT_INPUT_SYMBOL = Symbol.for("openclaw.internal.endpoint-input.v1");

export function normalizeProjectedCatalogModelCompat(
  model: ProjectedUpstreamProviderCatalogModel,
): ProjectedUpstreamProviderCatalogModel {
  const normalized = normalizeModelCompat({
    ...model,
    input: model.input.filter(
      (kind): kind is "text" | "image" => kind === "text" || kind === "image",
    ),
  });
  return {
    ...model,
    baseUrl: normalized.baseUrl,
    ...(normalized.compat !== undefined ? { compat: normalized.compat } : {}),
  };
}

export function toProjectedCatalogRuntimeModel(
  model: ProjectedUpstreamProviderCatalogModel | undefined,
  options?: { attachEndpointInput?: boolean },
): ProviderRuntimeModel | undefined {
  if (!model) {
    return undefined;
  }
  const runtime: ProviderRuntimeModel = {
    ...model,
    input: model.input.filter(
      (entry): entry is "text" | "image" => entry === "text" || entry === "image",
    ),
  };
  if (options?.attachEndpointInput) {
    return Object.assign(runtime, {
      [ENDPOINT_INPUT_SYMBOL]: {
        api: model.api,
        baseUrl: model.baseUrl,
        modalities: model.input,
      },
    });
  }
  return runtime;
}

export type ProviderCatalogSnapshot = ReadonlyMap<
  string,
  {
    model: ProjectedUpstreamProviderCatalogModel;
    status?: "deprecated" | "preview";
    replacedBy?: string;
  }
>;

export function projectUpstreamProviderCatalogSnapshot(params: {
  providerId: string;
  provider: UpstreamProviderCatalog;
  seed: ProviderCatalogSnapshot;
  anthropicBaseUrl: string;
  defaultBaseUrl: string;
  decorateModel?: (
    model: ProjectedUpstreamProviderCatalogModel,
  ) => ProjectedUpstreamProviderCatalogModel;
}): ProviderCatalogSnapshot {
  const snapshot = new Map(params.seed);
  for (const upstreamModel of Object.values(params.provider.models)) {
    const projected = projectUpstreamProviderCatalogModel({
      providerId: params.providerId,
      provider: params.provider,
      model: upstreamModel,
      anthropicBaseUrl: params.anthropicBaseUrl,
      defaultBaseUrl: params.defaultBaseUrl,
    });
    if (!projected) {
      continue;
    }
    const decorated = params.decorateModel ? params.decorateModel(projected) : projected;
    const model = normalizeProjectedCatalogModelCompat(decorated);
    snapshot.set(model.id.toLowerCase(), {
      model,
      ...(upstreamModel.status === "deprecated" ? { status: "deprecated" } : {}),
    });
  }
  return snapshot;
}

export function projectProviderCatalogSnapshotRows(
  rows: readonly unknown[],
  snapshot: ProviderCatalogSnapshot,
): ProjectedUpstreamProviderCatalogModel[] {
  const seen = new Set<string>();
  const models: ProjectedUpstreamProviderCatalogModel[] = [];
  for (const row of rows) {
    const id = readLiveModelCatalogId(row)?.toLowerCase();
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const entry = snapshot.get(id);
    if (entry && !entry.status) {
      const chat = readLiveModelChatCapability(row);
      const effectiveChat = chat ?? entry.model.inference?.chat ?? true;
      const audioDecision = readLiveModelAudioInputDecision(row);
      const routeAllowsAudio = entry.model.api !== "anthropic-messages";
      const nextInput =
        !effectiveChat || !routeAllowsAudio
          ? applyAudioInputModality(entry.model.input, false, true)
          : audioDecision === true
            ? applyAudioInputModality(entry.model.input, true)
            : audioDecision === false
              ? applyAudioInputModality(entry.model.input, false, true)
              : entry.model.input;
      const { chatEvidence: _guess, ...inference } = entry.model.inference ?? {};
      models.push(
        chat === undefined && nextInput === entry.model.input
          ? entry.model
          : {
              ...entry.model,
              ...(nextInput !== entry.model.input ? { input: nextInput } : {}),
              ...(chat !== undefined ? { inference: { ...inference, chat } } : {}),
            },
      );
    }
  }
  return models;
}

export function listProviderCatalogSnapshotEntries(
  snapshot: ProviderCatalogSnapshot,
): ModelCatalogEntry[] {
  return Array.from(snapshot.values(), ({ model, status, replacedBy }) => ({
    provider: model.provider,
    id: model.id,
    name: model.name,
    ...(model.parameterCount !== undefined ? { parameterCount: model.parameterCount } : {}),
    api: model.api,
    ...(model.inference ? { inference: model.inference } : {}),
    baseUrl: model.baseUrl,
    reasoning: model.reasoning,
    input: model.input,
    contextWindow: model.contextWindow,
    contextTokens: model.contextTokens,
    compat: model.compat,
    ...(status ? { status } : {}),
    ...(replacedBy ? { replacedBy } : {}),
  }));
}
