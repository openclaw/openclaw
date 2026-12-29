import type { ProviderFastModePolicyContext } from "../plugin-sdk/provider-model-types.js";
import { notifyPreparedModelRuntimePublication } from "./prepared-model-runtime.publication-events.js";

type FastModeCatalog = {
  isCurrent: () => boolean;
  refresh: (pluginId: string) => boolean;
};

export type FastModeQuestion = {
  resolve: (context: ProviderFastModePolicyContext) => boolean | undefined;
  context: ProviderFastModePolicyContext;
  support: boolean | undefined;
};

type ServedFastModeQuestion = FastModeQuestion & { ownerIsCurrent: () => boolean };

export type ServedFastModeSupport = {
  pluginId: string;
  questions: Map<string, ServedFastModeQuestion>;
};

const catalogs = new Set<WeakRef<FastModeCatalog>>();
const servedByServices = new Set<ServedFastModeSupport>();

export function trackFastModeCatalog(catalog: FastModeCatalog): void {
  for (const tracked of catalogs) {
    if (!tracked.deref()) {
      catalogs.delete(tracked);
    }
  }
  catalogs.add(new WeakRef(catalog));
}

export function trackServedFastModeSupport(pluginId: string) {
  const served: ServedFastModeSupport = { pluginId, questions: new Map() };
  servedByServices.add(served);
  return { served, release: () => servedByServices.delete(served) };
}

export function recordServedFastModeSupport(
  pluginId: string,
  key: string,
  question: ServedFastModeQuestion,
): void {
  for (const served of servedByServices) {
    if (served.pluginId === pluginId) {
      releaseRetiredQuestions(served);
      served.questions.set(key, question);
    }
  }
}

function releaseRetiredQuestions({ questions }: ServedFastModeSupport): void {
  for (const [key, question] of questions) {
    if (!question.ownerIsCurrent()) {
      questions.delete(key);
    }
  }
}

export function refreshFastModeQuestions(questions: Iterable<FastModeQuestion>): boolean {
  let changed = false;
  for (const question of questions) {
    try {
      const support = question.resolve(question.context);
      changed ||= support !== question.support;
      question.support = support;
    } catch {
      continue;
    }
  }
  return changed;
}

export function publishChangedFastModeSupport(served: ServedFastModeSupport): void {
  releaseRetiredQuestions(served);
  let changed = refreshFastModeQuestions(served.questions.values());
  for (const tracked of catalogs) {
    const catalog = tracked.deref();
    if (!catalog?.isCurrent()) {
      catalogs.delete(tracked);
      continue;
    }
    changed = catalog.refresh(served.pluginId) || changed;
  }
  if (changed) {
    notifyPreparedModelRuntimePublication({
      phase: "catalog-observation",
      modelFactsChanged: false,
    });
  }
}
