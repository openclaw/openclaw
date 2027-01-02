import { createMemo, Errored, For, Loading, onSettled, Show } from "solid-js";
import type { ModelAuthStatusResult } from "../../api/types.ts";
import { providerDisplayLabel } from "../../components/provider-icon-data.ts";
import { CatalogDiscoverySearch } from "../../components/solid/catalog-discovery.tsx";
import { IconButton } from "../../components/solid/icon-button.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { ModelPicker } from "../../components/solid/model-picker.tsx";
import { buildExternalLinkRel, EXTERNAL_LINK_TARGET } from "../../lib/external-link.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { createPendingFocus } from "../../lib/reactive/pending-focus.ts";
import {
  ModelProviderIcon,
  useProviderDisplayLabel,
} from "../../lib/reactive/provider-presentation.tsx";
import { ModelDialog } from "../model-setup/model-dialog.tsx";
import { ModelSetupWizard } from "../model-setup/wizard-view-solid.tsx";
import type { ModelProviderLogin } from "./login-controller.ts";
import { hasProviderAccounts, ProviderAccountSummary } from "./profiles-view.tsx";
import { ApiKeyInput, configMutationDisabled, createKeyReplacement } from "./provider-row.tsx";
import { renderMutationMessage } from "./view-status.tsx";
import type { ModelProvidersViewProps } from "./view-types.ts";

export function ModelProviderLoginView(props: {
  controller: ModelProviderLogin;
  onClose: () => void;
}) {
  const picker = createMemo(() => props.controller.pickerView());
  const wizard = createMemo(() => props.controller.wizardViewProps);
  const choosingModel = createMemo(() => Boolean(props.controller.completionModelPicker()));
  return (
    <Show
      when={picker()}
      fallback={
        <div
          class="model-provider-login__wizard"
          onModal-cancel={(event: Event) => event.preventDefault()}
        >
          <ModelSetupWizard
            {...wizard()}
            onClose={() => {
              const { onBack, onClose } = wizard();
              if (onBack) {
                onBack();
              } else {
                onClose();
                props.onClose();
              }
            }}
            busy={props.controller.saving()}
            doneAction={props.controller.doneAction()}
            doneContent={
              choosingModel() ? (
                <CompletionModelSelection controller={props.controller} />
              ) : undefined
            }
          />
        </div>
      }
    >
      {(current) => (
        <Show when={current().inventory} keyed>
          {(inventory) => (
            <Errored
              fallback={(error) => (
                <PickerDialog
                  controller={props.controller}
                  current={current()}
                  error={formatUiError(error(), t("modelProviders.requestFailed"))}
                />
              )}
            >
              <Loading
                fallback={
                  <PickerDialog controller={props.controller} current={current()} loading />
                }
              >
                <InventoryPicker controller={props.controller} inventory={inventory} />
              </Loading>
            </Errored>
          )}
        </Show>
      )}
    </Show>
  );
}

function CompletionModelSelection(props: { controller: ModelProviderLogin }) {
  let section: HTMLDivElement | undefined;
  const picker = createMemo(() => props.controller.completionModelPicker());
  onSettled(() => {
    if (props.controller.completionPickerRequested()) {
      section?.focus({ preventScroll: true });
    }
  });
  return (
    <div
      class="field"
      tabindex={-1}
      ref={(element) => {
        section = element;
      }}
    >
      <Show when={picker()}>{(current) => <ModelPicker {...current()} />}</Show>
    </div>
  );
}

function InventoryPicker(props: {
  controller: ModelProviderLogin;
  inventory: { value: ModelAuthStatusResult | Promise<ModelAuthStatusResult | null> };
}) {
  const inventory = createMemo(() => props.inventory.value);
  const picker = createMemo(() => props.controller.pickerView(inventory()));
  return (
    <Show when={picker()}>
      {(current) => <PickerDialog controller={props.controller} current={current()} />}
    </Show>
  );
}

function PickerDialog(props: {
  controller: ModelProviderLogin;
  current: NonNullable<ReturnType<ModelProviderLogin["pickerView"]>>;
  loading?: boolean;
  error?: string;
}) {
  const current = createMemo(() => props.current);
  return (
    <ModelDialog
      initialFocus={() => current().initialFocus()}
      onDialogRef={props.controller.setDialog}
      label={current().provider?.label ?? t("modelProviders.login.title")}
      onCancel={() => current().onClose()}
      onBack={() => current().onBack()}
      onEscape={() => current().onClose()}
    >
      <div class="oc-dialog model-setup-wizard model-provider-login">
        <div class="oc-dialog__header">
          <h2 class="oc-dialog__title">
            <Show when={current().provider} fallback={t("modelProviders.login.title")}>
              {(provider) => (
                <>
                  <ModelProviderIcon provider={provider().id} class="model-providers__icon" />{" "}
                  {provider().label}
                </>
              )}
            </Show>
          </h2>
          <IconButton
            size={28}
            class="oc-dialog__close"
            icon="x"
            label={t("common.close")}
            tooltip={false}
            onClick={() => current().onClose()}
          />
          <div class="oc-dialog__description">
            <p>{current().description}</p>
            <Show when={current().provider && !props.loading && !props.error}>
              <p>
                <a
                  class="learn-more-link"
                  href={current().docsUrl}
                  target={EXTERNAL_LINK_TARGET}
                  rel={buildExternalLinkRel()}
                >
                  {t("modelProviders.login.compareMethods")}
                </a>
              </p>
            </Show>
          </div>
        </div>
        <div class="oc-dialog__body model-setup-wizard__body">
          <Show when={props.loading}>
            <div role="status">{t("common.loading")}</div>
          </Show>
          <Show when={props.error}>
            <InlineAlert tone="danger" role="alert">
              {props.error}
            </InlineAlert>
          </Show>
          <Show when={!props.loading && !props.error}>
            <Show
              when={current().provider}
              fallback={
                <>
                  <CatalogDiscoverySearch>
                    <input
                      class="input"
                      type="search"
                      data-models-login-search
                      autofocus
                      autocomplete="off"
                      aria-label={t("modelProviders.search")}
                      placeholder={t("modelProviders.search")}
                      ref={props.controller.setSearchInput.bind(props.controller)}
                      value={current().query}
                      onInput={(event) => current().onQuery(event.currentTarget.value)}
                    />
                  </CatalogDiscoverySearch>
                  <ul
                    class="model-provider-login__providers"
                    aria-label={t("modelSetup.manual.provider")}
                  >
                    <For each={current().matches} keyed={(group) => group.id}>
                      {(group) => (
                        <li>
                          <LoginOption
                            provider={group().id}
                            label={group().label}
                            hint={
                              group().choices.length
                                ? [
                                    ...group().choices.map((choice) => choice.label),
                                    ...(group().apiKeyProviders.length
                                      ? [t("modelProviders.status.apiKey")]
                                      : []),
                                  ].join(" · ")
                                : undefined
                            }
                            disabled={current().disabled}
                            onClick={() => current().onProvider(group().id)}
                          />
                        </li>
                      )}
                    </For>
                  </ul>
                  <Show when={!current().matches.length}>
                    <p class="muted" role="status">
                      {t(
                        current().query.trim()
                          ? "modelProviders.noMatches"
                          : "modelProviders.login.noProviders",
                      )}
                    </p>
                  </Show>
                </>
              }
            >
              {(provider) => (
                <>
                  <Show when={current().unavailable}>
                    {(unavailable) => <p role="status">{unavailable().message}</p>}
                  </Show>
                  <Show when={!current().unavailable && hasProviderAccounts(current().accounts)}>
                    <ProviderAccountSummary
                      cards={current().accounts}
                      recovery={
                        current().recovery
                          ? {
                              authProvider: current().recovery!.authProvider,
                              disabled: current().disabled || !current().canStart,
                              onUse: (profileId) => current().onUseProfile(profileId),
                            }
                          : undefined
                      }
                    />
                  </Show>
                  <section class="model-provider-login__methods">
                    <Show when={hasProviderAccounts(current().accounts)}>
                      <h3>{t("modelProviders.login.connectAccount")}</h3>
                    </Show>
                    <div
                      data-models-login-choice
                      ref={props.controller.setMethodChoices.bind(props.controller)}
                    >
                      <For each={provider().choices} keyed={(choice) => choice.id}>
                        {(selected) => (
                          <LoginOption
                            label={selected().label}
                            hint={selected().hint || undefined}
                            card
                            disabled={current().disabled}
                            onClick={() => current().onChoice(selected())}
                          />
                        )}
                      </For>
                    </div>
                    <For
                      each={provider().apiKeyProviders}
                      keyed={(apiKeyProvider) => apiKeyProvider}
                    >
                      {(apiKeyProvider, index) => (
                        <LoginOption
                          buttonRef={(element) => {
                            if (index() === 0) {
                              props.controller.setApiKeyChoice(element);
                            }
                          }}
                          label={
                            provider().apiKeyProviders.length > 1 ||
                            provider().choices.some(
                              (other) =>
                                other.kind === "secret" && other.authProvider !== apiKeyProvider(),
                            )
                              ? t("modelProviders.login.apiKeyFor", {
                                  provider: providerDisplayLabel(apiKeyProvider()),
                                })
                              : (provider().apiKeyLabel ?? t("modelProviders.status.apiKey"))
                          }
                          hint={t("modelProviders.login.apiKeyHint")}
                          apiKey
                          card
                          disabled={current().disabled}
                          onClick={() => current().onApiKey(apiKeyProvider())}
                        />
                      )}
                    </For>
                  </section>
                </>
              )}
            </Show>
          </Show>
        </div>
        <Show when={current().provider && current().showBack}>
          <openclaw-modal-actions class="oc-dialog__footer model-setup-wizard__footer">
            <button
              class="btn model-provider-login__secondary"
              data-models-login-back
              onClick={() => current().onBack()}
            >
              {t("common.back")}
            </button>
          </openclaw-modal-actions>
        </Show>
      </div>
    </ModelDialog>
  );
}

function LoginOption(props: {
  label: string;
  hint?: string;
  provider?: string;
  apiKey?: boolean;
  card?: boolean;
  disabled: boolean;
  onClick: () => void;
  buttonRef?: (element: HTMLButtonElement) => void;
}) {
  return (
    <button
      ref={props.buttonRef}
      type="button"
      class={["btn model-provider-login__option", { "btn--ghost": !props.card }]}
      data-models-login-provider={props.provider}
      data-models-login-api-key={props.apiKey ? "" : undefined}
      disabled={props.disabled}
      onClick={() => props.onClick()}
    >
      <Show when={props.provider}>
        {(provider) => <ModelProviderIcon provider={provider()} class="model-providers__icon" />}
      </Show>
      <span class="model-provider-login__copy">
        <strong>{props.label}</strong>
        <Show when={props.hint !== undefined}>
          <span>{props.hint}</span>
        </Show>
      </span>
    </button>
  );
}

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
    | "retryProbeOnly"
    | "modelRequired"
    | "onAddStartChat"
    | "canViewProfiles"
    | "canMutate"
    | "configBusy"
    | "connected"
  > & { onNewFirstKey?: () => void },
) {
  let keyInput: HTMLInputElement | undefined;
  let primaryButton: HTMLButtonElement | undefined;
  const displayLabel = useProviderDisplayLabel();
  const busy = () => Boolean(props.busy.add);
  createPendingFocus(() => ({ success: Boolean(props.addStartChat), busy: busy() }), {
    requested: (next, previous) => (next.success && previous?.success ? undefined : next.success),
    ready: (next) => !next.busy,
    focus: () => primaryButton?.focus({ preventScroll: true }),
  });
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
        initialFocus={() =>
          (props.addStartChat || props.onRetryAddedKey ? primaryButton : keyInput) ?? null
        }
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
                when={
                  props.modelRequired &&
                  !props.addProviderProfileId &&
                  !props.addStartChat &&
                  !props.onRetryAddedKey
                }
              >
                <p>{t("modelProviders.catalog.firstKey")}</p>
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
                    primaryButton = button;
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
                        ? t(
                            props.modelRequired &&
                              !props.addProviderProfileId &&
                              !props.retryProbeOnly
                              ? "modelSetup.discovery.useForAgent"
                              : "modelProviders.probe.test",
                          )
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
                  ref={(button) => {
                    primaryButton = button;
                  }}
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
