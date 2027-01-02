import type { JSX } from "@solidjs/web";
import { Errored, For, Loading, Show, createMemo, lazy } from "solid-js";
import { HubTabs } from "../../components/solid/hub-tabs.tsx";
import { Icon, sessionIconMask } from "../../components/solid/icon.tsx";
import {
  SettingsEmpty,
  SettingsLoadingSkeleton,
  SettingsPage,
  SettingsUnavailable,
} from "../../components/solid/settings-ui.tsx";
import { formatUiError } from "../../lib/format-error.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { createPendingFocus } from "../../lib/reactive/pending-focus.ts";
import { createProgressiveList } from "../../lib/reactive/progressive-list.ts";
import { renderPluginCompatibilityNotices } from "./overview.tsx";
import { renderPluginStateWord } from "./plugin-card.tsx";
import { pluginRowKey, renderPluginRowMessage } from "./plugin-row-message.tsx";
import { PluginArtTile } from "./presentation.tsx";
import { PluginRetryError } from "./settings-retry-error.tsx";
import type { InventoryProps } from "./settings-view.tsx";

const AdvancedSettings = lazy(() => import("./settings-advanced.tsx"), {
  export: "AdvancedSettings",
});

function InstalledInventory(props: InventoryProps): JSX.Element {
  const query = createMemo(() => props.query.trim().toLocaleLowerCase().normalize("NFC"));
  const plugins = createMemo(() =>
    (props.result?.plugins ?? [])
      .filter(
        (plugin) =>
          plugin.installed &&
          (!query() ||
            [plugin.name, plugin.id, plugin.description, plugin.packageName].some((value) =>
              value?.toLocaleLowerCase().normalize("NFC").includes(query()),
            )),
      )
      .toSorted((left, right) => left.name.localeCompare(right.name)),
  );
  return (
    <Show
      when={props.result}
      fallback={
        <div class="settings-group oc-settings-group">
          {!props.connected ? (
            <SettingsUnavailable message={t("pluginsPage.connectToManage")} />
          ) : props.loading ? (
            <SettingsLoadingSkeleton rows={4} carapace />
          ) : props.error ? (
            <PluginRetryError error={props.error} onRetry={props.onRefresh} />
          ) : (
            <SettingsEmpty
              message={
                props.query ? t("pluginsPage.noSettingsMatches") : t("pluginsPage.noInstalled")
              }
              carapace
            />
          )}
        </div>
      }
    >
      <InstalledRows {...props} plugins={plugins()} />
    </Show>
  );
}

function InstalledRows(
  props: InventoryProps & {
    plugins: NonNullable<InventoryProps["result"]>["plugins"];
  },
): JSX.Element {
  const visible = createProgressiveList(() => props.plugins, { initial: 20, batch: 200 });
  let returnLink: HTMLAnchorElement | undefined;
  const registerReturnLink = (id: string) => {
    if (id !== props.returnPluginId) {
      return undefined;
    }
    return (link: HTMLAnchorElement) => {
      returnLink = link;
    };
  };
  createPendingFocus(visible.pending, {
    requested: (_, previous) => (previous === undefined ? true : undefined),
    ready: (pending) => !pending,
    focus: () => {
      if (document.activeElement === document.body) {
        returnLink?.focus();
      }
    },
  });
  return (
    <div class="settings-group oc-settings-group" aria-busy={visible.pending() ? "true" : "false"}>
      {props.error ? <PluginRetryError error={props.error} onRetry={props.onRefresh} /> : null}
      <Show
        when={props.plugins.length > 0}
        fallback={
          <SettingsEmpty
            message={
              props.query ? t("pluginsPage.noSettingsMatches") : t("pluginsPage.noInstalled")
            }
            carapace
          />
        }
      >
        <For each={visible.items()} keyed={(plugin) => plugin.id}>
          {(plugin) => {
            const state = createMemo(() => plugin().state);
            return (
              <article
                class="settings-row settings-row--nav plugins-settings-row oc-settings-row"
                id={`plugins.entries.${plugin().id}`}
                data-plugin-id={plugin().id}
                onClick={(event: Event) => {
                  const target = event.target;
                  if (!(target instanceof Element) || !target.closest("button, a")) {
                    props.onOpenPlugin(plugin().id);
                  }
                }}
              >
                <PluginArtTile
                  registerIcon={props.registerIcon}
                  slug={plugin().id}
                  name={plugin().name}
                  iconUrl={props.iconUrls[plugin().id]}
                  onIconError={() => props.onIconError(plugin().id)}
                  loading={props.iconLoading?.(plugin().id)}
                />
                <div class="settings-row__text oc-settings-row-content">
                  <a
                    ref={[registerReturnLink(plugin().id)]}
                    class="settings-row__text plugins-settings-row__link"
                    href={props.pluginHref(plugin().id)}
                    onClick={(event: MouseEvent) =>
                      handleNavigationClick(event, () => props.onOpenPlugin(plugin().id))
                    }
                  >
                    <span class="settings-row__title oc-settings-row-title">{plugin().name}</span>
                    <span class="settings-row__desc oc-settings-row-description">
                      {plugin().description || t("pluginsPage.optionalCapability")}
                    </span>
                  </a>
                  {renderPluginCompatibilityNotices(plugin().compatibilityNotices)}
                </div>
                <div class="settings-row__control oc-settings-row-control">
                  {(() => {
                    const value = state();
                    return value === "not-installed" ? null : renderPluginStateWord(value);
                  })()}
                  <span class="settings-row__chevron" aria-hidden="true">
                    <i
                      class="session-css-icon"
                      style={{ "mask-image": sessionIconMask("chevronRight", 1.6) }}
                    />
                  </span>
                </div>
                {renderPluginRowMessage(props.messages[pluginRowKey(plugin().id)])}
              </article>
            );
          }}
        </For>
      </Show>
    </div>
  );
}

export function renderPluginSettingsInventory(props: InventoryProps): JSX.Element {
  const body = (
    <>
      {props.tab === "installed" ? (
        <>
          <label class="plugins-settings-search">
            <span class="settings-control__sr-label">{t("pluginsPage.searchInstalled")}</span>
            <span aria-hidden="true">
              <Icon name="search" />
            </span>
            <input
              class="settings-input"
              type="search"
              aria-label={t("pluginsPage.searchInstalled")}
              placeholder={t("pluginsPage.searchInstalled")}
              value={props.query}
              onInput={(event) => props.onQueryChange(event.currentTarget.value)}
            />
          </label>
          <InstalledInventory {...props} />
        </>
      ) : (
        <Errored
          fallback={(error, reset) => (
            <PluginRetryError error={formatUiError(error())} onRetry={reset} />
          )}
        >
          <Loading fallback={<SettingsLoadingSkeleton rows={4} carapace />}>
            <AdvancedSettings {...props} />
          </Loading>
        </Errored>
      )}
    </>
  );
  return (
    <SettingsPage carapace={true}>
      <div class="plugins-settings-content">
        <div class="plugins-settings-toolbar">
          <HubTabs
            id="plugin-settings"
            active={props.tab}
            tabs={[
              { value: "installed", label: t("pluginsPage.settingsInstalled") },
              { value: "advanced", label: t("pluginsPage.advanced") },
            ]}
            ariaLabel={t("pluginsPage.settingsTabs")}
            panelId="plugin-settings-panel"
            variant="sub"
            class="plugins-settings-tabs"
            carapace
            onSelect={props.onTabChange}
          />
          <Show when={props.exploreHref}>
            {(href) => (
              <a
                class="btn oc-action plugins-settings-explore"
                href={href()}
                onClick={(event: MouseEvent) => {
                  const openCatalog = props.onOpenCatalog;
                  if (openCatalog) {
                    handleNavigationClick(event, openCatalog);
                  }
                }}
              >
                {t("pluginsPage.exploreTitle")}
              </a>
            )}
          </Show>
        </div>
        <div
          id="plugin-settings-panel"
          role="tabpanel"
          aria-labelledby={`plugin-settings-tab-${props.tab}`}
        >
          {body}
        </div>
      </div>
    </SettingsPage>
  );
}
