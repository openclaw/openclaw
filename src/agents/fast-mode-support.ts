import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ProviderFastModePolicyContext } from "../plugin-sdk/provider-model-types.js";
import type { ProviderPlugin } from "../plugins/provider-plugin.types.js";
import { notifyPreparedModelRuntimePublication } from "./prepared-model-runtime.publication-events.js";

type FastModeAnswer = { context: ProviderFastModePolicyContext; support: boolean | undefined };
type ProviderAnswers = {
  changed: boolean;
  configs: Array<{ config: WeakRef<OpenClawConfig>; given: Map<string, FastModeAnswer> }>;
};

const answersByProvider = new WeakMap<ProviderPlugin, ProviderAnswers>();

function readLiveAnswers(provider: ProviderPlugin): ProviderAnswers {
  const answers = answersByProvider.get(provider) ?? { changed: false, configs: [] };
  answers.configs = answers.configs.filter(({ config }) => config.deref());
  answersByProvider.set(provider, answers);
  return answers;
}

export function answerFastModeSupport(
  provider: ProviderPlugin,
  config: OpenClawConfig,
  context: ProviderFastModePolicyContext,
): Readonly<FastModeAnswer> {
  const support = provider.resolveFastModeSupport?.(context);
  const answers = readLiveAnswers(provider);
  let live = answers.configs.find((entry) => entry.config.deref() === config);
  if (!live) {
    live = { config: new WeakRef(config), given: new Map() };
    answers.configs.push(live);
  }
  const key = JSON.stringify(context);
  const answer = live.given.get(key) ?? { context, support };
  answers.changed ||= answer.support !== support;
  answer.support = support;
  live.given.set(key, answer);
  return answer;
}

export function publishChangedFastModeSupport(provider: ProviderPlugin): void {
  const answers = readLiveAnswers(provider);
  for (const { given } of answers.configs) {
    for (const answer of given.values()) {
      try {
        const support = provider.resolveFastModeSupport?.(answer.context);
        answers.changed ||= answer.support !== support;
        answer.support = support;
      } catch {
        continue;
      }
    }
  }
  if (answers.changed) {
    answers.changed = false;
    notifyPreparedModelRuntimePublication({
      phase: "catalog-observation",
      modelFactsChanged: false,
    });
  }
}
