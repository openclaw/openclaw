import { isRecord } from "@openclaw/normalization-core/record-coerce";

export function withDefaultCatalogRefreshDisabled<T>(config: T): T {
  if (!isRecord(config)) {
    return config;
  }
  const { models } = config;
  if (models !== undefined && (!isRecord(models) || models.catalogRefresh !== undefined)) {
    return config;
  }
  return { ...config, models: { ...models, catalogRefresh: { enabled: false } } };
}
