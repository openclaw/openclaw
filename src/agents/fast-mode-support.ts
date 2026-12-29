import type { ProviderFastModePolicyContext } from "../plugin-sdk/provider-model-types.js";
import { notifyPreparedModelRuntimePublication } from "./prepared-model-runtime.publication-events.js";

type ResolveFastModeSupport = (context: ProviderFastModePolicyContext) => boolean | undefined;
type PluginAnswers = {
  given: Map<string, { context: ProviderFastModePolicyContext; support: boolean | undefined }>;
  incomplete: boolean;
  changed: boolean;
  revision: number;
};

const MAX_ANSWERS_PER_PLUGIN = 1_024;
const plugins = new Map<string, PluginAnswers>();

export const getFastModeSupportRevision = (pluginIds: readonly string[]) =>
  pluginIds.reduce((sum, pluginId) => sum + (plugins.get(pluginId)?.revision ?? 0), 0);

export function answerFastModeSupport(question: {
  key: string;
  pluginIds: readonly string[];
  resolve: ResolveFastModeSupport;
  context: ProviderFastModePolicyContext;
}): boolean | undefined {
  const { key, context } = question;
  const support = question.resolve(context);
  for (const pluginId of question.pluginIds) {
    const answers = plugins.get(pluginId) ?? {
      given: new Map(),
      incomplete: false,
      changed: false,
      revision: 0,
    };
    plugins.set(pluginId, answers);
    const previous = answers.given.get(key);
    answers.changed ||= previous !== undefined && previous.support !== support;
    if (previous || answers.given.size < MAX_ANSWERS_PER_PLUGIN) {
      answers.given.set(key, { context, support });
    } else {
      answers.incomplete = true;
    }
  }
  return support;
}

export function publishChangedFastModeSupport(
  pluginId: string,
  resolve: ResolveFastModeSupport,
): void {
  const answers = plugins.get(pluginId);
  if (!answers) {
    return;
  }
  for (const [key, { context, support }] of answers.given) {
    try {
      const current = resolve(context);
      if (current !== support) {
        answers.given.set(key, { context, support: current });
        answers.changed = true;
      }
    } catch {
      answers.given.delete(key);
      answers.changed = true;
    }
  }
  if (answers.changed || answers.incomplete) {
    answers.changed = false;
    answers.revision++;
    notifyPreparedModelRuntimePublication({
      phase: "catalog-observation",
      modelFactsChanged: false,
    });
  }
}
