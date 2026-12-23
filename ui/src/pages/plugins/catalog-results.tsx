import type { JSX } from "@solidjs/web";
import {
  createMemo,
  createSignal,
  Errored,
  For,
  latest,
  Loading,
  onSettled,
  Repeat,
  Reveal,
  Show,
} from "solid-js";
import { comparePluginCatalogEntries } from "../../../../packages/plugin-package-contract/src/catalog-order.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import {
  CatalogDiscoveryChip,
  CatalogDiscoveryChips,
  CatalogDiscoverySearch,
  CatalogDiscoverySection,
} from "../../components/solid/catalog-discovery.tsx";
import { CatalogPageSentinel } from "../../components/solid/catalog-page-sentinel.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { PanelEmptyState } from "../../components/solid/panel-empty-state.tsx";
import { formatUiError, formatUiExternalText } from "../../lib/format-error.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import type { PageReadResult } from "../../lib/page-request.ts";
import {
  loadPluginDiscoveryDetail,
  type PluginDiscoveryDetailResult,
  type PluginCatalogItem,
  type PluginDiscoveryEntry,
  type PluginInstallRequest,
} from "../../lib/plugins/index.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { observeIntersection } from "../../lib/reactive/observers.ts";
import { categoryIcon } from "./catalog-category-icon.tsx";
import { PluginCatalogGrid } from "./catalog-grid.tsx";
import {
  CatalogSkeletonCards,
  PluginCatalogSkeleton,
  renderCatalogGridSkeleton,
} from "./catalog-skeleton.tsx";
import { pluginDiscoveryFilterCount } from "./discovery-selection.ts";
import { PluginInstallAction, type PluginInstallActionProps } from "./install-action.tsx";
import type { PluginInstallProgress } from "./install-progress.ts";
import {
  renderPluginAuthor,
  PluginCardSummary,
  renderPluginOfficialBadge,
  renderPluginStateStatus,
} from "./plugin-card.tsx";
import type { PluginDiscoveryState } from "./plugin-discovery.ts";
import {
  indexInstalledCatalog,
  installedState,
  isPinnedInCategory,
  PLUGIN_PREVIEW_SIZE,
} from "./plugin-overview-previews.ts";
import { renderPluginRowMessage, type PluginRowMessage } from "./plugin-row-message.tsx";
import { dictationInstall, type PluginMutationAction } from "./plugins-page-model.ts";
import { PluginArtTile, resolvePluginCatalogIconUrl } from "./presentation.tsx";

export type PluginCatalogResultsProps = PluginDiscoveryState & {
  registerInstallAction?: PluginInstallActionProps["registerInstallAction"];
  registerIcon?: (readId: () => string) => () => void;
  connected: boolean;
  onRetryCategories: () => void;
  iconUrls: Readonly<Record<string, string>>;
  pluginIconUrls: Readonly<Record<string, string>>;
  iconLoading?: (url: string) => boolean;
  pluginIconLoading?: (pluginId: string) => boolean;
  canInstall: boolean;
  installTitle?: string;
  busy?: Readonly<Record<string, PluginMutationAction>>;
  installProgress?: ReadonlyMap<string, PluginInstallProgress>;
  inventory?: readonly PluginCatalogItem[];
  messages?: Readonly<Record<string, PluginRowMessage>>;
  onContinueInstall?: (id: string, request: PluginInstallRequest) => void;
  entryHref: (id: string) => string;
  onIntentChange: (intent: "all" | "featured" | "trending") => void;
  onCategoryChange: (category: string | null) => void;
  onClearFilters: () => void;
  onQueryChange: (query: string) => void;
  onOpenEntry: (id: string) => void;
  client?: GatewayBrowserClient | null;
  onInstall: (id: string, disclosed?: PluginDiscoveryDetailResult) => void;
  onRetryInstall: (id: string) => void;
  onSignIn?: (pluginId: string, serverName: string) => void;
  signInBusy?: boolean;
  onLoadMore: () => void;
  onRetry: () => void;
};

type CatalogResultsState = PluginCatalogResultsProps & {
  installedByCatalogId: ReadonlyMap<string, PluginCatalogItem>;
  listed: readonly PluginDiscoveryEntry[];
};

const NO_ENTRIES: readonly PluginDiscoveryEntry[] = [];
const sameEntries = (
  left: readonly PluginDiscoveryEntry[],
  right: readonly PluginDiscoveryEntry[],
) => left.length === right.length && left.every((entry, index) => entry === right[index]);

const CATEGORY_SKELETON_COUNT = 22;
const PROMOTED_SECTIONS = [
  ["featured", "pluginsPage.featuredTitle", "star"],
  ["trending", "pluginsPage.intentTrending", "barChart"],
] as const;

function CatalogIcon(props: {
  plugin: PluginDiscoveryEntry;
  state: PluginCatalogResultsProps;
}): JSX.Element {
  const iconUrl = createMemo(() =>
    resolvePluginCatalogIconUrl(
      {
        pluginId: props.plugin.local.pluginId,
        imageUrl: props.plugin.catalog.imageUrl,
      },
      props.state,
    ),
  );
  return (
    <PluginArtTile
      class="plugin-catalog-card__art"
      neutralFallback
      slug={props.plugin.local.pluginId ?? props.plugin.id}
      name={props.plugin.catalog.name}
      iconUrl={iconUrl() ?? undefined}
      loading={Boolean(
        (props.plugin.local.pluginId &&
          props.state.pluginIconLoading?.(props.plugin.local.pluginId)) ||
        (props.plugin.catalog.imageUrl && props.state.iconLoading?.(props.plugin.catalog.imageUrl)),
      )}
    />
  );
}

export function formatCompactCount(value: number): string {
  if (value < 1_000) {
    return new Intl.NumberFormat().format(value);
  }
  const scale = value >= 999_500_000 ? 1_000_000_000 : value >= 999_500 ? 1_000_000 : 1_000;
  const count = value / scale;
  const suffix = scale === 1_000 ? "k" : scale === 1_000_000 ? "m" : "b";
  return `${count >= 100 ? Math.round(count) : Number(count.toFixed(1))}${suffix}`;
}

function CatalogCard(props: {
  plugin: PluginDiscoveryEntry;
  showInstalledLabel?: boolean;
  state: CatalogResultsState;
  contentRef?: (element: HTMLDivElement) => void;
}): JSX.Element {
  let card!: HTMLElement;
  onSettled(() => {
    const register = props.state.registerIcon;
    if (!register) {
      return undefined;
    }
    let unregister: (() => void) | undefined;
    const stop = observeIntersection(
      [card],
      ([entry]) => {
        if (entry?.isIntersecting) {
          unregister = register(() => props.plugin.local.pluginId ?? props.plugin.id);
          stop();
        }
      },
      { root: card.closest(".content"), rootMargin: "400px 0px" },
    );
    return () => {
      stop();
      unregister?.();
    };
  });
  const state = createMemo(() => installedState(props.plugin, props.state.installedByCatalogId));
  const progress = () => props.state.installProgress?.get(`install:${props.plugin.id}`);
  const installing = () => Boolean(progress() && progress()?.finishedAt === undefined);
  const retry = () => progress()?.retry;
  const installed = () =>
    state() !== null &&
    !installing() &&
    retry()?.kind !== "reload" &&
    progress()?.operation !== "reload";
  const busy = () => Boolean(props.state.busy?.[`install:${props.plugin.id}`]);
  const voiceRead = createMemo(() => {
    const client = props.state.client;
    if (
      !client ||
      props.plugin.local.action !== "install" ||
      !props.plugin.catalog.categories.includes("voice")
    ) {
      return undefined;
    }
    const id = props.plugin.id;
    const [detail, setDetail] = createSignal<PluginDiscoveryDetailResult>();
    onSettled(() => {
      const controller = new AbortController();
      const stop = observeIntersection(
        [card],
        ([entry]) => {
          if (!entry?.isIntersecting) {
            return;
          }
          stop();
          void loadPluginDiscoveryDetail(client, id, controller.signal).then(
            (result) => {
              if (!controller.signal.aborted && result.plugin.id === id) {
                setDetail(result);
              }
            },
            () => undefined,
          );
        },
        { root: card.closest(".content"), rootMargin: "400px 0px" },
      );
      return () => {
        stop();
        controller.abort();
      };
    });
    return detail;
  });
  const voiceDetail = () => voiceRead()?.();
  const canInstall = () =>
    props.state.canInstall &&
    (!voiceRead() || Boolean(voiceDetail())) &&
    !busy() &&
    (Boolean(retry()) ||
      (props.plugin.local.action === "install" &&
        !props.state.messages?.[`install:${props.plugin.id}`]?.savedInstall));
  const signIn = createMemo(() => {
    const entry = props.state.installedByCatalogId.get(props.plugin.id);
    const serverName =
      props.state.onSignIn && state() === "enabled"
        ? entry?.mcpAuth?.find((account) => account.state !== "authorized")?.serverName
        : undefined;
    return entry && serverName ? { pluginId: entry.id, serverName } : undefined;
  });
  return (
    <article
      ref={(element) => (card = element)}
      class="plugin-catalog-card plugin-catalog-row plugin-catalog-entry"
      data-plugin-id={props.plugin.id}
    >
      <a
        class="plugin-catalog-card__primary-link"
        href={props.state.entryHref(props.plugin.id)}
        aria-label={props.plugin.catalog.name}
        onClick={(event: MouseEvent) =>
          handleNavigationClick(event, () => props.state.onOpenEntry(props.plugin.id))
        }
      />
      <div class="plugin-catalog-card__content" ref={props.contentRef}>
        <div class="plugin-catalog-row__main">
          <CatalogIcon plugin={props.plugin} state={props.state} />
          <div class="plugin-catalog-row__text">
            <div class="plugin-card-title-row">
              <div class="plugin-catalog-row__name">
                <h3 title={props.plugin.catalog.name}>
                  <bdi>{props.plugin.catalog.name}</bdi>
                </h3>
                {props.plugin.catalog.official ? renderPluginOfficialBadge() : undefined}
              </div>
              {renderPluginAuthor(props.plugin.catalog.author)}
            </div>
            <PluginCardSummary
              summary={props.plugin.catalog.summary || t("pluginsPage.optionalCapability")}
            />
          </div>
          <div class="plugin-catalog-card__action">
            {installed() && signIn() ? (
              <button
                type="button"
                class="btn btn--sm plugin-catalog-card__install oc-action oc-action-secondary"
                aria-label={t("pluginsPage.auth.connectAccount", { name: signIn()!.serverName })}
                disabled={props.state.signInBusy}
                onClick={() => props.state.onSignIn?.(signIn()!.pluginId, signIn()!.serverName)}
              >
                {t("pluginsPage.auth.connect")}
              </button>
            ) : installed() ? (
              renderPluginStateStatus(state()!, props.showInstalledLabel)
            ) : (
              <PluginInstallAction
                registerInstallAction={props.state.registerInstallAction}
                buttonClass={
                  "btn btn--sm plugin-catalog-card__install oc-action oc-action-secondary"
                }
                pluginName={props.plugin.catalog.name}
                busy={busy()}
                title={props.state.installTitle}
                disabled={!canInstall()}
                progress={progress()}
                onInstall={() => props.state.onInstall(props.plugin.id, voiceDetail())}
                onRetry={() => props.state.onRetryInstall(props.plugin.id)}
              />
            )}
          </div>
        </div>
        {installed() &&
          props.plugin.local.publishedOnlyCapabilityMatch &&
          renderPluginRowMessage({
            kind: "info",
            text: t("pluginsPage.publishedOnlyCapabilityMatch"),
          })}
        {!installed() && dictationInstall(voiceDetail())?.notice}
        {!retry() &&
          renderPluginRowMessage(props.state.messages?.[`install:${props.plugin.id}`], {
            busy: busy(),
            onContinue:
              props.state.canInstall && props.state.onContinueInstall
                ? (request) => props.state.onContinueInstall?.(props.plugin.id, request)
                : undefined,
          })}
      </div>
    </article>
  );
}

function renderError(
  error: string,
  onRetry: (() => void) | undefined,
  warning = false,
  retryLabel = t("pluginsPage.tryAgain"),
): JSX.Element {
  return (
    <InlineAlert
      tone={warning ? "warning" : "danger"}
      action={
        onRetry ? (
          <button type="button" class="btn btn--sm" onClick={() => onRetry()}>
            {retryLabel}
          </button>
        ) : undefined
      }
    >
      {formatUiExternalText(error)}
    </InlineAlert>
  );
}

function createCatalogRead(
  source: () => Promise<PageReadResult> | null,
  readError?: () => string | null,
) {
  const receipt = createMemo(() => ({ promise: source() }), {
    equals: (previous, next) => previous.promise === next.promise,
  });
  const error = createMemo(() => readError?.());
  const ready = createMemo(() => {
    const pending = receipt().promise;
    const message = error();
    return Promise.resolve(pending).then((result) => {
      if (result) {
        throw result.error;
      }
      if (message) {
        throw new Error(message);
      }
      return true;
    });
  });
  return { ready, receipt };
}

function CatalogSection(params: {
  id: string;
  title: string;
  items: readonly PluginDiscoveryEntry[];
  loading?: boolean;
  hasPreviewCursor?: boolean;
  onViewAll?: () => void;
  state: CatalogResultsState;
}): JSX.Element {
  const missing = () =>
    params.hasPreviewCursor && params.state.continuablePreviews.includes(params.id)
      ? Math.max(0, PLUGIN_PREVIEW_SIZE - params.items.length)
      : 0;
  return (
    <>
      {params.loading || params.items.length > 0 || missing() > 0 ? (
        <CatalogDiscoverySection
          id={params.id}
          title={params.title}
          onViewAll={params.onViewAll ? () => params.onViewAll?.() : undefined}
          viewAllLabel={t("pluginsPage.viewAllInstalledPlugins")}
        >
          {params.loading ? (
            renderCatalogGridSkeleton({ cards: PLUGIN_PREVIEW_SIZE })
          ) : params.onViewAll ? (
            <div
              class={[
                "plugin-catalog-grid",
                { "plugin-catalog-grid--continuable": params.hasPreviewCursor },
              ]}
              aria-busy={missing() > 0 ? "true" : undefined}
            >
              <For each={params.items.slice(0, PLUGIN_PREVIEW_SIZE)} keyed={(plugin) => plugin.id}>
                {(plugin) => (
                  <CatalogCard
                    plugin={plugin()}
                    state={params.state}
                    showInstalledLabel={
                      params.id === "featured" || isPinnedInCategory(plugin(), params.id)
                    }
                  />
                )}
              </For>
              <CatalogSkeletonCards count={missing()} />
            </div>
          ) : (
            <PluginCatalogGrid items={params.items}>
              {(plugin, contentRef) => (
                <CatalogCard plugin={plugin()} state={params.state} contentRef={contentRef} />
              )}
            </PluginCatalogGrid>
          )}
        </CatalogDiscoverySection>
      ) : undefined}
    </>
  );
}

function BuiltinCategoryChips(props: PluginCatalogResultsProps): JSX.Element {
  return (
    <>
      <For each={[["all", "pluginsPage.intentAll", "layoutGrid"], ...PROMOTED_SECTIONS] as const}>
        {([intent, label, icon]) => (
          <CatalogDiscoveryChip
            active={
              intent === "all"
                ? (props.intent === "all" || props.intent === "official") && props.category === null
                : props.intent === intent
            }
            onClick={() => props.onIntentChange(intent)}
            icon={<Icon name={icon} />}
          >
            {t(label)}
          </CatalogDiscoveryChip>
        )}
      </For>
    </>
  );
}

function CategoryChips(props: PluginCatalogResultsProps): JSX.Element {
  const recordedError = createMemo(() => props.categoriesError);
  const { ready, receipt } = createCatalogRead(() => props.reads.categories, recordedError);
  return (
    <Loading
      on={[recordedError(), receipt().promise]}
      fallback={
        <CatalogDiscoveryChips label={t("pluginsPage.categoriesLabel")}>
          <BuiltinCategoryChips {...props} />
          <span class="sr-only" role="status">
            {t("pluginsPage.loadingCategories")}
          </span>
          <Repeat count={CATEGORY_SKELETON_COUNT}>
            {() => <span class="skeleton plugin-catalog-chip--skeleton" aria-hidden="true" />}
          </Repeat>
        </CatalogDiscoveryChips>
      }
    >
      <Errored
        fallback={(error, reset) => (
          <>
            <CatalogDiscoveryChips label={t("pluginsPage.categoriesLabel")}>
              <BuiltinCategoryChips {...props} />
            </CatalogDiscoveryChips>
            {renderError(formatUiError(error()), () => {
              props.onRetryCategories();
              reset();
            })}
          </>
        )}
      >
        <CatalogDiscoveryChips
          label={t("pluginsPage.categoriesLabel")}
          revision={ready() ? props.categories : undefined}
        >
          <BuiltinCategoryChips {...props} />
          {ready() && (
            <For each={props.categories} keyed={(item) => item.slug}>
              {(item) => (
                <CatalogDiscoveryChip
                  active={props.category === item().slug}
                  onClick={() => props.onCategoryChange(item().slug)}
                  icon={categoryIcon(item())}
                >
                  {item().label}
                </CatalogDiscoveryChip>
              )}
            </For>
          )}
        </CatalogDiscoveryChips>
      </Errored>
    </Loading>
  );
}

function CatalogContinuation(props: CatalogResultsState): JSX.Element {
  const { ready, receipt } = createCatalogRead(
    () => props.reads.more,
    () => props.loadMoreError,
  );
  return (
    <Loading on={receipt().promise} fallback={null}>
      <Errored
        fallback={(error, reset) =>
          renderError(formatUiError(error()), () => {
            props.onLoadMore();
            reset();
          })
        }
      >
        <Show
          when={ready() && props.hasCurrentResult && !props.remoteError && props.result?.nextCursor}
          keyed
        >
          {(cursor) =>
            props.result?.manualContinuation ? (
              <button type="button" class="btn btn--sm" onClick={() => props.onLoadMore()}>
                {t("chat.messages.showMore")}
              </button>
            ) : (
              <CatalogPageSentinel
                initialCount={props.reads.more ? undefined : props.listed.length}
                onLoadMore={() => {
                  if (cursor === props.result?.nextCursor) {
                    props.onLoadMore();
                  }
                }}
              />
            )
          }
        </Show>
      </Errored>
    </Loading>
  );
}

function renderClearFilters(onClear: () => void): JSX.Element {
  return (
    <button type="button" class="btn btn--sm" onClick={() => onClear()}>
      {t("pluginsPage.filters.clear")}
    </button>
  );
}

function renderCatalogEmptyState(
  allInstalled: boolean,
  filtered: boolean,
  onClearFilters?: () => void,
): JSX.Element {
  return allInstalled ? (
    <PanelEmptyState
      heading={t("pluginsPage.allDiscoveryInstalled")}
      description={t("pluginsPage.allDiscoveryInstalledHint")}
    />
  ) : (
    <PanelEmptyState
      icon={<Icon name="search" />}
      heading={t("pluginsPage.noDiscoveryResults")}
      description={filtered ? t("pluginsPage.noDiscoveryResultsHint") : undefined}
      action={onClearFilters ? renderClearFilters(onClearFilters) : undefined}
    />
  );
}

function RawResults(props: CatalogResultsState): JSX.Element {
  const items = createMemo(() => props.listed);
  const official = createMemo(() => items().filter((plugin) => plugin.catalog.official));
  const community = createMemo(() => items().filter((plugin) => !plugin.catalog.official));
  return (
    <>
      {items().length === 0 && !props.result?.nextCursor ? (
        !props.remoteError &&
        !props.result?.capabilityFilterIncomplete &&
        renderCatalogEmptyState(
          Boolean(props.result?.items.length),
          true,
          pluginDiscoveryFilterCount(props) > 0 ? props.onClearFilters : undefined,
        )
      ) : (
        <>
          {props.query.trim() && official().length > 0 && community().length > 0 ? (
            <>
              <CatalogSection
                id="official"
                title={t("pluginsPage.official")}
                items={official()}
                state={props}
              />
              <CatalogSection
                id="community"
                title={t("pluginsPage.community")}
                items={community()}
                state={props}
              />
            </>
          ) : (
            <PluginCatalogGrid items={items()} results>
              {(plugin, contentRef) => (
                <CatalogCard
                  plugin={plugin()}
                  state={props}
                  contentRef={contentRef}
                  showInstalledLabel={
                    Boolean(props.capabilities) ||
                    props.intent === "official" ||
                    props.intent === "featured" ||
                    isPinnedInCategory(plugin(), props.category)
                  }
                />
              )}
            </PluginCatalogGrid>
          )}
          <CatalogContinuation {...props} />
        </>
      )}
    </>
  );
}

function GroupedCatalog(
  props: CatalogResultsState & {
    loading?: boolean;
    available: (item: PluginDiscoveryEntry) => boolean;
  },
): JSX.Element {
  const sourceItems = createMemo(() => props.result?.items ?? NO_ENTRIES);
  const itemsByCategory = createMemo<Map<string, PluginDiscoveryEntry[]>>((previous) => {
    const shelves = new Map<string, PluginDiscoveryEntry[]>();
    for (const item of sourceItems()) {
      const available = props.available(item);
      for (const slug of item.catalog.categories) {
        if (!available && !isPinnedInCategory(item, slug)) {
          continue;
        }
        const shelf = shelves.get(slug);
        if (shelf) {
          shelf.push(item);
        } else {
          shelves.set(slug, [item]);
        }
      }
    }
    for (const [slug, shelf] of shelves) {
      shelf.sort((left, right) => comparePluginCatalogEntries(left, right, slug));
      const shown = previous?.get(slug)?.slice(0, PLUGIN_PREVIEW_SIZE);
      if (shown?.length) {
        const current = new Map(shelf.map((item) => [item.id, item]));
        const arrivals = shelf.filter((item) => !shown.some(({ id }) => id === item.id));
        const slots = shown.map(({ id }) => current.get(id) ?? arrivals.shift());
        shelves.set(slug, [...slots.filter((item) => item !== undefined), ...arrivals]);
      }
    }
    return shelves;
  });
  const hasCategoryItems = () => props.categories.some(({ slug }) => itemsByCategory().has(slug));
  const hasAnySection = () =>
    props.featured.length > 0 ||
    props.trending.length > 0 ||
    hasCategoryItems() ||
    props.continuablePreviews.length > 0;
  return (
    <>
      {!hasAnySection() && !props.loading && !props.error && !props.remoteError ? (
        renderCatalogEmptyState(props.listed.length < (props.result?.items.length ?? 0), false)
      ) : (
        <>
          <For each={PROMOTED_SECTIONS}>
            {([intent, label]) => (
              <CatalogSection
                id={intent}
                title={t(label)}
                items={props[intent]}
                loading={props.loading}
                onViewAll={() => props.onIntentChange(intent)}
                state={props}
              />
            )}
          </For>
          <For each={props.categories} keyed={(category) => category.slug}>
            {(category) => (
              <CatalogSection
                id={category().slug}
                title={category().label}
                hasPreviewCursor={Boolean(category().previewCursor)}
                items={itemsByCategory().get(category().slug) ?? NO_ENTRIES}
                onViewAll={() => props.onCategoryChange(category().slug)}
                state={props}
              />
            )}
          </For>
        </>
      )}
    </>
  );
}

export function renderPluginCatalogResults(props: PluginCatalogResultsProps): JSX.Element {
  const sourceCategories = createMemo(() => props.categories);
  const visibleCategories = createMemo(() =>
    sourceCategories()
      .filter((category) => category.slug !== "other")
      .toSorted((left, right) => left.order - right.order),
  );
  const inventory = createMemo(() => props.inventory);
  const installedByCatalogId = createMemo(() => indexInstalledCatalog(inventory()));
  const recordedError = createMemo(() => props.error);
  const { ready, receipt } = createCatalogRead(() => props.reads.browse, recordedError);
  const resultAvailable = createMemo(() => props.result !== null);
  const query = createMemo(() => props.query.trim());
  const intent = createMemo(() => props.intent);
  const category = createMemo(() => props.category);
  const connected = createMemo(() => props.connected);
  const installedHere = createMemo<{ selection: string; ids: ReadonlySet<string> }>(
    (previous) => {
      const selection = JSON.stringify([intent(), category(), props.capabilities, query()]);
      const ids = new Set(previous?.selection === selection ? previous.ids : undefined);
      for (const key of [
        ...(props.installProgress?.keys() ?? []),
        ...Object.keys(props.busy ?? {}),
        ...Object.keys(props.messages ?? {}),
      ]) {
        if (key.startsWith("install:")) {
          ids.add(key.slice("install:".length));
        }
      }
      return { selection, ids };
    },
    {
      equals: (left, right) =>
        left.selection === right.selection && left.ids.size === right.ids.size,
    },
  );
  const listable = (plugin: PluginDiscoveryEntry, shelf: string | null) =>
    isPinnedInCategory(plugin, shelf) ||
    installedState(plugin, installedByCatalogId()) === null ||
    installedHere().ids.has(plugin.id);
  const listed = createMemo(
    () => {
      const items = props.result?.items ?? NO_ENTRIES;
      return query() || props.capabilities || intent() === "official" || intent() === "featured"
        ? items
        : items.filter((plugin) => listable(plugin, category()));
    },
    { equals: sameEntries },
  );
  const trending = createMemo(() => props.trending.filter((plugin) => listable(plugin, null)), {
    equals: sameEntries,
  });
  const grouped = () =>
    !query() && intent() === "all" && category() === null && !props.capabilities;
  const windowed = () => !grouped() && listed().length > 60;
  const readCatalog = () => {
    if (props.hasCurrentResult) {
      latest(ready);
    } else {
      ready();
    }
    return null;
  };
  return (
    <section
      class="plugin-catalog-results plugin-catalog-results--rows"
      aria-label={t("pluginsPage.exploreTitle")}
    >
      <CatalogDiscoverySearch>
        <input
          type="search"
          class="settings-input"
          aria-label={t("pluginsPage.searchPlugins")}
          placeholder={t("pluginsPage.searchPlugins")}
          value={props.query}
          onInput={(event) => props.onQueryChange(event.currentTarget.value)}
        />
      </CatalogDiscoverySearch>
      {}
      <Reveal collapsed>
        <CategoryChips {...props} categories={visibleCategories()} />
        {connected() && props.remoteError
          ? renderError(props.remoteError, props.onRetry, true)
          : undefined}
        {connected() &&
        props.hasCurrentResult &&
        props.result?.capabilityFilterIncomplete === "unavailable"
          ? renderError(
              t("pluginsPage.capabilityVerificationUnavailable"),
              props.result.nextCursor && (props.result.remoteError || props.loadMoreError)
                ? undefined
                : props.onRetry,
              true,
              t("pluginsPage.retryCapabilityCheck"),
            )
          : undefined}
        {connected() &&
        props.hasCurrentResult &&
        props.result?.capabilityFilterIncomplete === "unsupported" ? (
          <InlineAlert tone="warning" action={renderClearFilters(props.onClearFilters)}>
            {t("pluginsPage.capabilityFilterUnsupported")}
          </InlineAlert>
        ) : undefined}
        <Loading
          on={[
            query(),
            intent(),
            category(),
            props.capabilities,
            connected(),
            recordedError(),
            resultAvailable() ? null : receipt().promise,
          ]}
          fallback={
            <div
              class="plugin-catalog-results__body"
              style={{ "overflow-anchor": windowed() ? "none" : undefined }}
            >
              {grouped() ? (
                <GroupedCatalog
                  {...props}
                  categories={visibleCategories()}
                  installedByCatalogId={installedByCatalogId()}
                  listed={listed()}
                  available={(item) => listable(item, null)}
                  trending={trending()}
                  loading={true}
                />
              ) : (
                <PluginCatalogSkeleton label={t("pluginsPage.loadingDiscovery")} />
              )}
            </div>
          }
        >
          <div
            class="plugin-catalog-results__body"
            style={{ "overflow-anchor": windowed() ? "none" : undefined }}
          >
            {connected() && (
              <Errored
                fallback={(error, reset) =>
                  renderError(formatUiError(error()), () => {
                    props.onRetry();
                    reset();
                  })
                }
              >
                {readCatalog()}
              </Errored>
            )}
            {!connected() ? (
              <PanelEmptyState
                icon={<Icon name="plug" />}
                heading={t("pluginsPage.discoveryDisconnectedTitle")}
                description={t("pluginsPage.discoveryDisconnectedHint")}
              />
            ) : grouped() ? (
              <GroupedCatalog
                {...props}
                categories={visibleCategories()}
                installedByCatalogId={installedByCatalogId()}
                listed={listed()}
                available={(item) => listable(item, null)}
                trending={trending()}
              />
            ) : props.hasCurrentResult || !recordedError() ? (
              <RawResults
                {...props}
                installedByCatalogId={installedByCatalogId()}
                listed={listed()}
              />
            ) : undefined}
          </div>
        </Loading>
      </Reveal>
    </section>
  );
}
