// Every provider this agent can connect, as rows on the page: no picker dialog in between.
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, Show } from "solid-js";
import { providerDisplayLabel } from "../../components/provider-icon-data.ts";
import { CatalogDiscoverySearch } from "../../components/solid/catalog-discovery.tsx";
import { RefreshButton } from "../../components/solid/refresh-button.tsx";
import {
  SettingsEmpty,
  SettingsLoadingSkeleton,
  SettingsSectionHeader,
} from "../../components/solid/settings-ui.tsx";
import { Tabs } from "../../components/solid/tabs.tsx";
import { canonicalModelAuthProviderId } from "../../lib/model-auth.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { ModelProviderIcon } from "../../lib/reactive/provider-presentation.tsx";
import { PluginCatalogGrid } from "../plugins/catalog-grid.tsx";
import type { LoginProvider } from "./login-providers.ts";
import "../../styles/hub-tabs.css";
import "../../styles/plugins.css";

const POPULAR_FALLBACK_SIZE = 8;

export type LocalCatalogProvider = {
  id: string;
  brandId: string;
  label: string;
  description: string;
  detected: boolean;
  actionLabel: string;
  onConnect: () => void;
};

function CatalogGroup(props: {
  title: string;
  count: number;
  connected: number;
  searching: boolean;
  tabbed?: boolean;
  actions?: JSX.Element;
  children: JSX.Element;
}) {
  const id = createUniqueId();
  const [expanded, setExpanded] = createSignal(true);
  const open = () => props.tabbed || expanded() || props.searching;
  return (
    <div class="model-providers__catalog-group">
      <Show when={!props.tabbed || props.actions || props.connected > 0}>
        <div class="model-providers__catalog-heading">
          <Show when={!props.tabbed}>
            <h3>
              <button
                type="button"
                class="btn btn--ghost btn--sm"
                aria-expanded={open() ? "true" : "false"}
                aria-controls={id}
                onClick={() => setExpanded(!expanded())}
              >
                <span aria-hidden="true">{open() ? "▾" : "▸"}</span>
                {props.title} <span class="muted">{props.count}</span>
              </button>
            </h3>
          </Show>
          <Show when={props.connected > 0}>
            <span class="model-providers__catalog-connected">
              {t("modelProviders.catalog.connectedCount", { count: String(props.connected) })}
            </span>
          </Show>
          {props.actions}
        </div>
      </Show>
      <div id={id} hidden={!open()}>
        {props.children}
      </div>
    </div>
  );
}

function CatalogCard(props: {
  id: string;
  brandId: string;
  label: string;
  description: string;
  status?: "connected" | "detected";
  actionLabel: string;
  disabled: boolean;
  onConnect: () => void;
  contentRef: (element: HTMLDivElement) => void;
}) {
  return (
    <article class="plugin-catalog-card plugin-catalog-row" data-models-catalog-provider={props.id}>
      <div class="plugin-catalog-card__content" ref={props.contentRef}>
        <div class="plugin-catalog-row__main">
          <span class="plugin-catalog-card__art plugin-catalog-card__art--fallback">
            <ModelProviderIcon provider={props.brandId} class="model-providers__icon" />
          </span>
          <div class="plugin-catalog-row__text">
            <div class="plugin-card-title-row">
              <h3>{props.label}</h3>
            </div>
            <p class="installed-plugins-card__summary">
              <Show when={props.status}>
                <span
                  class={
                    props.status === "connected"
                      ? "model-providers__catalog-connected"
                      : "model-providers__catalog-detected"
                  }
                >
                  {t(
                    props.status === "connected"
                      ? "modelProviders.catalog.connected"
                      : "modelProviders.catalog.detected",
                  )}
                </span>
                {props.description ? " · " : ""}
              </Show>
              {props.description}
            </p>
          </div>
          <div class="plugin-catalog-card__action">
            <button
              type="button"
              class="btn btn--sm plugin-catalog-card__install oc-action oc-action-secondary"
              aria-label={t("modelProviders.actionNamed", {
                action: props.actionLabel,
                name: props.label,
              })}
              disabled={props.disabled}
              onClick={() => props.onConnect()}
            >
              {props.actionLabel}
            </button>
          </div>
        </div>
      </div>
    </article>
  );
}

/** The ways in, in words; a provider already in use says so first. */
function waysIn(provider: LoginProvider): string {
  const ways = new Set<string>();
  for (const choice of provider.choices) {
    ways.add(
      t(
        choice.kind === "secret"
          ? "modelProviders.catalog.token"
          : "modelProviders.catalog.browserSignIn",
      ),
    );
  }
  if (provider.apiKeyProviders.length) {
    ways.add(t("modelProviders.status.apiKey"));
  }
  return [...ways].join(" · ");
}

export function ProviderCatalog(props: {
  providers: LoginProvider[];
  /** Providers the agent already uses; their rows offer another account. */
  connected: ReadonlySet<string>;
  /** Nothing is connected yet: this is the page's first action. */
  first: boolean;
  /** The provider list is still loading; hold its space instead of calling it empty. */
  loading: boolean;
  disabled: boolean;
  /** A provider link from another page starts the search on it. */
  providerQuery?: string;
  /** The page focuses the search when a link asks to connect a provider. */
  searchRef: (element: HTMLInputElement) => void;
  onConnect: (providerId: string) => void;
  onDiscover: () => void;
  discoverDisabled: boolean;
  onManage: (providerId: string) => void;
  renderLocal?: (search: { query: string }) => JSX.Element;
}) {
  // Only a different provider link clears what the user typed.
  const routeQuery = createMemo(() => props.providerQuery ?? "");
  const [draft, setDraft] = createSignal<string | undefined>(() => {
    routeQuery();
    return undefined;
  });
  const query = () => draft() ?? (props.first ? routeQuery() : "");
  const [showAll, setShowAll] = createSignal(false);
  const [tab, setTab] = createSignal("remote");
  const tabId = createUniqueId();
  const popular = createMemo(() => {
    const featured = props.providers.filter((provider) => provider.featured);
    return featured.length ? featured : props.providers.slice(0, POPULAR_FALLBACK_SIZE);
  });
  const needle = () => query().trim().toLocaleLowerCase().normalize("NFC");
  const tabbed = () => Boolean(props.renderLocal && !needle());
  const localVisible = () => tab() === "local" || Boolean(needle());
  // Keep the setup owner (and any accepted wizard) once first visited.
  const localVisited = createMemo<boolean>((visited) => visited || localVisible(), false);
  const shown = createMemo(() =>
    needle()
      ? props.providers.filter((provider) =>
          [
            provider.id,
            provider.label,
            // A combined card still answers to each member provider.
            ...provider.authProviders.flatMap((id) => [id, providerDisplayLabel(id)]),
            ...provider.choices.map((choice) => choice.label),
          ].some((text) => text.toLocaleLowerCase().normalize("NFC").includes(needle())),
        )
      : showAll()
        ? props.providers
        : popular(),
  );
  const connectedId = (provider: LoginProvider) =>
    [provider.id, ...provider.authProviders].find((id) =>
      props.connected.has(canonicalModelAuthProviderId(id)),
    );
  // First-run discovery keeps Connect as its add-another-account entry point.
  const manageId = (provider: LoginProvider) => props.renderLocal && connectedId(provider);
  return (
    <section class="settings-section model-providers__catalog" data-models-catalog>
      <SettingsSectionHeader
        title={t(
          props.renderLocal
            ? "modelProviders.catalog.unifiedTitle"
            : props.first
              ? "modelProviders.catalog.firstTitle"
              : "modelProviders.catalog.title",
        )}
        description={
          props.renderLocal
            ? t("modelProviders.catalog.unifiedDescription")
            : props.first
              ? t("modelProviders.catalog.firstDescription")
              : t("modelProviders.catalog.description")
        }
        actions={
          <button
            type="button"
            class="btn btn--sm btn--ghost"
            data-models-login-discover
            disabled={props.discoverDisabled}
            onClick={() => {
              if (props.renderLocal) setTab("local");
              props.onDiscover();
            }}
          >
            {t(
              props.renderLocal
                ? "modelProviders.catalog.advanced"
                : "modelProviders.catalog.discover",
            )}
          </button>
        }
      />
      <div class="plugin-catalog-results plugin-catalog-results--rows">
        <CatalogDiscoverySearch>
          <input
            ref={(element) => props.searchRef(element)}
            type="search"
            class="settings-input"
            data-models-catalog-search
            autocomplete="off"
            aria-label={t("modelProviders.search")}
            placeholder={t("modelProviders.search")}
            value={query()}
            onInput={(event) => setDraft(event.currentTarget.value)}
          />
        </CatalogDiscoverySearch>
        <Show when={tabbed()}>
          <Tabs
            class="hub-tabs hub-tabs--sub"
            ariaLabel={t("modelProviders.catalog.unifiedTitle")}
            active={tab()}
            onSelect={(value) => {
              setTab(value);
            }}
            activation="auto"
            items={[
              {
                value: "remote",
                className: "hub-tab",
                label: t("modelProviders.catalog.remote"),
                id: `${tabId}-remote-tab`,
                panelId: `${tabId}-remote-panel`,
              },
              {
                value: "local",
                className: "hub-tab",
                label: t("modelProviders.catalog.local"),
                id: `${tabId}-local-tab`,
                panelId: `${tabId}-local-panel`,
              },
            ]}
          />
        </Show>
        <Show when={props.renderLocal}>
          {(renderLocal) => (
            <div
              hidden={!localVisible()}
              role={tabbed() ? "tabpanel" : undefined}
              id={`${tabId}-local-panel`}
              aria-labelledby={tabbed() ? `${tabId}-local-tab` : undefined}
            >
              <Show when={localVisited()}>
                {renderLocal()({
                  get query() {
                    return needle();
                  },
                })}
              </Show>
            </div>
          )}
        </Show>
        <div
          hidden={tabbed() && tab() !== "remote"}
          role={tabbed() ? "tabpanel" : undefined}
          id={`${tabId}-remote-panel`}
          aria-labelledby={tabbed() ? `${tabId}-remote-tab` : undefined}
        >
          <Show
            when={shown().length > 0}
            fallback={props.loading ? <SettingsLoadingSkeleton rows={2} /> : undefined}
          >
            <CatalogGroup
              tabbed={tabbed()}
              title={t("modelProviders.catalog.remote")}
              count={needle() ? shown().length : props.providers.length}
              connected={props.providers.filter(connectedId).length}
              searching={Boolean(needle())}
            >
              <PluginCatalogGrid items={shown()}>
                {(provider, contentRef) => (
                  <CatalogCard
                    id={provider().id}
                    brandId={provider().id}
                    label={provider().label}
                    description={waysIn(provider())}
                    status={connectedId(provider()) ? "connected" : undefined}
                    actionLabel={t(
                      manageId(provider())
                        ? "modelProviders.catalog.manage"
                        : "modelProviders.catalog.connect",
                    )}
                    disabled={!manageId(provider()) && props.disabled}
                    onConnect={() => {
                      const entry = provider();
                      const id = manageId(entry);
                      if (id) props.onManage(id);
                      else props.onConnect(entry.id);
                    }}
                    contentRef={contentRef}
                  />
                )}
              </PluginCatalogGrid>
              <Show when={!needle() && props.providers.length > popular().length}>
                <button
                  type="button"
                  class="btn btn--sm btn--ghost model-providers__catalog-more"
                  aria-expanded={showAll() ? "true" : "false"}
                  onClick={() => setShowAll(!showAll())}
                >
                  {showAll()
                    ? t("modelProviders.catalog.showPopular")
                    : t("modelProviders.catalog.showAll", {
                        count: String(props.providers.length),
                      })}
                </button>
              </Show>
            </CatalogGroup>
          </Show>
          <Show
            when={
              !props.loading && shown().length === 0 && (!props.renderLocal || Boolean(needle()))
            }
          >
            <SettingsEmpty
              message={t(
                needle()
                  ? props.renderLocal
                    ? "modelProviders.catalog.noRemoteMatches"
                    : "modelProviders.noMatches"
                  : "modelProviders.login.noProviders",
              )}
            />
          </Show>
        </div>
      </div>
    </section>
  );
}

export function LocalCatalog(props: {
  providers: LocalCatalogProvider[];
  query: string;
  connected: ReadonlySet<string>;
  scanning: boolean;
  disabled: boolean;
  scanDisabled: boolean;
  scan: () => void;
  onManage: (id: string) => void;
  failed: boolean;
}) {
  const local = createMemo(() =>
    props.providers.filter((provider) =>
      [provider.id, provider.brandId, provider.label, provider.description].some((value) =>
        value.toLocaleLowerCase().normalize("NFC").includes(props.query),
      ),
    ),
  );
  const localConnected = (provider: LocalCatalogProvider) =>
    props.connected.has(canonicalModelAuthProviderId(provider.brandId));
  return (
    <Show when={!props.query || local().length > 0}>
      <CatalogGroup
        tabbed={!props.query}
        title={t("modelProviders.catalog.local")}
        count={local().length}
        connected={local().filter(localConnected).length}
        searching={Boolean(props.query)}
        actions={
          <RefreshButton
            label={t("modelProviders.catalog.refreshLocal")}
            tooltip={t("modelProviders.catalog.refreshLocal")}
            busy={props.scanning}
            disabled={props.scanDisabled}
            onClick={props.scan}
          />
        }
      >
        <Show
          when={local().length > 0}
          fallback={
            props.scanning ? (
              <SettingsLoadingSkeleton rows={2} />
            ) : props.failed ? undefined : (
              <SettingsEmpty message={t("modelProviders.catalog.noLocal")} />
            )
          }
        >
          <PluginCatalogGrid items={local()}>
            {(provider, contentRef) => (
              <CatalogCard
                id={provider().id}
                brandId={provider().brandId}
                label={provider().label}
                description={provider().description}
                status={
                  localConnected(provider())
                    ? "connected"
                    : provider().detected
                      ? "detected"
                      : undefined
                }
                actionLabel={
                  localConnected(provider())
                    ? t("modelProviders.catalog.manage")
                    : provider().actionLabel
                }
                disabled={!localConnected(provider()) && props.disabled}
                onConnect={() =>
                  localConnected(provider())
                    ? props.onManage(provider().brandId)
                    : provider().onConnect()
                }
                contentRef={contentRef}
              />
            )}
          </PluginCatalogGrid>
        </Show>
      </CatalogGroup>
    </Show>
  );
}
