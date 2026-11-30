// Every provider this agent can connect, as rows on the page: no picker dialog in between.
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, Show } from "solid-js";
import { providerDisplayLabel } from "../../components/provider-icon-data.ts";
import { CatalogDiscoverySearch } from "../../components/solid/catalog-discovery.tsx";
import {
  SettingsEmpty,
  SettingsLoadingSkeleton,
  SettingsSectionHeader,
} from "../../components/solid/settings-ui.tsx";
import { canonicalModelAuthProviderId } from "../../lib/model-auth.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { ModelProviderIcon } from "../../lib/reactive/provider-presentation.tsx";
import { PluginCatalogGrid } from "../plugins/catalog-grid.tsx";
import type { LoginProvider } from "./login-providers.ts";
import "../../styles/plugins.css";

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
  actions?: JSX.Element;
  children: JSX.Element;
}) {
  const id = createUniqueId();
  const [expanded, setExpanded] = createSignal(true);
  const open = () => expanded() || props.searching;
  return (
    <div class="model-providers__catalog-group">
      <div class="model-providers__catalog-heading">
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
        <span class={props.connected ? "model-providers__catalog-connected" : "muted"}>
          {props.connected
            ? t("modelProviders.catalog.connectedCount", { count: String(props.connected) })
            : t("modelProviders.catalog.noneConnected")}
        </span>
        {props.actions}
      </div>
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
  agentLabel: string;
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
  local?: {
    providers: LocalCatalogProvider[];
    scanning: boolean;
    disabled: boolean;
    scan: () => void;
  };
}) {
  // Only a different provider link clears what the user typed.
  const routeQuery = createMemo(() => props.providerQuery ?? "");
  const [draft, setDraft] = createSignal<string | undefined>(() => {
    routeQuery();
    return undefined;
  });
  const query = () => draft() ?? (props.first ? routeQuery() : "");
  const needle = () => query().trim().toLocaleLowerCase().normalize("NFC");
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
      : props.providers,
  );
  const local = createMemo(() =>
    (props.local?.providers ?? []).filter((provider) =>
      [provider.id, provider.brandId, provider.label, provider.description].some((value) =>
        value.toLocaleLowerCase().normalize("NFC").includes(needle()),
      ),
    ),
  );
  const connected = (provider: LoginProvider) =>
    [provider.id, ...provider.authProviders].some((id) =>
      props.connected.has(canonicalModelAuthProviderId(id)),
    );
  const localConnected = (provider: LocalCatalogProvider) =>
    props.connected.has(canonicalModelAuthProviderId(provider.brandId));
  return (
    <section class="settings-section model-providers__catalog" data-models-catalog>
      <SettingsSectionHeader
        title={t(
          props.local
            ? "modelProviders.catalog.unifiedTitle"
            : props.first
              ? "modelProviders.catalog.firstTitle"
              : "modelProviders.catalog.title",
        )}
        description={
          props.local
            ? t("modelProviders.catalog.unifiedDescription", { agent: props.agentLabel })
            : props.first
              ? t("modelProviders.catalog.firstDescription")
              : t("modelProviders.catalog.description", { agent: props.agentLabel })
        }
        actions={
          <button
            type="button"
            class="btn btn--sm btn--ghost"
            data-models-login-discover
            disabled={props.discoverDisabled}
            onClick={() => props.onDiscover()}
          >
            {t(props.local ? "modelProviders.catalog.advanced" : "modelProviders.catalog.discover")}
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
            aria-label={t(props.local ? "modelProviders.catalog.search" : "modelProviders.search")}
            placeholder={t(props.local ? "modelProviders.catalog.search" : "modelProviders.search")}
            value={query()}
            onInput={(event) => setDraft(event.currentTarget.value)}
          />
        </CatalogDiscoverySearch>
        <Show when={props.local && (!needle() || local().length > 0)}>
          <CatalogGroup
            title={t("modelProviders.catalog.local")}
            count={local().length}
            connected={local().filter(localConnected).length}
            searching={Boolean(needle())}
            actions={
              <button
                type="button"
                class="btn btn--ghost btn--sm"
                disabled={props.local?.scanning || props.local?.disabled}
                onClick={() => props.local?.scan()}
              >
                {t(
                  props.local?.scanning
                    ? "modelProviders.catalog.scanning"
                    : "modelProviders.catalog.scan",
                )}
              </button>
            }
          >
            <Show
              when={local().length > 0}
              fallback={
                props.local?.scanning ? (
                  <SettingsLoadingSkeleton rows={2} />
                ) : (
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
                    actionLabel={provider().actionLabel}
                    disabled={props.disabled || props.local?.disabled === true}
                    onConnect={() => provider().onConnect()}
                    contentRef={contentRef}
                  />
                )}
              </PluginCatalogGrid>
            </Show>
          </CatalogGroup>
        </Show>
        <Show
          when={shown().length > 0}
          fallback={props.loading ? <SettingsLoadingSkeleton rows={2} /> : undefined}
        >
          <CatalogGroup
            title={t("modelProviders.catalog.remote")}
            count={shown().length}
            connected={shown().filter(connected).length}
            searching={Boolean(needle())}
          >
            <PluginCatalogGrid items={shown()}>
              {(provider, contentRef) => (
                <CatalogCard
                  id={provider().id}
                  brandId={provider().id}
                  label={provider().label}
                  description={waysIn(provider())}
                  status={connected(provider()) ? "connected" : undefined}
                  actionLabel={t(
                    connected(provider())
                      ? "modelProviders.catalog.manage"
                      : "modelProviders.catalog.connect",
                  )}
                  disabled={props.disabled}
                  onConnect={() => props.onConnect(provider().id)}
                  contentRef={contentRef}
                />
              )}
            </PluginCatalogGrid>
          </CatalogGroup>
        </Show>
        <Show
          when={
            !props.loading &&
            shown().length === 0 &&
            (needle() ? local().length === 0 : !props.local)
          }
        >
          <SettingsEmpty
            message={t(needle() ? "modelProviders.noMatches" : "modelProviders.login.noProviders")}
          />
        </Show>
      </div>
    </section>
  );
}
