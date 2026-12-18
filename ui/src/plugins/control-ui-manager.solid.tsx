import {
  Errored,
  For,
  Loading,
  Show,
  action,
  createMemo,
  createOptimistic,
  createSignal,
  onSettled,
} from "solid-js";
import { SettingsRow, SettingsSection } from "../components/solid/settings-ui.tsx";
import { registerPluginManagementEnglish } from "../i18n/locales/en-plugin-management.ts";
import { formatUiError } from "../lib/format-error.ts";
import type { PluginCatalogItem } from "../lib/plugins/index.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { projectMutableSource, projectOwner } from "../lib/reactive/projection.ts";
import { showToast } from "../lib/toast.ts";
import { CustomPluginUiDisabled } from "./control-ui-disabled.solid.tsx";

registerEnglishCatalog(registerPluginManagementEnglish);

export function PluginManager(props: { inventory?: readonly PluginCatalogItem[] }) {
  const context = useApplication();
  const [reloading, setReloading] = createOptimistic(false);
  const [operationRead, setOperationRead] = createSignal<{
    result: Promise<void>;
    revision: number;
  } | null>(null);
  const source = projectOwner(context.plugins, (runtime) => runtime);
  const connection = projectOwner(
    context.gateway,
    (gateway) => gateway.connectionRevision,
    Object.is,
  );
  let reloadLifetime = Promise.withResolvers<void>();
  const retry: { revision: number | null } = { revision: null };
  const retryRevision = projectMutableSource(retry, (state) => state.revision);
  const refreshing = () => retryRevision.read() === connection.read();
  onSettled(() => {
    const stop = connection.subscribe(() => {
      reloadLifetime.resolve();
      reloadLifetime = Promise.withResolvers<void>();
    });
    return () => {
      stop();
      reloadLifetime.resolve();
    };
  });
  const completion = createMemo(() => {
    const read = operationRead();
    return read?.revision === connection.read() ? read.result.then(() => null) : null;
  });
  const observe = (result: Promise<void>) => {
    void result.catch(() => undefined);
    setOperationRead({ result, revision: context.gateway.connectionRevision });
  };
  const retryCatalog = () => {
    const revision = context.gateway.connectionRevision;
    if (retry.revision === revision) {
      return;
    }
    retry.revision = revision;
    retryRevision.publish();
    const result = source.read().refresh();
    observe(result);
    const settle = () => {
      if (retry.revision === revision) {
        retry.revision = null;
        retryRevision.publish();
      }
    };
    void result.then(settle, settle);
  };
  const reload = action(function* (result: Promise<void>, retired: Promise<void>) {
    setReloading(true);
    yield Promise.race([result, retired]);
  });
  const replacements = createMemo(() => source.read().registrations("replacements"));
  const surfaces = createMemo(() => [
    ...new Set(replacements().map((entry) => entry.value.surface)),
  ]);
  return (
    <openclaw-plugin-manager style={{ display: "contents" }}>
      <Show
        when={
          replacements().length ||
          source.read().errors.length ||
          (source.read().hasPlugins && source.read().canReload)
        }
      >
        <SettingsSection title={t("pluginUi.customize")} carapace>
          <SettingsRow
            title={t("pluginUi.selectionScope")}
            carapace
            stackedOnNarrow
            control={
              <>
                <Show when={source.read().canReload}>
                  <button
                    class="btn btn--sm oc-action oc-action-secondary"
                    type="button"
                    disabled={reloading()}
                    onClick={() => {
                      const retired = reloadLifetime.promise;
                      observe(reload(source.read().reload(), retired));
                    }}
                  >
                    {t("pluginUi.reload")}
                  </button>
                </Show>
                <button
                  class="btn btn--sm oc-action oc-action-secondary"
                  type="button"
                  disabled={refreshing()}
                  aria-busy={refreshing() ? "true" : "false"}
                  onClick={retryCatalog}
                >
                  <span
                    class="btn__spinner"
                    aria-hidden="true"
                    style={refreshing() ? undefined : { visibility: "hidden", animation: "none" }}
                  />
                  {t("common.retry")}
                </button>
              </>
            }
          />
          <For each={surfaces()}>
            {(surface) => (
              <SettingsRow
                title={t(`pluginUi.surface.${surface}`)}
                carapace
                stackedOnNarrow
                control={
                  <>
                    <select
                      class="settings-select oc-select"
                      aria-label={t(`pluginUi.surface.${surface}`)}
                      value={source.read().selectedReplacement(surface)?.key ?? ""}
                      onChange={(event) =>
                        source.read().selectReplacement(surface, event.currentTarget.value || null)
                      }
                    >
                      <option value="">{t("pluginUi.builtin")}</option>
                      <For
                        each={replacements().filter((entry) => entry.value.surface === surface)}
                        keyed={(entry) => entry.key}
                      >
                        {(entry) => (
                          <option value={entry().key}>
                            {entry().value.label} ({entry().pluginId})
                          </option>
                        )}
                      </For>
                    </select>
                    <button
                      type="button"
                      class="btn btn--sm oc-action oc-action-secondary"
                      aria-label={t("pluginUi.keepViewFor", {
                        surface: t(`pluginUi.surface.${surface}`),
                      })}
                      onClick={() => {
                        const runtime = source.read();
                        runtime.selectReplacement(
                          surface,
                          runtime.selectedReplacement(surface)?.key ?? null,
                        );
                        showToast({ severity: "success", message: t("pluginUi.viewKept") });
                      }}
                    >
                      {t("pluginUi.keepView")}
                    </button>
                  </>
                }
              />
            )}
          </For>
          <For each={source.read().errors} keyed={(entry) => entry.pluginId}>
            {(entry) => {
              const title = createMemo(() => {
                const id = entry().pluginId;
                if (id === "host") {
                  return id;
                }
                return (
                  props.inventory
                    ?.find((plugin) => plugin.installed && plugin.id === id)
                    ?.name.trim() || id
                );
              });
              return (
                <SettingsRow
                  title={title()}
                  description={title() !== entry().pluginId ? entry().pluginId : undefined}
                  carapace
                  stacked
                  role={entry().code === "custom-plugin-ui-disabled" ? "status" : "alert"}
                  control={
                    <Show
                      when={entry().code === "custom-plugin-ui-disabled"}
                      fallback={<span>{entry().message}</span>}
                    >
                      <CustomPluginUiDisabled context={context} pluginId={entry().pluginId} />
                    </Show>
                  }
                />
              );
            }}
          </For>
          <For each={!reloading() && operationRead() ? [operationRead()!] : []}>
            {() => (
              <Errored
                fallback={(error) => {
                  const message = () => {
                    const value = error();
                    return formatUiError(value);
                  };
                  return <SettingsRow title={message()} role="alert" carapace />;
                }}
              >
                <Loading>{completion()}</Loading>
              </Errored>
            )}
          </For>
        </SettingsSection>
      </Show>
    </openclaw-plugin-manager>
  );
}
