import { createMemo, For, Show } from "solid-js";
import { ShellLayoutBoundary } from "../../app/shell-layout-traits-solid.tsx";
import { IconButton } from "../../components/solid/icon-button.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { RefreshButton } from "../../components/solid/refresh-button.tsx";
import {
  LearnMoreLink,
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
import { MODEL_SETTINGS_TARGET_IDS } from "../config/route-data.ts";
import "../../styles/model-providers.css";
import { ModelDialog } from "../model-setup/model-dialog.tsx";
import type { ModelProviderRowMessage } from "./config-mutation.ts";
import { DefaultModels } from "./default-models-view.tsx";
import { ApiKeyInput, ProviderRow, UnconnectedProviderRow } from "./provider-row.tsx";
import { hasVerifiedProvider, isProviderUsable, renderMutationMessage } from "./view-status.tsx";
import type { ModelProvidersViewProps } from "./view-types.ts";

registerEnglishCatalog(registerSettingsEnglish);
registerRouteSubtitlesEnglish();

export function AddProvider(
  props: Pick<
    ModelProvidersViewProps,
    | "addProviderOpen"
    | "busy"
    | "unconfiguredProviders"
    | "addProviderId"
    | "addProviderKey"
    | "addStartChat"
    | "credentialAgentLabel"
    | "onAddProviderToggle"
    | "onAddProviderKeyChange"
    | "messages"
    | "onAddProvider"
    | "modelRequired"
    | "onAddStartChat"
    | "canMutate"
    | "configBusy"
    | "connected"
  >,
) {
  let keyInput: HTMLInputElement | undefined;
  const displayLabel = useProviderDisplayLabel();
  const busy = () => Boolean(props.busy.add);
  const disabled = () => !props.canMutate || props.configBusy || busy();
  const provider = () =>
    props.unconfiguredProviders.find((entry) => entry.id === props.addProviderId);
  return (
    <Show when={props.addProviderOpen}>
      <ModelDialog
        label={t("modelProviders.add.title")}
        initialFocus={() => keyInput ?? null}
        onCancel={(event: Event) => {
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
              <p>{t("modelProviders.credentials.label", { agent: props.credentialAgentLabel })}</p>
            </div>
          </div>
          <div class="oc-dialog__body model-setup-wizard__body">
            <Show when={!props.addStartChat}>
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
              {t(props.addStartChat ? "common.close" : "common.cancel")}
            </button>
            <Show
              when={props.addStartChat}
              fallback={
                <button
                  class="btn primary"
                  disabled={disabled() || !props.addProviderId || !props.addProviderKey.trim()}
                  onClick={() => props.onAddProvider(props.modelRequired)}
                >
                  {props.busy["check:add"]
                    ? t("modelProviders.apiKey.checking")
                    : busy()
                      ? t("modelProviders.saving")
                      : t("modelProviders.add.save")}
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
  const connected = createMemo(() => {
    const ids = new Set<string>();
    for (const card of props.cards.filter(isProviderUsable)) {
      for (const id of [card.id, ...card.credentialProviderIds]) {
        ids.add(canonicalModelAuthProviderId(id));
      }
    }
    return ids;
  });
  const first = createMemo<boolean | undefined>((previous) =>
    props.providerDetailsReady === false || props.loading ? previous : connected().size === 0,
  );
  const available = (model: { available?: boolean }) => model.available !== false;
  const providerSetUp = () =>
    props.cards.some((card) => isProviderUsable(card) || card.profiles.length > 0);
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
  const defaultsBelow = () => first() === true && !savedDefaults();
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
        {props.firstRunSetup}
        <Show when={signedInNoModels()}>
          <InlineAlert tone="warning" role="status" data-model-readiness="no-models">
            {t("modelProviders.readiness.signedInNoModels")}
          </InlineAlert>
        </Show>
        <Show when={hasDefaults() && (first() === false || savedDefaults())}>{defaults()}</Show>
        <Show
          when={first() !== undefined}
          fallback={
            <div class="model-providers__loading">
              <SettingsLoadingSkeleton rows={2} />
            </div>
          }
        >
          {providerDetails()}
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
  const groups = createMemo(() => {
    const ranked = props.cards.toSorted((a, b) => a.displayName.localeCompare(b.displayName));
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
            {t("modelProviders.catalog.add")}
          </button>
        </>
      }
    >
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
