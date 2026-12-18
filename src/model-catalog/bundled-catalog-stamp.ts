import { readFileSync } from "node:fs";

const BUILD_INFO_CANDIDATES = [
  "../build-info.json",
  "../../build-info.json",
  "./build-info.json",
] as const;
const buildStamps = new Map<string, number | undefined>();

export function bundledCatalogGeneratedAt(moduleUrl = import.meta.url): number | undefined {
  if (buildStamps.has(moduleUrl)) {
    return buildStamps.get(moduleUrl);
  }
  for (const candidate of BUILD_INFO_CANDIDATES) {
    try {
      const info = JSON.parse(readFileSync(new URL(candidate, moduleUrl), "utf8")) as {
        modelCatalogUpdatedAt?: unknown;
      };
      if (typeof info.modelCatalogUpdatedAt !== "string") {
        continue;
      }
      const generatedAt = Date.parse(info.modelCatalogUpdatedAt);
      if (Number.isFinite(generatedAt) && generatedAt > 0) {
        buildStamps.set(moduleUrl, generatedAt);
        return generatedAt;
      }
    } catch {}
  }
  buildStamps.set(moduleUrl, undefined);
  return undefined;
}
