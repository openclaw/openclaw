import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import { normalizeModelCompat } from "../plugins/provider-model-compat.js";
import {
  readLiveModelChatCapability,
  projectUpstreamProviderCatalogModel,
  readLiveModelCatalogId,
  type ProjectedUpstreamProviderCatalogModel,
  type UpstreamProviderCatalog,
} from "./provider-catalog-live-normalize.internal.js";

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
    const normalized = normalizeModelCompat({
      ...decorated,
      input: decorated.input.filter(
        (kind): kind is "text" | "image" => kind === "text" || kind === "image",
      ),
    });
    const model: ProjectedUpstreamProviderCatalogModel = {
      ...decorated,
      baseUrl: normalized.baseUrl,
      ...(normalized.compat !== undefined ? { compat: normalized.compat } : {}),
    };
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
      const { chatEvidence: _guess, ...inference } = entry.model.inference ?? {};
      models.push(
        chat === undefined ? entry.model : { ...entry.model, inference: { ...inference, chat } },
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
