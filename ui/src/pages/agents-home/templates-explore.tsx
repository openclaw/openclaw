import {
  createContext,
  createMemo,
  createSignal,
  Errored,
  For,
  Loading,
  onSettled,
  Repeat,
  Show,
  useContext,
} from "solid-js";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import {
  CatalogDiscoveryChip,
  CatalogDiscoveryChips,
  CatalogDiscoverySearch,
  CatalogDiscoverySection,
} from "../../components/solid/catalog-discovery.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { SettingsPage } from "../../components/solid/settings-ui.tsx";
import { TemplateCategoryIcon } from "../../components/solid/template-category-icon.tsx";
import { registerTemplatesEnglish } from "../../i18n/locales/en-templates.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { GatewayConnectionScope } from "../../lib/gateway-connection-lifecycle.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { createPageRequestDelay } from "../../lib/page-request.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { useGatewayPage } from "../../lib/reactive/gateway-page.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { templateCategories } from "../../lib/template-categories.ts";
import { renderPluginOfficialBadge } from "../plugins/plugin-card.tsx";
import { PluginsHubHeader } from "../plugins/plugins-hub-header.tsx";
import { pluginsHubPanel } from "../plugins/plugins-hub.ts";
import { preloadTemplateArtwork, TemplateArtwork } from "./template-artwork.tsx";
import { TemplateUpload } from "./template-upload.tsx";
import type { TemplateAddFailure } from "./templates-add-agent.ts";
import "../../styles/templates-catalog.css";
import "../../styles/carapace-control-ui.css";
import "../../styles/plugins.css";
import {
  readTemplatesOverview,
  searchTemplates,
  type TemplateCatalogEntry,
} from "./templates-catalog-client.ts";

registerEnglishCatalog(registerTemplatesEnglish);

const SECTION_SIZE = 4;
const OVERVIEW_FRESH_MS = 30_000;
// Enough placeholders and decoded artwork to cover a tall first screen.
const SKELETON_SECTIONS = 6;
const FIRST_SCREEN_SIZE = 24;
type TemplateCategory = (typeof templateCategories)[number];
type TemplateSection = {
  category: TemplateCategory;
  entries: TemplateCatalogEntry[];
  additionalEntries?: TemplateCatalogEntry[];
};
type TemplateCatalog = {
  entries: TemplateCatalogEntry[];
  featured: TemplateCatalogEntry[];
  sections: TemplateSection[];
  readAt?: number;
};

/** A single handoff when returning from a card, never a response cache for another visit. */
export type TemplateOverviewHandoff = { take?: () => TemplateCatalog | undefined };
export const TemplateOverviewReturn = createContext<TemplateOverviewHandoff | null>(null);

function firstScreenArtwork(catalog: TemplateCatalog): string[] {
  const entries = [
    ...catalog.featured,
    ...catalog.sections.flatMap((section) => section.entries),
    ...catalog.entries,
  ];
  const urls = new Set(entries.flatMap((entry) => (entry.iconUrl ? [entry.iconUrl] : [])));
  return [...urls].slice(0, FIRST_SCREEN_SIZE);
}

/** The search and category a visitor is browsing; the page retains it across a Template detail. */
export type TemplatesExploreSelection = { query: string; category: string };

type TemplateAddProps = {
  addingPackageName: string | null;
  addDisabled: boolean;
};

function TemplateCard(
  props: TemplateAddProps & {
    entry: TemplateCatalogEntry;
    addError?: string;
    onAdd: (entry: TemplateCatalogEntry) => void;
    onSelect?: (entry: TemplateCatalogEntry) => void;
  },
) {
  return (
    <article
      class="plugin-catalog-card plugin-catalog-row agents-home__template-card"
      data-templates-entry
    >
      <button
        type="button"
        class="plugin-catalog-card__primary-link agents-home__template-card-link"
        aria-label={`${t("templatesCatalog.review")} ${props.entry.displayName}`}
        disabled={!props.entry.latestVersion}
        onClick={() => props.onSelect?.(props.entry)}
      />
      <div class="plugin-catalog-card__content">
        <div class="plugin-catalog-row__main">
          <span
            class="installed-plugins-card__art plugin-catalog-card__art template-art agents-home__template-art"
            aria-hidden="true"
          >
            <TemplateArtwork src={props.entry.iconUrl} packageName={props.entry.packageName} />
          </span>
          <div class="plugin-catalog-row__text">
            <div class="plugin-card-title-row agents-home__template-identity">
              <div class="agents-home__template-name">
                <h3>{props.entry.displayName}</h3>
                {props.entry.official ? renderPluginOfficialBadge() : undefined}
              </div>
              <span class="plugin-card-author">{`@${props.entry.ownerHandle}`}</span>
            </div>
            {/* Reserve the line even when a Template has no summary. */}
            <p class="installed-plugins-card__summary">{props.entry.summary}</p>
          </div>
          <div class="plugin-catalog-card__action">
            <button
              type="button"
              class="btn btn--sm plugin-catalog-card__install agents-home__template-add oc-action oc-action-secondary"
              aria-label={t("templatesCatalog.addNamed", { name: props.entry.displayName })}
              disabled={!props.entry.latestVersion || props.addDisabled}
              aria-busy={props.addingPackageName === props.entry.packageName ? "true" : undefined}
              onClick={(event) => {
                event.stopPropagation();
                props.onAdd(props.entry);
              }}
            >
              <Show when={props.addingPackageName === props.entry.packageName}>
                <span class="btn__spinner" aria-hidden="true" />
              </Show>
              {t(
                props.addingPackageName === props.entry.packageName
                  ? "templatesCatalog.adding"
                  : "templatesCatalog.add",
              )}
            </button>
          </div>
        </div>
        <Show when={props.addError}>
          <p class="agents-home__template-error" role="alert">
            {props.addError}
          </p>
        </Show>
      </div>
    </article>
  );
}

// Placeholder bars are drawn inline: the Control UI stylesheet is at its size ceiling.
const placeholderBar = (width: string) => ({
  background: `linear-gradient(var(--bg-accent), var(--bg-accent)) 0 / ${width} 12px no-repeat`,
});

/** Mirrors the loaded sections and cards so content arrives in place. */
function TemplateCatalogSkeleton(props: { overview: boolean }) {
  return (
    <div
      class="plugin-catalog-results__body"
      role="status"
      aria-label={t("templatesCatalog.loading")}
    >
      <Repeat count={props.overview ? SKELETON_SECTIONS : 1}>
        {() => (
          <section
            class={[
              "plugin-catalog-section",
              { "plugin-catalog-section--expandable": props.overview },
            ]}
            aria-hidden="true"
          >
            <header class="plugin-catalog-section__header">
              <h2 style={{ width: "120px", ...placeholderBar("100%") }}>{"\u00a0"}</h2>
            </header>
            <div class="plugin-catalog-grid">
              <Repeat count={props.overview ? SECTION_SIZE : FIRST_SCREEN_SIZE}>
                {() => (
                  <div
                    class="plugin-catalog-card plugin-catalog-row agents-home__template-card"
                    data-templates-placeholder
                  >
                    <div class="plugin-catalog-card__content">
                      <div class="plugin-catalog-row__main">
                        <span class="installed-plugins-card__art plugin-catalog-card__art template-art agents-home__template-art" />
                        <div class="plugin-catalog-row__text">
                          <div class="plugin-card-title-row agents-home__template-identity">
                            <h3 style={{ width: "45%", ...placeholderBar("100%") }}>{"\u00a0"}</h3>
                          </div>
                          <p class="installed-plugins-card__summary" style={placeholderBar("90%")}>
                            {"\u00a0"}
                          </p>
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </Repeat>
            </div>
          </section>
        )}
      </Repeat>
    </div>
  );
}

export function TemplatesExplore(
  props: TemplateAddProps & {
    onAdd: (entry: TemplateCatalogEntry, shelf: string) => void;
    addFailure?: Pick<TemplateAddFailure, "entry" | "message" | "catalogShelf"> | null;
    onSelect?: (entry: TemplateCatalogEntry) => void;
    selection: Readonly<TemplatesExploreSelection>;
    onSelectionChange: (change: Partial<TemplatesExploreSelection>) => void;
  },
) {
  const context = useApplication();
  const back = useContext(TemplateOverviewReturn);
  const [request, setRequest] = createSignal<{
    scope: GatewayConnectionScope;
    query: string;
    category: string;
    expandedEntries?: TemplateCatalogEntry[];
    ready?: Promise<void>;
    isCurrent: () => boolean;
  }>();
  let loadedForConnection = false;
  let cancelSearch = () => {};
  const canSearch = () =>
    canCallGatewayMethod(gateway.snapshot, "templates.catalog.search", "operator.read");
  const gateway = useGatewayPage({
    getGateway: () => context.gateway,
    invalidateRequests: () => {
      cancelSearch();
      loadedForConnection = false;
      setRequest(undefined);
    },
    onSnapshot: ({ identityChanged }) => {
      if (gateway.connected && canSearch() && !loadedForConnection) {
        loadCatalog(
          identityChanged ? "" : props.selection.category,
          identityChanged ? "" : props.selection.query,
        );
      }
    },
  });
  onSettled(() => () => cancelSearch());

  function loadCatalog(
    category = props.selection.category,
    query = props.selection.query,
    options: { delay?: number; expandedEntries?: TemplateCatalogEntry[] } = {},
  ) {
    cancelSearch();
    const scope = gateway.capture();
    if (!scope || !canSearch()) {
      return;
    }
    loadedForConnection = true;
    const { ready, isCancelled, cancel } = createPageRequestDelay(options.delay ?? 0);
    cancelSearch = cancel;
    setRequest({
      scope,
      query,
      category,
      expandedEntries: options.expandedEntries,
      ready,
      isCurrent: () =>
        !isCancelled() &&
        gateway.isCurrent(scope) &&
        canCallGatewayMethod(context.gateway.snapshot, "templates.catalog.search", "operator.read"),
    });
  }

  function search(query: string) {
    props.onSelectionChange({ query });
    loadCatalog(props.selection.category, query, { delay: 150 });
  }

  function selectCategory(category: string, expandedEntries?: TemplateCatalogEntry[]) {
    if (category === props.selection.category) {
      return;
    }
    props.onSelectionChange({ category });
    loadCatalog(category, props.selection.query, { expandedEntries });
  }

  const unavailable = () => gateway.connected && !canSearch();
  return (
    <openclaw-templates-explore>
      <PluginsHubHeader
        actions={<TemplateUpload />}
        active="templates"
        subtitle={t("templatesCatalog.exploreDescription")}
        wide
        class="templates-catalog-header"
        onSelect={(tab) => {
          if (tab !== "templates") {
            context.navigate(tab);
          }
        }}
      />
      <SettingsPage wide carapace>
        <div class="agents-home" {...pluginsHubPanel("templates")}>
          <section
            class="agents-home__explore plugin-catalog-results plugin-catalog-results--rows"
            data-templates-explore
            aria-label={t("tabs.templates")}
          >
            <CatalogDiscoverySearch>
              <input
                type="search"
                class="oc-input"
                data-templates-search
                aria-label={t("templatesCatalog.search")}
                placeholder={t("templatesCatalog.searchPlaceholder")}
                value={props.selection.query}
                disabled={!gateway.connected || unavailable()}
                onInput={(event) => search(event.currentTarget.value)}
              />
            </CatalogDiscoverySearch>
            <CatalogDiscoveryChips label={t("templatesCatalog.categories")}>
              <For each={templateCategories}>
                {([slug, label, icon]) => (
                  <CatalogDiscoveryChip
                    active={props.selection.category === slug}
                    onClick={() => selectCategory(slug)}
                    icon={<TemplateCategoryIcon icon={icon} />}
                  >
                    {t(label)}
                  </CatalogDiscoveryChip>
                )}
              </For>
            </CatalogDiscoveryChips>
            <div class="plugin-catalog-results__body">
              <Show when={unavailable()}>
                <InlineAlert tone="warning" role="status">
                  {t("templatesCatalog.unavailable")}
                </InlineAlert>
              </Show>
              <Show when={request()} keyed>
                {(current) => {
                  const overview = !current.query.trim() && !current.category;
                  // Count read and artwork time too; a delayed response does not renew the shelf.
                  const startedAt = Date.now();
                  const previous = overview ? back?.take?.() : undefined;
                  if (back) {
                    back.take = undefined;
                  }
                  const restoredArtwork = previous && firstScreenArtwork(previous);
                  const restoredReady = restoredArtwork && preloadTemplateArtwork(restoredArtwork);
                  const { client } = current.scope;
                  const generation = client.connectionGeneration;
                  const identity = gatewayPresentationScope(context.gateway).key;
                  const openOverviewCard = (entry: TemplateCatalogEntry) => {
                    if (back && current.isCurrent()) {
                      const catalog = result();
                      back.take = () => {
                        const age = Date.now() - (catalog.readAt ?? 0);
                        return age >= 0 &&
                          age < OVERVIEW_FRESH_MS &&
                          client === context.gateway.snapshot.client &&
                          generation === client.connectionGeneration &&
                          identity === gatewayPresentationScope(context.gateway).key
                          ? catalog
                          : undefined;
                      };
                    }
                    props.onSelect?.(entry);
                  };
                  const readCatalog = async (): Promise<TemplateCatalog> => {
                    if (current.ready) {
                      await current.ready;
                    }
                    if (!current.isCurrent()) {
                      return { entries: [], featured: [], sections: [] };
                    }
                    if (!overview) {
                      const entries = await searchTemplates(
                        current.scope.client,
                        current.query,
                        undefined,
                        {
                          category: current.category || undefined,
                        },
                      );
                      return { entries, featured: [], sections: [] };
                    }
                    const catalog = await readTemplatesOverview(current.scope.client, SECTION_SIZE);
                    if (!current.isCurrent()) {
                      return { entries: [], featured: [], sections: [] };
                    }
                    if (catalog) {
                      return {
                        entries: [],
                        readAt: startedAt,
                        featured: catalog.featured,
                        sections: templateCategories.slice(1).flatMap((category) => {
                          const section = catalog.sections.find(
                            (candidate) => candidate.category === category[0],
                          );
                          return section?.entries.length ? [{ ...section, category }] : [];
                        }),
                      };
                    }
                    const [featured, sections] = await Promise.all([
                      searchTemplates(current.scope.client, "", SECTION_SIZE, { featured: true }),
                      Promise.all(
                        templateCategories.slice(1).map(async (category) => ({
                          category,
                          entries: await searchTemplates(current.scope.client, "", SECTION_SIZE, {
                            category: category[0],
                          }),
                        })),
                      ),
                    ]);
                    return {
                      entries: [],
                      featured,
                      readAt: startedAt,
                      sections: sections.filter((section) => section.entries.length > 0),
                    };
                  };
                  const result = createMemo<TemplateCatalog>(() => {
                    if (current.expandedEntries) {
                      return { entries: current.expandedEntries, featured: [], sections: [] };
                    }
                    const fresh = readCatalog().then(async (catalog) => {
                      // Category cards reserve their icon space. Reveal the complete list as soon
                      // as it arrives; the browser loads the visible icons rather than blocking
                      // every card on a second batch of up to 24 artwork decodes.
                      if (!current.category || current.query.trim()) {
                        const urls = firstScreenArtwork(catalog);
                        const sameArtwork =
                          restoredArtwork?.length === urls.length &&
                          urls.every((url, index) => url === restoredArtwork[index]);
                        await (sameArtwork ? restoredReady : preloadTemplateArtwork(urls));
                      }
                      return catalog;
                    });
                    if (!previous || !restoredReady) {
                      return fresh;
                    }
                    // Restore the prior shelf while the normal no-store read reconciles it.
                    // A faster fresh shelf must not wait behind the previous artwork.
                    return (async function* () {
                      const first = await Promise.race([fresh, restoredReady.then(() => previous)]);
                      yield first;
                      if (first === previous) {
                        yield await fresh;
                      }
                    })();
                  });
                  const failureShelf = createMemo(
                    () => {
                      const failure = props.addFailure;
                      if (!failure) {
                        return undefined;
                      }
                      if (!overview) {
                        return "results";
                      }
                      const matches = (entry: TemplateCatalogEntry) =>
                        entry.packageName === failure.entry.packageName;
                      const catalog = result();
                      // Prefer the clicked shelf if it survived the return from chat.
                      // Otherwise use the first matching card in display order.
                      let first = catalog.featured.some(matches) ? "featured" : undefined;
                      if (first && failure.catalogShelf === first) {
                        return first;
                      }
                      for (const {
                        category: [shelf],
                        entries,
                      } of catalog.sections) {
                        if (entries.some(matches)) {
                          if (shelf === failure.catalogShelf) {
                            return shelf;
                          }
                          first ??= shelf;
                        }
                      }
                      return first;
                    },
                    { lazy: true },
                  );
                  const addError = (entry: TemplateCatalogEntry, shelf: string) => {
                    const failure = props.addFailure;
                    return failure &&
                      entry.packageName === failure.entry.packageName &&
                      shelf === failureShelf()
                      ? failure.message
                      : undefined;
                  };
                  return (
                    <Errored
                      fallback={(error) => (
                        <InlineAlert tone="danger" role="alert">
                          {formatUiError(error(), t("templatesCatalog.unavailable"))}
                          <button type="button" class="btn btn--sm" onClick={() => loadCatalog()}>
                            {t("templatesCatalog.retry")}
                          </button>
                        </InlineAlert>
                      )}
                    >
                      <Loading fallback={<TemplateCatalogSkeleton overview={overview} />}>
                        <Show
                          when={
                            gateway.connected &&
                            !unavailable() &&
                            result().entries.length === 0 &&
                            result().featured.length === 0 &&
                            result().sections.length === 0
                          }
                        >
                          <p class="muted agents-home__template-empty">
                            {t(
                              props.selection.query.trim() || props.selection.category
                                ? "templatesCatalog.empty"
                                : "templatesCatalog.emptyUnfiltered",
                            )}
                          </p>
                        </Show>
                        <Show when={overview && result().featured.length > 0}>
                          <CatalogDiscoverySection
                            id="featured"
                            title={t("templatesCatalog.featured")}
                          >
                            <div class="plugin-catalog-grid" data-templates-featured>
                              <For each={result().featured} keyed={(entry) => entry.packageName}>
                                {(entry) => (
                                  <TemplateCard
                                    entry={entry()}
                                    onSelect={openOverviewCard}
                                    onAdd={(item) => props.onAdd(item, "featured")}
                                    addingPackageName={props.addingPackageName}
                                    addDisabled={props.addDisabled}
                                    addError={addError(entry(), "featured")}
                                  />
                                )}
                              </For>
                            </div>
                          </CatalogDiscoverySection>
                        </Show>
                        <Show when={overview}>
                          <For each={result().sections} keyed={(section) => section.category[0]}>
                            {(section) => (
                              <CatalogDiscoverySection
                                id={section().category[0]}
                                title={t(section().category[1])}
                                onViewAll={() => {
                                  const { category, entries, additionalEntries } = section();
                                  const age = Date.now() - (result().readAt ?? 0);
                                  const canExpand =
                                    additionalEntries &&
                                    current.isCurrent() &&
                                    age >= 0 &&
                                    age < OVERVIEW_FRESH_MS;
                                  selectCategory(
                                    category[0],
                                    canExpand ? [...entries, ...additionalEntries] : undefined,
                                  );
                                }}
                                viewAllLabel={t("templatesCatalog.viewAll")}
                              >
                                <div
                                  class="plugin-catalog-grid"
                                  data-templates-category={section().category[0]}
                                >
                                  <For
                                    each={section().entries}
                                    keyed={(entry) => entry.packageName}
                                  >
                                    {(entry) => (
                                      <TemplateCard
                                        entry={entry()}
                                        onSelect={openOverviewCard}
                                        onAdd={(item) => props.onAdd(item, section().category[0])}
                                        addingPackageName={props.addingPackageName}
                                        addDisabled={props.addDisabled}
                                        addError={addError(entry(), section().category[0])}
                                      />
                                    )}
                                  </For>
                                </div>
                              </CatalogDiscoverySection>
                            )}
                          </For>
                        </Show>
                        <Show when={!overview && result().entries.length > 0}>
                          <CatalogDiscoverySection
                            id={current.category || "results"}
                            title={
                              current.category
                                ? t(
                                    templateCategories.find(
                                      ([slug]) => slug === current.category,
                                    )?.[1] ?? "templatesCatalog.categoryOther",
                                  )
                                : t("templatesCatalog.results")
                            }
                          >
                            <div class="plugin-catalog-grid" data-templates-results>
                              <For each={result().entries} keyed={(entry) => entry.packageName}>
                                {(entry) => (
                                  <TemplateCard
                                    entry={entry()}
                                    onSelect={props.onSelect}
                                    onAdd={(item) => props.onAdd(item, "results")}
                                    addingPackageName={props.addingPackageName}
                                    addDisabled={props.addDisabled}
                                    addError={addError(entry(), "results")}
                                  />
                                )}
                              </For>
                            </div>
                          </CatalogDiscoverySection>
                        </Show>
                      </Loading>
                    </Errored>
                  );
                }}
              </Show>
            </div>
          </section>
        </div>
      </SettingsPage>
    </openclaw-templates-explore>
  );
}
