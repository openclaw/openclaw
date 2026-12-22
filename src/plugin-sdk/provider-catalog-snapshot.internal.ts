import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import { normalizeModelCompat } from "../plugins/provider-model-compat.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import {
  applyAudioInputModality,
  readEligibleOpenAICompatibleLiveModelId,
  readLiveModelAudioInputDecision,
  readLiveModelChatCapability,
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
  return {
    ...model,
    baseUrl: normalized.baseUrl,
    ...(normalized.compat !== undefined ? { compat: normalized.compat } : {}),
  };
}

export function toProjectedCatalogRuntimeModel(
  model: ProjectedUpstreamProviderCatalogModel | undefined,
): ProviderRuntimeModel | undefined {
  if (!model) {
    return undefined;
  }
  return {
    ...model,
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
  const byId = new Map<string, ProjectedUpstreamProviderCatalogModel>();
  for (const row of rows) {
    const id = readLiveModelCatalogId(row)?.toLowerCase();
    if (!id) {
      continue;
    }
    const record = asOptionalRecord(row);
    const eligible =
      record !== undefined && readEligibleOpenAICompatibleLiveModelId(record) !== undefined;
    const audioDecision = eligible ? readLiveModelAudioInputDecision(record) : undefined;
    const existing = byId.get(id);
    if (existing) {
      if (
        record &&
        existing.inference?.chat !== false &&
        readLiveModelChatCapability(record) !== false &&
        eligible
      ) {
        if (audioDecision === false && existing.inference?.audioInput !== false) {
          const nextInput = applyAudioInputModality(existing.input, false, true);
          byId.set(id, {
            ...existing,
            ...(nextInput !== existing.input ? { input: nextInput } : {}),
            inference: {
              ...existing.inference,
              chat: existing.inference?.chat ?? true,
              audioInput: false,
            },
          });
        } else if (
          audioDecision === true &&
          existing.inference?.audioInput !== false &&
          existing.api !== "anthropic-messages"
        ) {
          const nextInput = applyAudioInputModality(existing.input, true);
          if (nextInput !== existing.input) {
            byId.set(id, { ...existing, input: nextInput });
          }
        }
      }
      continue;
    }
    const entry = snapshot.get(id);
    if (entry && !entry.status) {
      const chat = readLiveModelChatCapability(row);
      const effectiveChat = chat ?? entry.model.inference?.chat ?? true;
      const routeAllowsAudio = entry.model.api !== "anthropic-messages";
      const nextInput =
        !effectiveChat || !routeAllowsAudio
          ? applyAudioInputModality(entry.model.input, false, true)
          : audioDecision === true
            ? applyAudioInputModality(entry.model.input, true)
            : audioDecision === false
              ? applyAudioInputModality(entry.model.input, false, true)
              : entry.model.input;
      const { chatEvidence: _guess, ...strippedInference } = entry.model.inference ?? {};
      const audioDenied = effectiveChat && audioDecision === false;
      const inferenceChanged =
        chat !== undefined || (audioDenied && entry.model.inference?.audioInput !== false);
      const nextInference = !inferenceChanged
        ? undefined
        : chat !== undefined
          ? {
              ...strippedInference,
              chat: effectiveChat,
              ...(audioDenied ? { audioInput: false } : {}),
            }
          : {
              ...entry.model.inference,
              chat: effectiveChat,
              audioInput: false,
            };
      byId.set(
        id,
        !inferenceChanged && nextInput === entry.model.input
          ? entry.model
          : {
              ...entry.model,
              ...(nextInput !== entry.model.input ? { input: nextInput } : {}),
              ...(nextInference ? { inference: nextInference } : {}),
            },
      );
    }
  }
  return [...byId.values()];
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
