import { LruCache } from "../infra/lru-cache.js";
import type { ProviderFastModePolicyContext } from "../plugin-sdk/provider-model-types.js";
import { notifyPreparedModelRuntimePublication } from "./prepared-model-runtime.publication-events.js";

type FastModeSupportQuestion = {
  key: string;
  pluginIds: readonly string[];
  resolve: (context: ProviderFastModePolicyContext) => boolean | undefined;
  context: ProviderFastModePolicyContext;
};

const given = new LruCache<FastModeSupportQuestion & { support: boolean | undefined }>(1_024);
const changed = new Set<string>();
const revisions = new Map<string, number>();

export const getFastModeSupportRevision = (pluginIds: readonly string[]) =>
  pluginIds.reduce((sum, pluginId) => sum + (revisions.get(pluginId) ?? 0), 0);

export function answerFastModeSupport(question: FastModeSupportQuestion): boolean | undefined {
  const support = question.resolve(question.context);
  const previous = given.peek(question.key);
  if (previous && previous.support !== support) {
    question.pluginIds.forEach((pluginId) => changed.add(pluginId));
  }
  given.set(question.key, { ...question, support });
  return support;
}

export function publishChangedFastModeSupport(pluginId: string): void {
  for (const key of given.keys()) {
    const question = given.peek(key);
    if (!question?.pluginIds.includes(pluginId)) {
      continue;
    }
    try {
      const support = question.resolve(question.context);
      if (support !== question.support) {
        given.replaceExisting(key, { ...question, support });
        changed.add(pluginId);
      }
    } catch {
      given.delete(key);
      changed.add(pluginId);
    }
  }
  if (changed.delete(pluginId)) {
    revisions.set(pluginId, (revisions.get(pluginId) ?? 0) + 1);
    notifyPreparedModelRuntimePublication({
      phase: "catalog-observation",
      modelFactsChanged: false,
    });
  }
}
