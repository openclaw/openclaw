import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { pathForRoute } from "../../app-route-paths.ts";
import { ShellLayoutBoundary } from "../../app/shell-layout-traits-solid.tsx";
import { IconButton } from "../../components/solid/icon-button.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { RefreshButton } from "../../components/solid/refresh-button.tsx";
import {
  LearnMoreLink,
  SettingsEmpty,
  SettingsGroup,
  SettingsLoadingSkeleton,
  SettingsPage,
  SettingsPageHeader,
  SettingsSection,
} from "../../components/solid/settings-ui.tsx";
import { SettingsWorkspace } from "../../components/solid/settings-workspace.tsx";
import { registerRouteSubtitlesEnglish } from "../../i18n/locales/en-route-subtitles.ts";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { formatTimeMs } from "../../lib/format.ts";
import { canonicalModelAuthProviderId } from "../../lib/model-auth.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import {
  ModelProviderIcon,
  useProviderDisplayLabel,
} from "../../lib/reactive/provider-presentation.tsx";
import { createSettingsTargetId } from "../../lib/reactive/settings-target-arrival.ts";
import type { JSX } from "../../types/solid-elements.js";
import "../../styles/model-providers.css";
import { MODEL_SETTINGS_TARGET_IDS } from "../config/route-data.ts";
import type { ModelProviderRowMessage } from "./config-mutation.ts";
import type { ModelProviderCard } from "./data.ts";
import { DefaultModels } from "./default-models-view.tsx";
import { ProviderCatalog } from "./provider-catalog.tsx";
import {
  ApiKeyInput,
  configMutationDisabled,
  createKeyReplacement,
  ProviderRow,
  UnconnectedProviderRow,
} from "./provider-row.tsx";
import {
  hasVerifiedProvider,
  isProviderUsable,
  providerSignInRejected,
  renderMutationMessage,
} from "./view-status.tsx";
import type { ModelProvidersViewProps } from "./view-types.ts";

registerEnglishCatalog(registerSettingsEnglish);
registerRouteSubtitlesEnglish();

function AddProvider(props: ModelProvidersViewProps) {
  const displayLabel = useProviderDisplayLabel();
  const busy = () => Boolean(props.busy.add);
  const disabled = () => configMutationDisabled(props) || busy();
  const replacement = createKeyReplacement(
    props,
    () => (props.addProviderOpen && !props.addStartChat ? props.addProviderId : ""),
    () => props.addProviderProfileId,
  );
  const provider = () =>
    props.unconfiguredProviders.find((entry) => entry.id === props.addProviderId);
  const description = () => {
    const label = replacement.label();
    const shared = replacement.shared();
    const agent = props.credentialAgentLabel;
    if (props.addStartChat || replacement.needsChoice() || shared === undefined) {
      return label ?? t("modelProviders.credentials.label", { agent });
    }
    const scope = shared
      ? t("modelProviders.apiKey.shared")
      : t("modelProviders.apiKey.agentOnly", { agent });
    return label ? `${label} · ${scope}` : scope;
  };
  return (
    <Show when={props.addProviderOpen}>
      <openclaw-modal-dialog
        label={t(
          props.addProviderProfileId
            ? "modelProviders.apiKey.replaceNamed"
            : "modelProviders.add.title",
        )}
        onModal-cancel={(event: Event) => {
          event.preventDefault();
          if (!busy()) {
            props.onAddProviderToggle();
          }
        }}
      >
        <div class="oc-dialog model-setup-wizard" data-models-key-dialog>
          <div class="oc-dialog__header">
            <h2 class="oc-dialog__title">
              <ModelProviderIcon provider={props.addProviderId} class="model-providers__icon" />{" "}
              {provider()?.displayName ?? displayLabel(props.addProviderId)}
            </h2>
            <IconButton
              size={28}
              class="oc-dialog__close"
              icon="x"
              label={t("common.close")}
              tooltip={false}
              disabled={busy()}
              onClick={() => props.onAddProviderToggle()}
            />
            <div class="oc-dialog__description">
              <p>{description()}</p>
            </div>
          </div>
          <div class="oc-dialog__body model-setup-wizard__body">
            <Show when={!props.addStartChat}>
              {replacement.picker(disabled())}
              <ApiKeyInput
                value={props.addProviderKey}
                disabled={disabled()}
                labelOnly
                onInput={props.onAddProviderKeyChange}
              />
            </Show>
            {renderMutationMessage(props.messages.add)}
          </div>
          <openclaw-modal-actions class="oc-dialog__footer model-setup-wizard__footer">
            <button class="btn" disabled={busy()} onClick={() => props.onAddProviderToggle()}>
              {t(props.addStartChat ? "common.close" : "common.cancel")}
            </button>
            <Show
              when={props.addStartChat}
              fallback={
                <button
                  class="btn primary"
                  disabled={
                    disabled() ||
                    replacement.needsChoice() ||
                    !props.addProviderId ||
                    !props.addProviderKey.trim()
                  }
                  onClick={() => props.onAddProvider(props.modelRequired, replacement.profileId())}
                >
                  {props.busy["check:add"]
                    ? t("modelProviders.apiKey.checking")
                    : busy()
                      ? t("modelProviders.saving")
                      : t(
                          replacement.label()
                            ? "modelProviders.apiKey.replaceNamed"
                            : "modelProviders.add.save",
                        )}
                </button>
              }
            >
              {(model) => (
                <button
                  class="btn primary"
                  disabled={busy()}
                  onClick={() => props.onAddStartChat()}
                >
                  {t("modelProviders.login.startChat", { model: model().name })}
                </button>
              )}
            </Show>
          </openclaw-modal-actions>
        </div>
      </openclaw-modal-dialog>
    </Show>
  );
}

function renderProviderNoticeRow(text: string, detail?: string) {
  return (
    <div data-settings-info class="settings-row" role="alert">
      <div class="settings-row__text">
        <span class="settings-row__desc provider-usage__error">{text}</span>
        <Show when={detail && detail !== text}>
          <span class="settings-row__desc">{detail}</span>
        </Show>
      </div>
    </div>
  );
}

function actionableProviderIds(card: ModelProviderCard) {
  return [
    ...card.credentialProviderIds,
    ...Object.values(card.profileProviderIds),
    ...(card.catalogProviderIds ?? []),
  ];
}

function searchableProviderIds(card: ModelProviderCard) {
  return [...card.configKeys, ...actionableProviderIds(card)];
}

export function ModelProviders(props: ModelProvidersViewProps) {
  const [manageRequest, setManageRequest] = createSignal<{ id: string; provider: string }>();
  const connected = createMemo(() => {
    const ids = new Map<string, string>();
    for (const card of props.cards) {
      if (!isProviderUsable(card)) {
        continue;
      }
      for (const id of new Set(actionableProviderIds(card))) {
        if (!providerSignInRejected(card, id)) {
          ids.set(normalizeProviderId(id), card.id);
        }
      }
    }
    return ids;
  });
  const accessQuery = createMemo(() => {
    const provider = normalizeProviderId(props.providerQuery ?? "");
    const fallback = canonicalModelAuthProviderId(provider);
    if (!props.renderCatalog || provider === fallback) {
      return fallback;
    }
    return props.cards.some((card) =>
      searchableProviderIds(card).some((id) => normalizeProviderId(id) === provider),
    )
      ? provider
      : fallback;
  });
  const providerSetUp = () => props.cards.some(isProviderUsable);
  // Keep section order stable while provider details reload.
  const placement = createMemo<"pending" | "search" | "new" | "listed" | "connected" | undefined>(
    (previous) => {
      if (previous === "search" || props.providerDetailsReady === false || props.loading) {
        return previous;
      }
      if (props.renderCatalog && props.localDiscoveryAvailable && previous === "new") {
        return previous;
      }
      if (providerSetUp()) {
        return "connected";
      }
      if (props.renderCatalog && previous !== "new") {
        if (
          props.cards.length > 0 &&
          (props.localDiscoveryAvailable ||
            props.cards.some((card) => card.configKeys.length > 0 || card.profiles.length > 0))
        ) {
          return "listed";
        }
        if (props.cards.length === 0) {
          if (props.initialConfigPending && props.catalogProviders.length > 0) {
            return "search";
          }
          if (
            props.initialConfigPending ||
            (props.localDiscoveryAvailable && props.agentModelRef && props.initialCatalogPending)
          ) {
            return previous ?? "pending";
          }
        }
      }
      return "new";
    },
  );
  const catalogFirst = () => placement() === "new" || placement() === "search";
  const needsProvider = () => catalogFirst() || placement() === "listed";
  const available = (model: { available?: boolean }) => model.available !== false;
  const savedDefaults = () => {
    const saved = props.defaultModels;
    return (
      Boolean(
        saved.primary ||
        saved.fallbacks.length ||
        saved.utilityModel ||
        saved.decisionModel ||
        saved.subagentModel,
      ) ||
      props.thinkingOverridden ||
      props.fastModeOverridden
    );
  };
  const hasDefaults = () =>
    savedDefaults() ||
    props.configuredModels.some(available) ||
    providerSetUp() ||
    props.decisionModels.length > 0;
  const defaultsFirst = () =>
    placement() !== "search" && (placement() === "connected" || savedDefaults());
  const defaults = () => (
    <div id={MODEL_SETTINGS_TARGET_IDS.behavior}>
      <DefaultModels
        {...props}
        models={props.configuredModels}
        selection={props.defaultModels}
        canMutate={props.defaultsMutationBlockedReason === null && !props.configBusy}
        mutationBlockedReason={props.defaultsMutationBlockedReason}
        message={props.messages.defaults}
        catalogDiscoveryError={
          !props.defaultModels.primary && !providerSetUp() ? null : props.catalogDiscoveryError
        }
      />
    </div>
  );
  const signedInNoModels = () =>
    props.modelRequired &&
    props.cards.some(hasVerifiedProvider) &&
    !props.configuredModels.some(available);
  const hasProviderDetails = () =>
    props.cards.length > 0 ||
    props.error ||
    props.providerUsageFailed ||
    props.providerUsageStalled;
  const makeCatalog = (Catalog: NonNullable<ModelProvidersViewProps["renderCatalog"]>) => {
    return (
      <Catalog
        presented={placement() !== undefined && placement() !== "pending"}
        providers={props.catalogProviders}
        connected={connected()}
        first={needsProvider()}
        disabled={
          configMutationDisabled(props) ||
          props.loginBusy ||
          props.addProviderOpen ||
          props.firstRunUnresolved === true
        }
        loading={props.loading}
        providerQuery={props.providerQuery}
        providerFilter={accessQuery()}
        pendingConfigActions={
          placement() === "search"
            ? props.initialConfigPending && !hasProviderDetails()
              ? "loading"
              : providerDetails
            : undefined
        }
        searchRef={props.catalogSearchRef}
        onManage={(providerId) => {
          const provider = normalizeProviderId(providerId);
          const match = connected().get(provider);
          if (match) {
            const request = { id: match, provider };
            setManageRequest(request);
            props.onManageProvider(provider);
            onSettled(() => {
              setManageRequest((current) => (current === request ? undefined : current));
            });
          }
        }}
        onConnect={props.onCatalogConnect}
        onDiscover={props.onDiscover}
        discoverDisabled={props.discoverDisabled}
      />
    );
  };
  const settingsCatalog = (
    <Show keyed when={props.renderCatalog}>
      {(Catalog) => makeCatalog(Catalog)}
    </Show>
  );
  const loading = () => (
    <div class="model-providers__loading">
      <SettingsLoadingSkeleton rows={2} />
    </div>
  );
  const catalog = () => (props.renderCatalog ? settingsCatalog : makeCatalog(ProviderCatalog));
  function providerDetails() {
    return (
      <>
        {placement() === "search" && !props.initialConfigPending ? props.modelPull : undefined}
        <Show when={props.loading && placement() === "connected"}>
          <SettingsLoadingSkeleton rows={2} />
        </Show>
        <Show when={!props.loading && hasProviderDetails()}>
          <div id={MODEL_SETTINGS_TARGET_IDS.providers}>
            <ProviderAccess {...props} filter={accessQuery()} manageRequest={manageRequest()} />
          </div>
        </Show>
        {props.renderCatalog ? undefined : props.installedAgents}
        {props.renderCatalog && (catalogFirst() || placement() === "pending")
          ? undefined
          : props.modelPull}
        <Show when={placement() !== "search" && hasDefaults() && !defaultsFirst()}>
          {defaults()}
        </Show>
      </>
    );
  }
  return (
    <>
      <SettingsPage carapace>
        {props.accountRecovery}
        {props.firstRunSetup}
        <Show when={signedInNoModels()}>
          <InlineAlert tone="warning" role="status" data-model-readiness="no-models">
            {t("modelProviders.readiness.signedInNoModels")}
          </InlineAlert>
        </Show>
        <Show when={hasDefaults() && defaultsFirst()}>{defaults()}</Show>
        <Show when={placement() !== undefined} fallback={loading()}>
          {props.renderCatalog ? props.installedAgents : undefined}
          {props.renderCatalog && placement() === "new" ? props.modelPull : undefined}
          <For
            each={
              placement() === "search"
                ? [catalog]
                : catalogFirst()
                  ? [catalog, providerDetails]
                  : [providerDetails, placement() === "pending" ? loading : catalog]
            }
          >
            {(renderSection) => renderSection()}
          </For>
          <Show when={placement() === "search" && hasDefaults()}>{defaults()}</Show>
          {props.providerUsageStalled ? (
            <InlineAlert tone="warning" role="status">
              {t("usage.providerUsage.stalled")}
            </InlineAlert>
          ) : undefined}
        </Show>
      </SettingsPage>
      <AddProvider {...props} />
    </>
  );
}

function ProviderAccess(
  props: ModelProvidersViewProps & {
    filter: string;
    manageRequest?: { id: string; provider: string };
  },
) {
  const targetId = createSettingsTargetId();
  const routeQuery = createMemo(() => props.providerQuery ?? "");
  const request = createMemo(() => props.manageRequest);
  const [draft, setSearch] = createSignal<string | undefined>(() => {
    request();
    routeQuery();
    return undefined;
  });
  const search = () => draft() ?? props.filter;
  const query = () => search().trim().toLocaleLowerCase().normalize("NFC");
  const matchingCards = createMemo(() =>
    props.cards.filter((card) =>
      [card.id, card.displayName, ...searchableProviderIds(card)].some((value) =>
        value.toLocaleLowerCase().normalize("NFC").includes(query()),
      ),
    ),
  );
  const groups = createMemo(() => {
    const ranked = matchingCards().toSorted((a, b) => a.displayName.localeCompare(b.displayName));
    return {
      connected: ranked.filter(isProviderUsable),
      unconnected: ranked.filter((card) => !isProviderUsable(card)),
    };
  });
  const connected = () => groups().connected;
  const unconnected = () => groups().unconnected;
  const refreshTooltip = () =>
    props.updatedAt && !props.refreshing
      ? t("modelProviders.updated", {
          time: formatTimeMs(props.updatedAt, { hour: "numeric", minute: "2-digit" }),
        })
      : undefined;
  const filterable = createMemo<boolean>(
    (shown) => shown === true || props.cards.length > 6 || Boolean(search()),
  );
  return (
    <SettingsSection
      carapace
      title={t("modelProviders.accessTitle")}
      description={t("modelProviders.accessDescription", { agent: props.credentialAgentLabel })}
      actions={
        <>
          <a
            class="btn btn--sm btn--ghost"
            href={pathForRoute("usage", props.basePath)}
            data-app-route=""
          >
            {t("modelProviders.viewUsage")}
          </a>
          <RefreshButton
            class="model-providers__refresh-button"
            label={t("common.refresh")}
            tooltip={refreshTooltip()}
            disabled={props.refreshing}
            onClick={() => props.onRefresh()}
          />
        </>
      }
    >
      <Show when={filterable()}>
        <label class="field model-providers__search">
          <input
            type="search"
            aria-label={t("modelProviders.searchConnected")}
            placeholder={t("modelProviders.searchConnected")}
            value={search()}
            onInput={(event) => setSearch(event.currentTarget.value)}
          />
        </label>
      </Show>
      <div class="model-providers__provider-list">
        <Show when={props.error}>
          {(error) => (
            <SettingsGroup>
              {renderProviderNoticeRow(t("modelProviders.configUnavailable"), error())}
              <button
                type="button"
                class="btn btn--sm"
                disabled={props.refreshing}
                onClick={() => props.onRefresh()}
              >
                {t("common.retry")}
              </button>
            </SettingsGroup>
          )}
        </Show>
        {props.providerUsageFailed ? (
          <SettingsGroup>
            {renderProviderNoticeRow(t("usage.providerUsage.unavailable"))}
          </SettingsGroup>
        ) : undefined}
        <Show when={connected().length > 0}>
          <SettingsGroup carapace>
            <ul class="provider-list">
              <For each={connected()} keyed={(card) => card.id}>
                {(card) => (
                  <ProviderRow
                    {...props}
                    card={card()}
                    providerQuery={canonicalModelAuthProviderId(routeQuery())}
                    manageRequest={request()?.id === card().id ? request() : undefined}
                    revealOrder={targetId() === `modelProviders.profileOrder.${card().id}`}
                  />
                )}
              </For>
            </ul>
          </SettingsGroup>
        </Show>
        <Show when={unconnected().length > 0}>
          <section class="settings-section provider-list__section">
            <h3 class="settings-section__heading">{t("modelProviders.row.notConnected")}</h3>
            <SettingsGroup carapace>
              <ul class="provider-list provider-list--quiet">
                <For each={unconnected()} keyed={(card) => card.id}>
                  {(card) => <UnconnectedProviderRow {...props} card={card()} />}
                </For>
              </ul>
            </SettingsGroup>
          </section>
        </Show>
        {props.cards.length > 0 && matchingCards().length === 0 ? (
          <SettingsEmpty message={t("modelProviders.noMatches")} />
        ) : undefined}
      </div>
    </SettingsSection>
  );
}

export function renderModelProvidersPageShell(props: {
  body: JSX.Element;
  login: JSX.Element;
  loginMessage?: ModelProviderRowMessage;
}): JSX.Element {
  return (
    <ShellLayoutBoundary traits={{ settingsPage: true }}>
      <SettingsPageHeader
        title={t("routeTitles.modelProviders")}
        subtitle={
          <>
            {t("subtitles.modelProviders")}{" "}
            <LearnMoreLink url={"https://docs.openclaw.ai/concepts/model-providers"} />
          </>
        }
      />
      <SettingsWorkspace>
        <>
          {renderMutationMessage(props.loginMessage)}
          {props.body}
        </>
      </SettingsWorkspace>
      {props.login}
    </ShellLayoutBoundary>
  );
}
