import { createMemo, createSignal, Show } from "solid-js";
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

const POPULAR_FALLBACK_SIZE = 8;

function waysIn(provider: LoginProvider, connected: boolean): string {
  const ways = new Set(connected ? [t("modelProviders.catalog.connected")] : []);
  for (const choice of provider.choices) {
    ways.add(
      t(
        choice.kind !== "secret"
          ? "modelProviders.catalog.browserSignIn"
          : choice.requiresSetup
            ? "modelProviders.status.apiKey"
            : "modelProviders.catalog.token",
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
  connected: ReadonlySet<string>;
  first: boolean;
  agentLabel: string;
  loading: boolean;
  disabled: boolean;
  providerQuery?: string;
  searchRef: (element: HTMLInputElement) => void;
  onConnect: (providerId: string, trigger: HTMLButtonElement) => void;
  onDiscover: () => void;
  discoverDisabled: boolean;
  onBack?: () => void;
  description?: string;
}) {
  const routeQuery = createMemo(() => props.providerQuery ?? "");
  const [draft, setDraft] = createSignal<string | undefined>(() => {
    routeQuery();
    return undefined;
  });
  const query = () => draft() ?? (props.first ? routeQuery() : "");
  const [showAll, setShowAll] = createSignal(false);
  const popular = createMemo(() => {
    const featured = props.providers.filter((provider) => provider.featured);
    return featured.length ? featured : props.providers.slice(0, POPULAR_FALLBACK_SIZE);
  });
  const needle = () => query().trim().toLocaleLowerCase().normalize("NFC");
  const shown = createMemo(() =>
    needle()
      ? props.providers.filter((provider) =>
          [
            provider.id,
            provider.label,
            ...provider.authProviders.flatMap((id) => [id, providerDisplayLabel(id)]),
            ...provider.choices.map((choice) => choice.label),
          ].some((text) => text.toLocaleLowerCase().normalize("NFC").includes(needle())),
        )
      : showAll()
        ? props.providers
        : popular(),
  );
  return (
    <section class="settings-section model-providers__catalog" data-models-catalog>
      <SettingsSectionHeader
        title={t(
          props.first ? "modelProviders.catalog.firstTitle" : "modelProviders.catalog.title",
        )}
        description={
          props.description ??
          (props.first
            ? t("modelProviders.catalog.firstDescription")
            : t("modelProviders.catalog.description", { agent: props.agentLabel }))
        }
        actions={
          <>
            <Show when={props.onBack}>
              <button
                type="button"
                class="btn btn--sm btn--ghost"
                data-models-start-back
                onClick={() => props.onBack?.()}
              >
                {t("modelProviders.start.back")}
              </button>
            </Show>
            <button
              type="button"
              class="btn btn--sm btn--ghost"
              data-models-login-discover
              disabled={props.discoverDisabled}
              onClick={() => props.onDiscover()}
            >
              {t("modelProviders.catalog.discover")}
            </button>
          </>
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
        <Show
          when={shown().length > 0}
          fallback={
            props.loading ? (
              <SettingsLoadingSkeleton rows={2} />
            ) : (
              <SettingsEmpty
                message={t(
                  needle() ? "modelProviders.noMatches" : "modelProviders.login.noProviders",
                )}
              />
            )
          }
        >
          <PluginCatalogGrid items={shown()}>
            {(provider, contentRef) => {
              const summary = createMemo(() =>
                waysIn(
                  provider(),
                  provider().authProviders.some((id) =>
                    props.connected.has(canonicalModelAuthProviderId(id)),
                  ),
                ),
              );
              return (
                <article
                  class="plugin-catalog-card plugin-catalog-row"
                  data-models-catalog-provider={provider().id}
                >
                  <div class="plugin-catalog-card__content" ref={contentRef}>
                    <div class="plugin-catalog-row__main">
                      <span class="plugin-catalog-card__art plugin-catalog-card__art--fallback">
                        <ModelProviderIcon provider={provider().id} class="model-providers__icon" />
                      </span>
                      <div class="plugin-catalog-row__text">
                        <div class="plugin-card-title-row">
                          <h3>{provider().label}</h3>
                        </div>
                        <p class="installed-plugins-card__summary">{summary()}</p>
                      </div>
                      {}
                      <div class="plugin-catalog-card__action">
                        <button
                          type="button"
                          class="btn btn--sm plugin-catalog-card__install oc-action oc-action-secondary"
                          disabled={props.disabled}
                          aria-label={t("modelProviders.actionNamed", {
                            action: t("modelProviders.catalog.connect"),
                            name: provider().label,
                          })}
                          onClick={(event) => props.onConnect(provider().id, event.currentTarget)}
                        >
                          {t("modelProviders.catalog.connect")}
                        </button>
                      </div>
                    </div>
                  </div>
                </article>
              );
            }}
          </PluginCatalogGrid>
        </Show>
        <Show when={!needle() && props.providers.length > popular().length}>
          <button
            type="button"
            class="btn btn--sm btn--ghost model-providers__catalog-more"
            aria-expanded={showAll() ? "true" : "false"}
            onClick={() => setShowAll(!showAll())}
          >
            {showAll()
              ? t("modelProviders.catalog.showPopular")
              : t("modelProviders.catalog.showAll", { count: String(props.providers.length) })}
          </button>
        </Show>
      </div>
    </section>
  );
}
