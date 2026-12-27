// Every provider this agent can connect, as rows on the page: no picker dialog in between.
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
import { providerDisplayLabel } from "../../components/provider-icon-data.ts";
import { CatalogDiscoverySearch } from "../../components/solid/catalog-discovery.tsx";
import { RefreshButton } from "../../components/solid/refresh-button.tsx";
import {
  SettingsEmpty,
  SettingsLoadingSkeleton,
  SettingsSectionHeader,
  SettingsStatus,
} from "../../components/solid/settings-ui.tsx";
import { t } from "../../lib/reactive/i18n.ts";
import { ModelProviderIcon } from "../../lib/reactive/provider-presentation.tsx";
import { PluginCatalogGrid } from "../plugins/catalog-grid.tsx";
import type { LoginProvider } from "./login-providers.ts";
import "../../styles/plugins.css";

const POPULAR_FALLBACK_SIZE = 8;

type CatalogProvider = LoginProvider & { connectGroup?: string };

export type LocalCatalogProvider = {
  id: string;
  brandId: string;
  label: string;
  description: string;
  detected: boolean;
  prepared: boolean;
  actionLabel: string;
  onConnect: () => void;
};

function CatalogGroup(props: {
  visible: boolean;
  fallback?: JSX.Element;
  title: string;
  count: number;
  connected: number;
  query: string;
  actions?: JSX.Element;
  children: JSX.Element;
}) {
  const id = createUniqueId();
  const [expanded, setExpanded] = createSignal(true);
  const [matchesExpanded, setMatchesExpanded] = createSignal(() => Boolean(props.query));
  const open = () => (props.query ? matchesExpanded() : expanded());
  return (
    <Show when={props.visible} fallback={props.fallback}>
      <div class="plugin-catalog-section model-providers__catalog-group">
        <div class="model-providers__profiles-heading model-providers__catalog-heading">
          <h3 class="settings-section__heading">
            <button
              type="button"
              class="btn btn--ghost btn--sm"
              aria-expanded={open() ? "true" : "false"}
              aria-controls={id}
              onClick={() => (props.query ? setMatchesExpanded : setExpanded)(!open())}
            >
              <span aria-hidden="true">{open() ? "▾" : "▸"}</span>
              {props.title} <span class="muted">{props.count}</span>
            </button>
          </h3>
          <Show when={props.connected > 0 || props.actions}>
            <div class="filters">
              <Show when={props.connected > 0}>
                <SettingsStatus
                  kind="ok"
                  label={t("modelProviders.catalog.connectedCount", {
                    count: String(props.connected),
                  })}
                />
              </Show>
              {props.actions}
            </div>
          </Show>
        </div>
        <div id={id} hidden={!open()}>
          {props.children}
        </div>
      </div>
    </Show>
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
  onConnect: (trigger: HTMLButtonElement) => void;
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
                <SettingsStatus
                  kind={props.status === "connected" ? "ok" : "warn"}
                  label={t(
                    props.status === "connected"
                      ? "modelProviders.catalog.connected"
                      : "modelProviders.catalog.detected",
                  )}
                />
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
              onClick={(event) => props.onConnect(event.currentTarget)}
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
  /** Providers the agent already uses; their rows offer another account. */
  connected: Pick<ReadonlySet<string>, "has">;
  /** Nothing is connected yet: this is the page's first action. */
  first: boolean;
  /** The provider list is still loading; hold its space instead of calling it empty. */
  loading: boolean;
  disabled: boolean;
  /** A provider link from another page starts the search on it. */
  providerQuery?: string;
  /** The page focuses the search when a link asks to connect a provider. */
  searchRef: (element: HTMLInputElement) => void;
  onConnect: (providerId: string, trigger: HTMLButtonElement, owner?: string) => void;
  onDiscover: () => void;
  discoverDisabled: boolean;
  onManage: (providerId: string) => void;
  /** Normal Settings starts local discovery while the rest of the page is still loading. */
  presented?: boolean;
  renderLocal?: (search: { query: string; onSettled: () => void }) => JSX.Element;
}) {
  // Only a different provider link clears what the user typed.
  const routeQuery = createMemo(() => props.providerQuery ?? "");
  const [draft, setDraft] = createSignal<string | undefined>(() => {
    routeQuery();
    return undefined;
  });
  const query = () => draft() ?? (props.first ? routeQuery() : "");
  const [showAll, setShowAll] = createSignal(false);
  const connectedId = (provider: LoginProvider) =>
    provider.authProviders.find((id) => props.connected.has(normalizeProviderId(id)));
  const providers = createMemo(() => {
    const rows: CatalogProvider[] = [];
    for (const group of props.providers) {
      if (!props.renderLocal || group.authProviders.length < 2 || !connectedId(group)) {
        rows.push(group);
        continue;
      }
      for (const id of group.authProviders) {
        rows.push({
          id,
          connectGroup: group.id,
          label: providerDisplayLabel(id),
          authProviders: [id],
          apiKeyProviders: group.apiKeyProviders.filter((owner) => owner === id),
          choices: group.choices.filter((choice) => choice.authProvider === id),
          featured: group.featured,
        });
      }
    }
    return rows;
  });
  const ranked = createMemo(() => {
    if (!props.renderLocal) {
      return providers();
    }
    const connected: CatalogProvider[] = [];
    const others: CatalogProvider[] = [];
    for (const provider of providers()) {
      (connectedId(provider) ? connected : others).push(provider);
    }
    return connected.concat(others);
  });
  const popular = createMemo(() => {
    const featured = providers().filter((provider) => provider.featured);
    const initial = featured.length ? featured : providers().slice(0, POPULAR_FALLBACK_SIZE);
    if (!props.renderLocal) {
      return initial;
    }
    const defaults = new Set(initial);
    return ranked().filter((provider) => connectedId(provider) || defaults.has(provider));
  });
  const needle = () => query().trim().toLocaleLowerCase().normalize("NFC");
  const shown = createMemo(() =>
    needle()
      ? ranked().filter((provider) =>
          [
            provider.id,
            provider.label,
            // A combined card still answers to each member provider.
            ...provider.authProviders.flatMap((id) => [id, providerDisplayLabel(id)]),
            ...provider.choices.map((choice) => choice.label),
          ].some((text) => text.toLocaleLowerCase().normalize("NFC").includes(needle())),
        )
      : showAll()
        ? ranked()
        : popular(),
  );
  const counted = () => (needle() ? shown() : providers());
  // First-run discovery keeps Connect as its add-another-account entry point.
  const manageId = (provider: LoginProvider) => props.renderLocal && connectedId(provider);
  const [localSettled, setLocalSettled] = createSignal(false);
  const local = (
    <Show keyed when={props.renderLocal}>
      {(renderLocal) =>
        renderLocal({
          get query() {
            return needle();
          },
          onSettled: () => setLocalSettled(true),
        })
      }
    </Show>
  );
  const localFirst = createMemo<boolean | undefined>((placed) => {
    if (placed !== undefined || props.presented === false || props.loading) {
      return placed;
    }
    if (localSettled()) {
      return true;
    }
    return props.providers.length > 0 ? false : undefined;
  });
  const content = () => (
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
            onClick={() => props.onDiscover()}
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
        {localFirst() ? local : undefined}
        <CatalogGroup
          visible={shown().length > 0}
          fallback={props.loading ? <SettingsLoadingSkeleton rows={2} /> : undefined}
          title={t("modelProviders.catalog.remote")}
          count={counted().length}
          connected={counted().filter(connectedId).length}
          query={needle()}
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
                onConnect={(trigger) => {
                  const entry = provider();
                  const id = manageId(entry);
                  if (id) {
                    props.onManage(id);
                  } else if (entry.connectGroup) {
                    props.onConnect(entry.connectGroup, trigger, entry.id);
                  } else {
                    props.onConnect(entry.id, trigger);
                  }
                }}
                contentRef={contentRef}
              />
            )}
          </PluginCatalogGrid>
          <Show when={!needle() && providers().length > popular().length}>
            <button
              type="button"
              class="btn btn--sm btn--ghost model-providers__catalog-more"
              aria-expanded={showAll() ? "true" : "false"}
              onClick={() => setShowAll(!showAll())}
            >
              {showAll()
                ? t("modelProviders.catalog.showPopular")
                : t("modelProviders.catalog.showAll", { count: String(providers().length) })}
            </button>
          </Show>
        </CatalogGroup>
        <Show
          when={!props.loading && shown().length === 0 && (!props.renderLocal || Boolean(needle()))}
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
        {localFirst() ? undefined : local}
      </div>
    </section>
  );
  return <Show when={props.presented !== false}>{content()}</Show>;
}

export function LocalCatalog(props: {
  providers: LocalCatalogProvider[];
  query: string;
  connected: Pick<ReadonlySet<string>, "has">;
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
  const connections = createMemo(() => {
    const choices = new Set<string>();
    const shared = new Set<string>();
    for (const [brand, options] of Map.groupBy(props.providers, (option) =>
      normalizeProviderId(option.brandId),
    )) {
      if (!props.connected.has(brand)) {
        continue;
      }
      if (options.length > 1) {
        shared.add(brand);
      }
      const matches = options.length === 1 ? options : options.filter((option) => option.prepared);
      const [match] = matches;
      if (match && matches.length === 1) {
        choices.add(match.id);
      }
    }
    return { choices, shared };
  });
  const localConnected = (provider: LocalCatalogProvider) => connections().choices.has(provider.id);
  const connectedBrands = createMemo(
    () =>
      new Set(
        local()
          .map((provider) => normalizeProviderId(provider.brandId))
          .filter((brand) => props.connected.has(brand)),
      ),
  );
  const sharedBrands = createMemo(() =>
    Array.from(connectedBrands()).filter((brand) => connections().shared.has(brand)),
  );
  return (
    <CatalogGroup
      visible={!props.query || local().length > 0}
      title={t("modelProviders.catalog.local")}
      count={local().length}
      connected={connectedBrands().size}
      query={props.query}
      actions={
        <>
          <For each={sharedBrands()}>
            {(brand) => (
              <button
                type="button"
                class="btn btn--sm btn--ghost"
                onClick={() => props.onManage(brand)}
              >
                {t("modelProviders.actionNamed", {
                  action: t("modelProviders.catalog.manage"),
                  name: providerDisplayLabel(brand),
                })}
              </button>
            )}
          </For>
          <RefreshButton
            label={t("modelProviders.catalog.refreshLocal")}
            tooltip={t("modelProviders.catalog.refreshLocal")}
            busy={props.scanning}
            disabled={props.scanDisabled}
            onClick={props.scan}
          />
        </>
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
  );
}
