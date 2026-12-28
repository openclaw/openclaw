import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import { copyModelOutputLimit, modelOutputLimitSource } from "../config/model-provider-rows.js";
import { normalizeModelCompat } from "../plugins/provider-model-compat.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import {
  applyAudioInputModality,
  collectEligibleLiveModelCapabilities,
  projectUpstreamProviderCatalogModel,
  readLiveModelCatalogId,
  type ProjectedUpstreamProviderCatalogModel,
  type UpstreamProviderCatalog,
} from "./provider-catalog-live-normalize.internal.js";

export function normalizeProjectedCatalogModelCompat(
  model: ProjectedUpstreamProviderCatalogModel,
): ProjectedUpstreamProviderCatalogModel {
  const normalized = normalizeModelCompat({
    ...model,
    input: model.input.filter(
      (kind): kind is "text" | "image" => kind === "text" || kind === "image",
    ),
  });
  const projected = {
    ...model,
    baseUrl: normalized.baseUrl,
    ...(normalized.compat !== undefined ? { compat: normalized.compat } : {}),
  };
  copyModelOutputLimit(model, projected);
  return projected;
}

export function toProjectedCatalogRuntimeModel(
  model: ProjectedUpstreamProviderCatalogModel | undefined,
): ProviderRuntimeModel | undefined {
  if (!model) {
    return undefined;
  }
  const outputLimit = modelOutputLimitSource(model, model);
  const { inference: existingInference, ...base } = model;
  let inference = existingInference;
  if (existingInference?.audioInput !== undefined) {
    const { audioInput: _audioInput, ...rest } = existingInference;
    inference = Object.keys(rest).length > 0 ? rest : undefined;
  }
  return {
    ...base,
    maxTokensSource:
      outputLimit.maxTokens === undefined ? undefined : (outputLimit.source ?? "discovered"),
    ...(inference ? { inference } : {}),
    input: model.input.filter(
      (entry): entry is "text" | "image" => entry === "text" || entry === "image",
    ),
  };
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
  const eligibleCapabilities = collectEligibleLiveModelCapabilities(rows, (row) =>
    readLiveModelCatalogId(row)?.toLowerCase(),
  );
  const seen = new Set<string>();
  const models: ProjectedUpstreamProviderCatalogModel[] = [];
  for (const row of rows) {
    const id = readLiveModelCatalogId(row)?.toLowerCase();
    if (!id || seen.has(id)) {
      continue;
    }
    const eligible = eligibleCapabilities.get(id);
    if (!eligible) {
      continue;
    }
    seen.add(id);
    const entry = snapshot.get(id);
    if (entry && !entry.status) {
      const chat = eligible.chat;
      const effectiveChat = chat ?? entry.model.inference?.chat ?? true;
      const audioDecision = eligible.audioDecision;
      const routeAllowsAudio = entry.model.api !== "anthropic-messages";
      const nextInput =
        !effectiveChat || !routeAllowsAudio
          ? applyAudioInputModality(entry.model.input, false, true)
          : audioDecision === true
            ? applyAudioInputModality(entry.model.input, true)
            : audioDecision === false
              ? applyAudioInputModality(entry.model.input, false, true)
              : entry.model.input;
      const audioDenied = effectiveChat && audioDecision === false;
      const clearStaleAudioDenial =
        effectiveChat &&
        routeAllowsAudio &&
        audioDecision === true &&
        entry.model.inference?.audioInput === false;
      const inferenceChanged =
        chat !== undefined ||
        (audioDenied && entry.model.inference?.audioInput !== false) ||
        clearStaleAudioDenial;
      let nextInference = entry.model.inference;
      if (inferenceChanged) {
        const base = { ...entry.model.inference };
        if (chat !== undefined) {
          delete base.chatEvidence;
        }
        if (audioDenied) {
          base.audioInput = false;
        } else if (clearStaleAudioDenial) {
          delete base.audioInput;
        }
        nextInference =
          effectiveChat &&
          chat === undefined &&
          base.chatEvidence === undefined &&
          base.decision === undefined &&
          base.audioInput === undefined
            ? undefined
            : { ...base, chat: effectiveChat };
      }
      if (!inferenceChanged && nextInput === entry.model.input) {
        models.push(entry.model);
      } else {
        const { inference: _existingInference, ...modelWithoutInference } = entry.model;
        const projected = {
          ...modelWithoutInference,
          ...(nextInput !== entry.model.input ? { input: nextInput } : {}),
          ...(nextInference ? { inference: nextInference } : {}),
        };
        copyModelOutputLimit(entry.model, projected);
        models.push(projected);
      }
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
