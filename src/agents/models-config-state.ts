import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ModelProviderConfig } from "../config/types.models.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { KeyedAsyncQueue } from "../plugin-sdk/keyed-async-queue.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type ModelKeyNormalizer = (provider: string, model: string) => string;

type ModelsJsonCostCache = {
  providers: Record<string, ModelProviderConfig> | undefined;
};

type ModelsJsonState = {
  writeQueue: KeyedAsyncQueue;
  readyCache: Map<string, Promise<void>>;
  costCache: Map<string, ModelsJsonCostCache>;
  costRevision: number;
};

export const MODELS_JSON_STATE = resolveGlobalSingleton<ModelsJsonState>(
  Symbol.for("openclaw.modelsJsonState"),
  () => ({
    writeQueue: new KeyedAsyncQueue(),
    readyCache: new Map(),
    costCache: new Map(),
    costRevision: 0,
  }),
);

export function readModelsJsonCostSourceRevision(): number {
  return MODELS_JSON_STATE.costRevision;
}

export function publishModelsJsonCostSource(agentDir: string, contents: string | null) {
  const previous = MODELS_JSON_STATE.costCache.get(agentDir);
  const source = cacheModelsJsonCostSource(agentDir, contents);
  if (!isDeepStrictEqual(previous?.providers, source.providers)) {
    MODELS_JSON_STATE.costRevision += 1;
  }
  return source;
}

function cacheModelsJsonCostSource(agentDir: string, contents: string | null) {
  let providers: Record<string, ModelProviderConfig> | undefined;
  try {
    // SAFETY: pricing's guarded index treats malformed provider data as absent; catalog parsing owns model validation.
    providers = contents ? (JSON.parse(contents) as ModelsJsonCostCache)?.providers : undefined;
  } catch {
    providers = undefined;
  }
  const source = { providers };
  MODELS_JSON_STATE.costCache.set(agentDir, source);
  pruneMapToMaxSize(MODELS_JSON_STATE.costCache, 128);
  return source;
}

async function readModelsJsonSource(agentDir: string, targetPath: string) {
  let contents: string | null;
  try {
    contents = await fs.readFile(targetPath, "utf8");
  } catch (error) {
    // SAFETY: readFile rejects with Node filesystem errors carrying an optional errno code.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    contents = null;
  }
  return { contents, pricing: cacheModelsJsonCostSource(agentDir, contents) };
}

export async function captureModelsJsonSource(agentDir: string) {
  const targetPath = path.join(agentDir, "models.json");
  return MODELS_JSON_STATE.writeQueue.enqueue(targetPath, () =>
    readModelsJsonSource(agentDir, targetPath),
  );
}

export async function captureModelsJsonCostSource(agentDir: string) {
  const cached = MODELS_JSON_STATE.costCache.get(agentDir);
  if (cached) {
    return cached;
  }
  const targetPath = path.join(agentDir, "models.json");
  return MODELS_JSON_STATE.writeQueue.enqueue(
    targetPath,
    async () =>
      MODELS_JSON_STATE.costCache.get(agentDir) ??
      (await readModelsJsonSource(agentDir, targetPath)).pricing,
  );
}
