import { createMemo, createSignal, For, Show } from "solid-js";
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
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import {
  ModelProviderIcon,
  useProviderDisplayLabel,
} from "../../lib/reactive/provider-presentation.tsx";
import { createSettingsTargetId } from "../../lib/reactive/settings-target-arrival.ts";
import type { JSX } from "../../types/solid-elements.js";
import { MODEL_SETTINGS_TARGET_IDS } from "../config/route-data.ts";
import "../../styles/model-providers.css";
import { ModelDialog } from "../model-setup/model-dialog.tsx";
import type { ModelProviderRowMessage } from "./config-mutation.ts";
import { DefaultModels } from "./default-models-view.tsx";
import { HowToStart } from "./how-to-start.tsx";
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

export function AddProvider(
  props: Pick<
    ModelProvidersViewProps,
    | "addProviderOpen"
    | "busy"
    | "unconfiguredProviders"
    | "addProviderProfileId"
    | "authStatus"
    | "addProviderId"
    | "addProviderKey"
    | "addStartChat"
    | "credentialAgentLabel"
    | "onAddProviderToggle"
    | "onAddProviderKeyChange"
    | "messages"
    | "onAddProvider"
    | "onRetryAddedKey"
    | "modelRequired"
    | "onAddStartChat"
    | "canViewProfiles"
    | "canMutate"
    | "configBusy"
    | "connected"
  > & { onNewFirstKey?: () => void },
) {
  let keyInput: HTMLInputElement | undefined;
  let retryButton: HTMLButtonElement | undefined;
  const displayLabel = useProviderDisplayLabel();
  const busy = () => Boolean(props.busy.add);
  const close = () => {
    if (!busy()) {
      props.onAddProviderToggle();
    }
  };
  const disabled = () => configMutationDisabled(props) || busy();
  const replacement = createKeyReplacement(
    props,
    () =>
      props.addProviderOpen && !props.addStartChat && !props.onRetryAddedKey
        ? props.addProviderId
        : "",
    () => props.addProviderProfileId,
  );
  const provider = () =>
    props.unconfiguredProviders.find((entry) => entry.id === props.addProviderId);
  const description = () => {
    const label = replacement.label();
    const shared = replacement.shared();
    const agent = props.credentialAgentLabel;
    if (
      props.addStartChat ||
      props.onRetryAddedKey ||
      replacement.needsChoice() ||
      shared === undefined
    ) {
      return label ?? t("modelProviders.credentials.label", { agent });
    }
    const scope = shared
      ? t("modelProviders.apiKey.shared")
      : t("modelProviders.apiKey.agentOnly", { agent });
    return label ? `${label} · ${scope}` : scope;
  };
  return (
    <Show when={props.addProviderOpen}>
      <ModelDialog
        label={t(
          props.addProviderProfileId
            ? "modelProviders.apiKey.replaceNamed"
            : "modelProviders.add.title",
        )}
        initialFocus={() => (props.onRetryAddedKey ? retryButton : keyInput) ?? null}
        onBack={close}
        onCancel={(event: Event) => {
          event.preventDefault();
          close();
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
              <Show
                when={props.modelRequired && !props.addProviderProfileId && !props.addStartChat}
              >
                <p>
                  {t(
                    props.onRetryAddedKey
                      ? "modelSetup.discovery.useForAgent"
                      : "modelProviders.catalog.firstKey",
                  )}
                </p>
              </Show>
            </div>
          </div>
          <div class="oc-dialog__body model-setup-wizard__body">
            <Show when={!props.addStartChat && !props.onRetryAddedKey}>
              {replacement.picker(disabled())}
              <ApiKeyInput
                value={props.addProviderKey}
                disabled={disabled()}
                labelOnly
                inputRef={(element) => {
                  keyInput = element;
                }}
                onInput={props.onAddProviderKeyChange}
              />
            </Show>
            {renderMutationMessage(props.messages.add)}
          </div>
          <openclaw-modal-actions class="oc-dialog__footer model-setup-wizard__footer">
            <button class="btn" disabled={busy()} onClick={() => props.onAddProviderToggle()}>
              {t(props.addStartChat || props.onRetryAddedKey ? "common.close" : "common.cancel")}
            </button>
            <Show
              when={props.addStartChat}
              fallback={
                <button
                  ref={(button) => {
                    retryButton = button;
                  }}
                  class="btn primary"
                  disabled={
                    disabled() ||
                    (!props.onRetryAddedKey &&
                      (replacement.needsChoice() ||
                        !props.addProviderId ||
                        !props.addProviderKey.trim()))
                  }
                  onClick={() => {
                    if (props.onRetryAddedKey) {
                      void props.onRetryAddedKey(props.modelRequired);
                    } else if (
                      props.modelRequired &&
                      !replacement.hasTarget() &&
                      props.onNewFirstKey
                    ) {
                      props.onNewFirstKey();
                    } else {
                      props.onAddProvider(props.modelRequired, replacement.profileId());
                    }
                  }}
                >
                  {props.busy["check:add"] || (busy() && props.onRetryAddedKey)
                    ? t("modelProviders.apiKey.checking")
                    : busy()
                      ? t("modelProviders.saving")
                      : props.onRetryAddedKey
                        ? t("modelProviders.probe.test")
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
      </ModelDialog>
    </Show>
  );
}

export function ProviderInventoryError(
  props: Pick<ModelProvidersViewProps, "error" | "refreshing" | "onRefresh"> & {
    retryLabel?: string;
  },
) {
  return (
    <Show when={props.error}>
      {(error) => (
        <SettingsGroup>
          {renderProviderNoticeRow(t("modelProviders.configUnavailable"), error())}
          <button
            type="button"
            class="btn btn--sm"
            aria-label={props.retryLabel}
            disabled={props.refreshing}
            onClick={() => props.onRefresh()}
          >
            {t("common.retry")}
          </button>
        </SettingsGroup>
      )}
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

export function ModelProviders(props: ModelProvidersViewProps) {
  const providerSetUp = () => props.cards.some(isProviderUsable);
  const first = createMemo<boolean | undefined>((previous) =>
    props.providerDetailsReady === false || props.loading ? previous : !providerSetUp(),
  );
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
  const defaultsBelow = () => settingUp() && !savedDefaults();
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
  // A link to one provider or AI already found on this Gateway skips the question. Once asked, it
  // stays until a model is selected: a saved sign-in whose first reply failed is not a finished
  // setup, also after a reload.
  const canStartFree = () =>
    props.freeProvider !== undefined && !props.providerQuery && props.modelRequired;
  const unfinished = () =>
    first() === true ||
    (first() === false &&
      props.firstRunSetup !== undefined &&
      props.cards.every(
        (card) =>
          card.id === props.freeProvider?.id ||
          !isProviderUsable(card) ||
          providerSignInRejected(card),
      ));
  const needsStart = createMemo<boolean>(
    (asked) =>
      canStartFree() && (asked === true || (props.aiAlreadyFound === false && unfinished())),
  );
  // Asking before the search ends could send someone away from AI they already have.
  const findingAi = () =>
    canStartFree() && !needsStart() && props.aiAlreadyFound === undefined && unfinished();
  const settingUp = () => first() === true || needsStart();
  const canAskHowToStart = () => needsStart() && !props.error;
  const connectDisabled = () =>
    configMutationDisabled(props) ||
    props.loginBusy ||
    props.addProviderOpen ||
    props.firstRunUnresolved === true;
  const howToStart = () => (
    <HowToStart
      freeProvider={props.freeProvider?.label ?? ""}
      freeDisabled={connectDisabled()}
      discoverDisabled={props.discoverDisabled || !props.canMutate}
      onAnswer={(answer) => props.onBrowseProviders(answer)}
      onStartFree={() => props.onStartFree?.()}
      onDiscover={() => props.onBrowseProviders("local")}
    />
  );
  const startOptions = () => (
    <>
      <Show when={findingAi()}>
        <div class="model-providers__loading">
          <SettingsLoadingSkeleton rows={2} />
        </div>
      </Show>
      <Show when={canAskHowToStart()}>{howToStart()}</Show>
    </>
  );
  const providerDetails = () => (
    <>
      <Show when={props.loading && first() === false}>
        <SettingsLoadingSkeleton rows={2} />
      </Show>
      <Show when={!props.loading}>
        <div id={MODEL_SETTINGS_TARGET_IDS.providers}>
          <ProviderAccess {...props} />
        </div>
      </Show>
      {props.installedAgents}
      {props.modelPull}
      <Show when={hasDefaults() && defaultsBelow()}>{defaults()}</Show>
    </>
  );
  return (
    <>
      <SettingsPage carapace>
        {props.accountRecovery}
        {props.firstRunSetup?.summary}
        <Show when={signedInNoModels()}>
          <InlineAlert tone="warning" role="status" data-model-readiness="no-models">
            {t("modelProviders.readiness.signedInNoModels")}
          </InlineAlert>
        </Show>
        <Show when={hasDefaults() && (savedDefaults() || (first() === false && !needsStart()))}>
          {defaults()}
        </Show>
        <Show
          when={first() !== undefined}
          fallback={
            <div class="model-providers__loading">
              <SettingsLoadingSkeleton rows={2} />
            </div>
          }
        >
          {props.firstRunSetup?.resultsBelow
            ? [providerDetails(), startOptions()]
            : [startOptions(), providerDetails()]}
          {props.providerUsageStalled ? (
            <InlineAlert tone="warning" role="status">
              {t("usage.providerUsage.stalled")}
            </InlineAlert>
          ) : undefined}
        </Show>
      </SettingsPage>
    </>
  );
}

function ProviderAccess(props: ModelProvidersViewProps) {
  const targetId = createSettingsTargetId();
  const routeQuery = createMemo(() => props.providerQuery ?? "");
  const [search, setSearch] = createSignal(() => routeQuery());
  const query = () => search().trim().toLocaleLowerCase().normalize("NFC");
  const matchingCards = createMemo(() =>
    props.cards.filter((card) =>
      [card.id, card.displayName, ...card.credentialProviderIds].some((value) =>
        value.toLocaleLowerCase().normalize("NFC").includes(query()),
      ),
    ),
  );
  const filterable = createMemo<boolean>(
    (shown) => shown === true || props.cards.length > 6 || Boolean(search()),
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
          <button
            type="button"
            class="btn btn--sm primary"
            data-models-add-provider
            disabled={props.discoverDisabled}
            onClick={() => props.onDiscover()}
          >
            {t(
              props.canViewProfiles
                ? "modelProviders.catalog.add"
                : "modelProviders.catalog.browse",
            )}
          </button>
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
      <Show
        when={
          props.cards.length > 0 ||
          props.error ||
          props.providerUsageFailed ||
          props.providerUsageStalled
        }
      >
        <div class="model-providers__provider-list">
          <ProviderInventoryError {...props} />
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
      </Show>
    </SettingsSection>
  );
}

export function renderModelProvidersPageShell(props: {
  firstRun?: boolean;
  body: JSX.Element;
  login: JSX.Element;
  loginMessage?: ModelProviderRowMessage;
}): JSX.Element {
  return (
    <ShellLayoutBoundary traits={{ settingsPage: true, modelProvidersFirstRun: props.firstRun }}>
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
