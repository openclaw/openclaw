import { createMemo, For, onSettled, Show } from "solid-js";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import {
  SettingsRow,
  SettingsSection,
  SettingsSegmented,
} from "../../components/solid/settings-ui.tsx";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { formatResourceBytes } from "../../lib/format.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { projectGateway } from "../../lib/reactive/application.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import "../../styles/model-providers.css";
import {
  defaultModelPullProvider,
  MODEL_PULL_PROVIDERS,
  MODEL_PULL_START_METHOD,
  modelPullCancelsServerWork,
  modelPullOperations,
  modelPullPercent,
  type ModelPullProvider,
  type ModelPullRun,
} from "./model-pull.ts";
import { ModelSearch } from "./model-search-list.tsx";
import { MODEL_SEARCH_METHOD } from "./model-search.ts";

registerEnglishCatalog(registerSettingsEnglish);

const providerLabel = (provider: ModelPullProvider) =>
  t(
    provider === "llmman"
      ? "modelProviders.pull.providerLlmman"
      : "modelProviders.pull.providerOllama",
  );

function stopLabelKey(run: ModelPullRun) {
  const cancels = modelPullCancelsServerWork(run.provider);
  if (run.phase === "cancelling") {
    return cancels ? "modelProviders.pull.cancelling" : "modelProviders.pull.stoppingWatch";
  }
  return cancels ? "modelProviders.pull.cancel" : "modelProviders.pull.stopWatching";
}

function PullProgress(props: { run: ModelPullRun; onCancel: () => void }) {
  const percent = () => modelPullPercent(props.run);
  return (
    <SettingsRow
      info
      role="status"
      title={props.run.status || t("modelProviders.pull.preparing")}
      description={
        <>
          <progress
            style={{ width: "100%", "accent-color": "var(--accent)" }}
            max={100}
            value={percent() ?? undefined}
            aria-label={t("modelProviders.pull.progressLabel", { model: props.run.model })}
          />
          <Show when={props.run.total !== undefined && props.run.completed !== undefined}>
            <span>
              {t("modelProviders.pull.bytes", {
                completed: formatResourceBytes(props.run.completed ?? 0),
                total: formatResourceBytes(props.run.total ?? 0),
              })}
              {percent() === null ? "" : ` (${percent()}%)`}
            </span>
          </Show>
          <For each={props.run.notices}>{(notice) => <span>{notice}</span>}</For>
        </>
      }
      control={
        <button
          type="button"
          class="btn btn--sm"
          disabled={props.run.phase === "cancelling"}
          onClick={() => props.onCancel()}
        >
          {t(stopLabelKey(props.run))}
        </button>
      }
    />
  );
}

export function createModelPullSection(gateway: ApplicationGateway) {
  const owner = modelPullOperations(gateway);
  const view = projectOwner(owner, (source) => source.state);
  const gatewayState = projectGateway(gateway);
  const canPull = createMemo(() =>
    canCallGatewayMethod(gatewayState.read().snapshot, MODEL_PULL_START_METHOD, "operator.admin"),
  );
  const canSearch = createMemo(() =>
    canCallGatewayMethod(gatewayState.read().snapshot, MODEL_SEARCH_METHOD, "operator.admin"),
  );
  const state = () => view.read();
  const run = () => state().run;
  const running = () => run()?.phase === "pulling" || run()?.phase === "cancelling";
  return function ModelPullSection(props: {
    onPulled: () => void;
    configuredProviders: readonly string[];
  }) {
    onSettled(() => owner.onPulled(props.onPulled));
    const selected = () => state().provider ?? defaultModelPullProvider(props.configuredProviders);
    return (
      <Show when={canPull()}>
        <SettingsSection
          carapace
          title={t("modelProviders.pull.title")}
          description={t("modelProviders.pull.description")}
          notice={
            <Show when={run()}>
              {(current) => (
                <>
                  <Show when={current().phase === "succeeded"}>
                    <InlineAlert tone="success" onDismiss={() => owner.dismiss()}>
                      {current().provider === "ollama"
                        ? t("modelProviders.pull.succeededOllama", {
                            model: current().model,
                          })
                        : t("modelProviders.pull.succeeded", {
                            model: current().model,
                            provider: providerLabel(current().provider),
                          })}
                    </InlineAlert>
                  </Show>
                  <Show when={current().phase === "failed"}>
                    <InlineAlert tone="danger" onDismiss={() => owner.dismiss()}>
                      {t("modelProviders.pull.failed", {
                        model: current().model,
                        provider: providerLabel(current().provider),
                        reason: current().message,
                      })}
                    </InlineAlert>
                  </Show>
                  <Show when={current().phase === "cancelled"}>
                    <InlineAlert tone="info" onDismiss={() => owner.dismiss()}>
                      {t("modelProviders.pull.cancelled", { model: current().model })}
                    </InlineAlert>
                  </Show>
                  <Show when={current().phase === "detached"}>
                    <InlineAlert tone="info" onDismiss={() => owner.dismiss()}>
                      {t("modelProviders.pull.detached", {
                        model: current().model,
                        provider: providerLabel(current().provider),
                      })}
                    </InlineAlert>
                  </Show>
                  <Show when={running() && current().message}>
                    <InlineAlert tone="danger">{current().message}</InlineAlert>
                  </Show>
                </>
              )}
            </Show>
          }
        >
          <SettingsRow
            info
            title={t("modelProviders.pull.provider")}
            control={
              <SettingsSegmented
                ariaLabel={t("modelProviders.pull.provider")}
                value={selected()}
                disabled={running()}
                options={MODEL_PULL_PROVIDERS.map((provider) => ({
                  value: provider,
                  label: providerLabel(provider),
                }))}
                onChange={(provider) => owner.setProvider(provider)}
              />
            }
          />
          <Show when={selected() === "llmman" && canSearch()}>
            <SettingsRow
              info
              stacked
              title={t("modelProviders.pull.search")}
              control={
                <ModelSearch
                  gateway={gateway}
                  disabled={running()}
                  onSelect={(name) => owner.setModel(name)}
                />
              }
            />
          </Show>
          <SettingsRow
            info
            stacked
            title={t("modelProviders.pull.model")}
            control={
              <form
                class="model-providers__inline-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void owner.start(selected());
                }}
              >
                <label class="field">
                  <input
                    type="text"
                    aria-label={t("modelProviders.pull.model")}
                    placeholder={t("modelProviders.pull.modelPlaceholder")}
                    autocomplete="off"
                    autocapitalize="off"
                    spellcheck="false"
                    value={state().model}
                    disabled={running()}
                    onInput={(event) => owner.setModel(event.currentTarget.value)}
                  />
                </label>
                <button
                  type="submit"
                  class="btn primary"
                  disabled={running() || !state().model.trim()}
                >
                  {t("modelProviders.pull.button")}
                </button>
              </form>
            }
          />
          <Show when={running() ? run() : undefined}>
            {(current) => <PullProgress run={current()} onCancel={() => void owner.cancel()} />}
          </Show>
        </SettingsSection>
      </Show>
    );
  };
}
