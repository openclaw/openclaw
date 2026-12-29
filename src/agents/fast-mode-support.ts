import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ProviderFastModePolicyContext } from "../plugin-sdk/provider-model-types.js";
import type { PluginProviderRegistration } from "../plugins/provider-plugin.types.js";
import { notifyPreparedModelRuntimePublication } from "./prepared-model-runtime.publication-events.js";

type FastModeAnswer = { context: ProviderFastModePolicyContext; support: boolean | undefined };
type ProviderAnswers = {
  changed: boolean;
  configs: Array<{ config: WeakRef<OpenClawConfig>; given: Map<string, FastModeAnswer> }>;
};

type FastModeProvider = Pick<PluginProviderRegistration, "pluginId" | "provider">;

const answersByProvider = new Map<string, ProviderAnswers>();

function readLiveAnswers({ pluginId, provider }: FastModeProvider): ProviderAnswers {
  const key = `${pluginId}\0${provider.id}`;
  const answers = answersByProvider.get(key) ?? { changed: false, configs: [] };
  answers.configs = answers.configs.filter(({ config }) => config.deref());
  answersByProvider.set(key, answers);
  return answers;
}

export function answerFastModeSupport(
  registered: FastModeProvider,
  config: OpenClawConfig,
  context: ProviderFastModePolicyContext,
): Readonly<FastModeAnswer> {
  const support = registered.provider.resolveFastModeSupport?.(context);
  const answers = readLiveAnswers(registered);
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

export function publishChangedFastModeSupport(registered: FastModeProvider): void {
  const answers = readLiveAnswers(registered);
  for (const { given } of answers.configs) {
    for (const answer of given.values()) {
      try {
        const support = registered.provider.resolveFastModeSupport?.(answer.context);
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
