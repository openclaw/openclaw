import { createDeferred } from "@solidjs/signals";
import { createMemo, createSignal, Errored, For, isPending, Loading, Show } from "solid-js";
import "../../styles/plugins.css";
import "../../styles/hub-tabs.css";
import { providerDisplayLabel } from "../../components/provider-icon-data.ts";
import { CatalogDiscoverySearch } from "../../components/solid/catalog-discovery.tsx";
import { IconButton } from "../../components/solid/icon-button.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { SettingsEmpty } from "../../components/solid/settings-ui.tsx";
import { Tabs } from "../../components/solid/tabs.tsx";
import { formatUiExternalText } from "../../lib/format-error.ts";
import { canonicalModelAuthProviderId } from "../../lib/model-auth.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { createPendingFocus } from "../../lib/reactive/pending-focus.ts";
import { ModelProviderIcon } from "../../lib/reactive/provider-presentation.tsx";
import { candidateStatus, visibleModelCandidates } from "../model-setup/candidate-models.tsx";
import { ConfiguredUtilityModel } from "../model-setup/configured-model.tsx";
import { ModelDialog } from "../model-setup/model-dialog.tsx";
import { renderProviderIcon } from "../model-setup/model-setup-icon-loader.tsx";
import { formatModelSetupError } from "../model-setup/model-setup-task-result.ts";
import { listModelSetupPrepareOptions } from "../model-setup/prepare-options.ts";
import { manualProviderName } from "../model-setup/provider-picker.tsx";
import type { ModelSetupViewProps } from "../model-setup/view-types.ts";
import { ActivationNotices, ManualModelProvider } from "../model-setup/view.tsx";
import type { HowToStartAnswer } from "./how-to-start.tsx";
import { directEntry, filterLoginProviders, type LoginProvider } from "./login-providers.ts";
import {
  isLocalProviderCategory,
  localAccountProviders,
  matchesProviderSearch,
} from "./provider-catalog-options.ts";
import type { ModelProvidersViewProps } from "./view-types.ts";
import { ProviderInventoryError } from "./view.tsx";

type CatalogEntry = {
  id: string;
  label: string;
  hint?: string;
  brandId?: string;
  action: string;
  featured?: boolean;
  select: (trigger: HTMLButtonElement) => void;
  disabled: boolean;
  icon?: string;
  authChoice?: string;
  prepareChoice?: string;
  candidateKind?: string;
  saved?: { status: string; detail: string };
  custom?: boolean;
  absent?: boolean;
};

function optionLabel(entry: CatalogEntry): string {
  if (entry.custom) {
    return entry.label;
  }
  const brand =
    entry.brandId && !entry.id.startsWith("account:")
      ? providerDisplayLabel(entry.brandId)
      : undefined;
  return brand && brand !== entry.label ? `${brand} · ${entry.label}` : entry.label;
}

export function ProviderCatalog(props: {
  providers: LoginProvider[];
  disabled: boolean;
  providerQuery?: string;
  searchRef: (element: HTMLInputElement) => void;
  onConnect: (provider: LoginProvider, trigger: HTMLButtonElement) => void;
  connected?: ReadonlySet<string>;
  method?: HowToStartAnswer | "local";
  inventory: Pick<
    ModelProvidersViewProps,
    | "error"
    | "refreshing"
    | "onRefresh"
    | "modelRequired"
    | "authStatus"
    | "canViewProfiles"
    | "cards"
  >;
  onBack?: () => void;
  agentLabel: string;
  onClose: () => void;
  setup: ModelSetupViewProps | undefined;
  retrySetup?: () => void;
  active: boolean;
}) {
  let catalogElement: HTMLDivElement | undefined;
  let searchInput: HTMLInputElement | undefined;
  let selectedTrigger: HTMLButtonElement | undefined;
  let selectedId: string | undefined;
  let manualInput: HTMLInputElement | undefined;
  let manualElement: HTMLDivElement | undefined;
  const routeQuery = createMemo(() => props.providerQuery ?? "");
  const [query, setQuery] = createSignal(() => routeQuery());
  const [localOnly, setLocalOnly] = createSignal(() => props.method === "local");
  const accountsOnly = () =>
    !localOnly() && (props.method === "subscription" || props.method === "api-key");
  const result = () => (props.setup?.page.phase === "ready" ? props.setup.page.result : undefined);
  const refreshDisabled = () => {
    const setup = props.setup;
    return (
      props.disabled ||
      (setup
        ? setup.actionsDisabled ||
          setup.detecting === true ||
          !setup.canAdmin ||
          setup.gatewayTooOld
        : !props.retrySetup)
    );
  };
  const detectionIdentity = createMemo(() => props.setup?.detectionIdentity());
  const detection: () => null = createDeferred(
    () =>
      detectionIdentity()?.completion.then((outcome) => {
        if (outcome && "error" in outcome) {
          throw outcome.error;
        }
        return null;
      }) ?? null,
  );
  const entries = createMemo<CatalogEntry[]>(() => {
    const setup = props.setup;
    const disabled =
      props.disabled || setup?.actionsDisabled === true || setup?.activationUnresolved === true;
    const accounts = localOnly()
      ? localAccountProviders(props.providers)
      : accountsOnly()
        ? props.providers.filter((provider) =>
            props.method === "api-key"
              ? provider.apiKeyProviders.length > 0 ||
                provider.choices.some((choice) => choice.kind === "secret")
              : provider.choices.some((choice) => choice.kind !== "secret"),
          )
        : props.providers;
    const matchingAccounts = filterLoginProviders(accounts, query());
    const detected = result();
    const combinedKeys = new Set<string>();
    const rows: CatalogEntry[] = matchingAccounts.map((provider) => {
      const entry =
        props.inventory.modelRequired && detected && provider.apiKeyProviders.length
          ? directEntry(provider, props.inventory.authStatus, props.inventory.cards)
          : null;
      const manual =
        entry && "apiKeyProvider" in entry
          ? detected?.manualProviders.find(
              (option) =>
                option.id === entry.apiKeyProvider &&
                option.modelTarget !== "utility" &&
                !setup?.credentialChoices?.includes(option.id),
            )
          : undefined;
      if (manual) {
        combinedKeys.add(manual.id);
      }
      return {
        id: `account:${provider.id}`,
        label: provider.label,
        brandId: provider.id,
        hint: [
          ...(provider.authProviders.some((id) =>
            props.connected?.has(canonicalModelAuthProviderId(id)),
          )
            ? [t("modelProviders.catalog.connected")]
            : []),
          ...provider.choices.map((choice) =>
            choice.kind === "secret" && choice.requiresSetup
              ? t("modelProviders.status.apiKey")
              : choice.label,
          ),
          ...(provider.apiKeyProviders.length ? [t("modelProviders.status.apiKey")] : []),
        ].join(" · "),
        action: t(
          !provider.choices.length && provider.apiKeyProviders.length === 1
            ? props.inventory.modelRequired
              ? "modelSetup.candidates.testAndUse"
              : "modelProviders.catalog.saveKey"
            : "modelProviders.catalog.connect",
        ),
        featured: provider.featured,
        disabled,
        select: (trigger) =>
          manual && setup
            ? setup.onManualProviderChange(manual.id)
            : props.onConnect(provider, trigger),
      };
    });
    if (!setup || !detected || accountsOnly()) {
      return rows;
    }
    const include = (entry: {
      id: string;
      label: string;
      brandId?: string;
      hint?: string;
      groupLabel?: string;
    }) =>
      (!localOnly() || isLocalProviderCategory(entry.brandId)) &&
      matchesProviderSearch(query(), entry);
    for (const option of detected.authOptions ?? []) {
      if (option.free || setup.credentialChoices?.includes(option.id) || !include(option)) {
        continue;
      }
      rows.push({
        ...option,
        id: `auth:${option.id}`,
        authChoice: option.id,
        custom: option.kind === "custom",
        action:
          option.actionLabel ??
          t(
            option.kind === "install"
              ? "modelSetup.signIn.install"
              : option.kind === "custom"
                ? "modelSetup.signIn.custom"
                : "modelSetup.signIn.verify",
          ),
        disabled,
        select: () => setup.onStartAuth(option),
      });
    }
    for (const option of listModelSetupPrepareOptions(detected)) {
      if (!setup.canPrepare || !include(option)) {
        continue;
      }
      rows.push({
        ...option,
        id: `prepare:${option.id}`,
        prepareChoice: option.id,
        action: option.actionLabel ?? option.label,
        disabled: disabled || setup.detecting === true,
        select: () => setup.onStartPrepare(option),
      });
    }
    for (const option of detected.manualProviders) {
      if (
        setup.credentialChoices?.includes(option.id) ||
        !include(option) ||
        combinedKeys.has(option.id)
      ) {
        continue;
      }
      rows.push({
        ...option,
        id: `manual:${option.id}`,
        hint: option.hint ?? t("modelProviders.status.apiKey"),
        action: t(
          option.modelTarget === "utility"
            ? detected.configuredModel
              ? "modelSetup.utility.useUtility"
              : "modelSetup.utility.useSetup"
            : "modelSetup.candidates.testAndUse",
        ),
        disabled,
        select: () => setup.onManualProviderChange(option.id),
      });
    }
    for (const candidate of visibleModelCandidates(detected)) {
      if (!include({ ...candidate, id: candidate.kind, hint: candidate.modelRef })) {
        continue;
      }
      rows.push({
        ...candidate,
        id: `candidate:${candidate.kind}:${candidate.modelRef}`,
        candidateKind: candidate.kind,
        saved: candidate.kind.startsWith("saved-auth:")
          ? { status: candidateStatus(candidate), detail: formatUiExternalText(candidate.detail) }
          : undefined,
        hint: candidate.modelRef,
        action: t(
          candidate.modelTarget === "utility"
            ? detected.configuredModel
              ? "modelSetup.utility.useUtility"
              : "modelSetup.utility.useSetup"
            : setup.embedded
              ? "modelSetup.discovery.useForAgent"
              : "modelSetup.candidates.testAndUse",
        ),
        disabled: disabled || setup.detecting === true,
        select: () => setup.onActivateCandidate(candidate),
      });
    }
    return rows;
  });
  const groups = createMemo(
    (
      previous: { filter: string; popular: CatalogEntry[]; remaining: CatalogEntry[] } | undefined,
    ) => {
      const rows = entries();
      const filter = JSON.stringify([query(), localOnly()]);
      const retain = previous?.filter === filter ? previous : undefined;
      const available = new Map(rows.map((entry) => [entry.id, entry]));
      const promoted: CatalogEntry[] = [];
      const remaining: CatalogEntry[] = [];
      const keep = (group: CatalogEntry[], previousGroup: CatalogEntry[] | undefined) => {
        for (const old of previousGroup ?? []) {
          const entry = available.get(old.id);
          if (entry) {
            group.push(entry);
            available.delete(entry.id);
          } else {
            group.push({ ...old, disabled: true, absent: true, select: () => {} });
          }
        }
      };
      keep(promoted, retain?.popular);
      keep(remaining, retain?.remaining);
      const add = (group: CatalogEntry[], entry: CatalogEntry) => {
        const vacancy = group.findIndex((item) => item.absent);
        if (vacancy === -1) {
          group.push(entry);
        } else {
          group[vacancy] = entry;
        }
        available.delete(entry.id);
      };
      if (!query().trim() && !localOnly()) {
        const accounts = rows.filter((row) => row.id.startsWith("account:"));
        const preferred = [
          ["account:openai"],
          ["account:anthropic"],
          ["account:google", "account:gemini"],
          ["account:openrouter"],
          ["account:github-copilot", "account:copilot"],
          ["account:xai"],
          ["account:deepseek"],
        ];
        for (const entry of [
          ...preferred.map((ids) => rows.find((row) => ids.includes(row.id))),
          ...accounts.filter((row) => row.featured),
          ...accounts,
          ...rows.filter((row) => row.id === "prepare:ollama" || row.featured),
          ...rows,
        ]) {
          if (promoted.length === 8 && !promoted.some((item) => item.absent)) {
            break;
          }
          if (entry && !entry.custom && available.has(entry.id)) {
            add(promoted, entry);
          }
        }
      }
      for (const entry of [...available.values()].toSorted(
        (left, right) =>
          Number(right.id.startsWith("account:")) - Number(left.id.startsWith("account:")) ||
          Number(left.custom === true) - Number(right.custom === true) ||
          optionLabel(left).localeCompare(optionLabel(right)) ||
          left.id.localeCompare(right.id),
      )) {
        add(remaining, entry);
      }
      while (remaining.at(-1)?.absent) {
        remaining.pop();
      }
      if (!remaining.length) {
        while (promoted.at(-1)?.absent) {
          promoted.pop();
        }
      }
      return { filter, popular: promoted, remaining };
    },
  );
  const popular = () => groups().popular;
  const remaining = () => groups().remaining;
  const manual = () =>
    result()?.manualProviders.find((entry) => entry.id === props.setup?.manualProviderId);
  const manualLabel = () => {
    const provider = manual();
    return provider ? manualProviderName(provider) : t("modelSetup.manual.title");
  };
  const renderEntry = (entry: () => CatalogEntry) => (
    <article
      class="plugin-catalog-card plugin-catalog-row model-provider-catalog__option"
      data-models-catalog-provider={entry().absent ? undefined : entry().id}
      aria-hidden={entry().absent ? "true" : undefined}
      style={{ visibility: entry().absent ? "hidden" : undefined }}
    >
      <div class="plugin-catalog-card__content">
        <div class="plugin-catalog-row__main">
          <span class="plugin-catalog-card__art plugin-catalog-card__art--fallback">
            {entry().id.startsWith("account:") && entry().brandId ? (
              <ModelProviderIcon provider={entry().brandId!} class="model-providers__icon" />
            ) : (
              props.setup && renderProviderIcon(props.setup, entry())
            )}
          </span>
          <div class="plugin-catalog-row__text model-provider-login__copy">
            <div class="plugin-card-title-row">
              <h3 title={optionLabel(entry())}>{optionLabel(entry())}</h3>
            </div>
            <span class="text-ellipsis">{entry().hint}</span>
          </div>
          <div class="plugin-catalog-card__action">
            <button
              type="button"
              class="btn btn--sm plugin-catalog-card__install oc-action oc-action-secondary"
              ref={(element) => {
                if (selectedId === entry().id) {
                  selectedTrigger = element;
                }
              }}
              data-auth-choice={entry().absent ? undefined : entry().authChoice}
              data-prepare-choice={entry().absent ? undefined : entry().prepareChoice}
              data-candidate-kind={entry().absent ? undefined : entry().candidateKind}
              aria-label={t("modelProviders.actionNamed", {
                action: entry().action,
                name: entry().candidateKind
                  ? (entry().hint ?? optionLabel(entry()))
                  : optionLabel(entry()),
              })}
              disabled={entry().disabled}
              onClick={(event) => {
                selectedTrigger = event.currentTarget;
                selectedId = entry().id;
                entry().select(event.currentTarget);
              }}
            >
              {entry().action}
            </button>
          </div>
        </div>
        <Show when={entry().saved}>
          {(saved) => (
            <div class="settings-row__desc">
              <span class="model-setup__chip">{saved().status}</span> {saved().detail}
            </div>
          )}
        </Show>
      </div>
    </article>
  );
  const wizardOpen = () =>
    Boolean(
      props.setup &&
      (props.setup.wizard.phase !== "idle" || props.setup.activation.phase === "success"),
    );
  createPendingFocus(
    () => ({
      visible: props.active && !wizardOpen(),
      manual: Boolean(manual()),
      choices: entries(),
      refreshing: Boolean(props.inventory.refreshing || props.setup?.detecting),
      onShown: props.setup?.onDiscoveryShown,
    }),
    {
      requested: (next, previous) => {
        if (!next.visible) {
          return false;
        }
        if (!previous?.visible || next.manual !== previous.manual) {
          return true;
        }
        if (
          selectedId &&
          previous.refreshing &&
          !next.refreshing &&
          document.activeElement === document.body
        ) {
          return true;
        }
        return undefined;
      },
      ready: (next) => {
        if (!searchInput?.isConnected) {
          return false;
        }
        if (next.manual || !selectedId) {
          return true;
        }
        const choice = next.choices.find((entry) => entry.id === selectedId);
        return choice
          ? !choice.disabled && selectedTrigger?.isConnected === true
          : !next.refreshing;
      },
      focus: (next) => {
        next.onShown?.();
        const input = next.manual
          ? manualInput
          : selectedTrigger?.isConnected && !selectedTrigger.disabled
            ? selectedTrigger
            : searchInput;
        const pane = next.manual ? manualElement : catalogElement;
        const active = input?.ownerDocument.activeElement ?? null;
        if (!pane?.contains(active) || (active === searchInput && input !== searchInput)) {
          input?.focus({ preventScroll: true });
        }
      },
    },
  );
  return (
    <>
      <div
        ref={(element) => {
          catalogElement = element;
        }}
        class="oc-dialog model-setup-wizard model-provider-catalog plugin-catalog-results--rows"
        hidden={!props.active || wizardOpen() || Boolean(manual())}
        data-models-catalog
      >
        <div class="oc-dialog__header">
          <h2 class="oc-dialog__title">
            {t(
              props.inventory.canViewProfiles
                ? "modelProviders.catalog.title"
                : "modelProviders.catalog.browse",
            )}
          </h2>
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
          <p class="oc-dialog__description">
            {!props.inventory.canViewProfiles
              ? t("modelProviders.readOnly.adminRequired")
              : accountsOnly() && props.method === "subscription"
                ? t("modelProviders.start.subscriptionDescription")
                : t("modelSetup.discovery.description", { agent: props.agentLabel })}
          </p>
          <Show when={props.inventory.canViewProfiles}>
            <IconButton
              size={28}
              icon="refresh"
              label={t("modelSetup.checkAgain")}
              tooltip={false}
              class="model-provider-catalog__refresh"
              disabled={refreshDisabled()}
              onClick={() => (props.retrySetup ?? props.setup?.onDetect)?.()}
            />
          </Show>
          <IconButton
            size={28}
            class="oc-dialog__close"
            icon="x"
            label={t("modelProviders.catalog.close")}
            tooltip={false}
            onClick={() => props.onClose()}
          />
        </div>
        <div class="oc-dialog__body model-setup-wizard__body">
          <CatalogDiscoverySearch>
            <input
              ref={(element) => {
                searchInput = element;
                props.searchRef(element);
              }}
              class="input"
              type="search"
              autofocus
              data-models-catalog-search
              autocomplete="off"
              aria-label={t("modelProviders.search")}
              placeholder={t("modelProviders.search")}
              value={query()}
              onInput={(event) => setQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && !event.isComposing) {
                  event.preventDefault();
                  props.onClose();
                }
              }}
            />
          </CatalogDiscoverySearch>
          <Show when={props.inventory.canViewProfiles}>
            <Tabs
              class={["hub-tabs", "hub-tabs--sub"]}
              ariaLabel={t("modelProviders.catalog.navigation")}
              active={localOnly() ? "local" : "all"}
              items={[
                {
                  value: "all",
                  label: t("modelProviders.catalog.allProviders"),
                  className: "hub-tab",
                },
                {
                  value: "local",
                  label: t("modelProviders.catalog.localModels"),
                  className: "hub-tab",
                },
              ]}
              onSelect={(value) => {
                setLocalOnly(value === "local");
              }}
            />
          </Show>
          <Show
            when={!props.inventory.canViewProfiles && !entries().length && !props.inventory.error}
          >
            <SettingsEmpty message={t("modelProviders.noMatches")} />
          </Show>
          <Show when={props.inventory.canViewProfiles && props.setup}>
            {(setup) => <ActivationNotices {...setup()} />}
          </Show>
          <Show when={popular().length}>
            <h3>
              {t("modelProviders.catalog.popular")} ({popular().filter((row) => !row.absent).length}
              )
            </h3>
            <div class="model-provider-catalog__popular">
              <For each={popular()} keyed={(entry) => entry.id}>
                {renderEntry}
              </For>
            </div>
          </Show>
          <Show when={remaining().length}>
            <h3>
              {t(
                localOnly()
                  ? "modelProviders.catalog.localModels"
                  : "modelProviders.catalog.allProviders",
              )}{" "}
              ({remaining().filter((row) => !row.absent).length})
            </h3>
            <div class="model-provider-catalog__remaining">
              <For each={remaining()} keyed={(entry) => entry.id}>
                {renderEntry}
              </For>
            </div>
          </Show>
          <Show when={props.inventory.canViewProfiles && props.setup}>
            {(setup) => (
              <>
                <Show when={!accountsOnly() && result()}>
                  {(detected) => <ConfiguredUtilityModel {...setup()} result={detected()} />}
                </Show>
                <Show
                  when={!setup().canAdmin || setup().gatewayTooOld}
                  fallback={
                    <Loading
                      on={detectionIdentity()}
                      fallback={<p role="status">{t("common.loading")}</p>}
                    >
                      <Errored
                        fallback={(error, reset) => (
                          <InlineAlert tone="warning" role="alert">
                            <p>{formatModelSetupError(error())}</p>
                            <button
                              type="button"
                              class="btn btn--sm"
                              onClick={() => {
                                props.setup?.onDetect();
                                reset();
                              }}
                            >
                              {t("common.retry")}
                            </button>
                          </InlineAlert>
                        )}
                      >
                        <Show when={isPending(detection)} fallback={detection()}>
                          <p role="status">{t("common.loading")}</p>
                        </Show>
                        <Show
                          when={
                            !entries().length &&
                            !props.inventory.error &&
                            setup().page.phase === "ready" &&
                            !setup().detecting
                          }
                        >
                          <SettingsEmpty message={t("modelProviders.noMatches")} />
                        </Show>
                      </Errored>
                    </Loading>
                  }
                >
                  <InlineAlert tone="warning" role="note">
                    {t(
                      setup().canAdmin
                        ? "modelSetup.access.gatewayTooOld"
                        : "modelSetup.access.adminRequired",
                    )}
                  </InlineAlert>
                </Show>
              </>
            )}
          </Show>
        </div>
        <ProviderInventoryError
          {...props.inventory}
          retryLabel={t("modelProviders.actionNamed", {
            action: t("common.retry"),
            name: t("modelProviders.accessTitle"),
          })}
        />
        <Show when={props.retrySetup}>
          {(retry) => (
            <InlineAlert tone="warning" role="alert">
              <p>{t("modelProviders.catalog.localUnavailable")}</p>
              <button
                type="button"
                class="btn btn--sm"
                aria-label={t("modelProviders.actionNamed", {
                  action: t("common.retry"),
                  name: t("modelProviders.catalog.localModels"),
                })}
                onClick={() => retry()()}
              >
                {t("common.retry")}
              </button>
            </InlineAlert>
          )}
        </Show>
      </div>
      <Show when={props.active && !wizardOpen() && Boolean(manual())}>
        <ModelDialog
          label={manualLabel()}
          initialFocus={() => manualInput ?? null}
          onBack={() => props.setup?.onManualProviderChange("")}
          onCancel={() => props.setup?.onManualProviderChange("")}
        >
          <div
            class="oc-dialog model-setup-wizard model-setup-discovery"
            ref={(element) => {
              manualElement = element;
            }}
          >
            <div class="oc-dialog__header">
              <h2 class="oc-dialog__title">{manualLabel()}</h2>
            </div>
            <div class="oc-dialog__body model-setup-wizard__body">
              <ManualModelProvider
                {...props.setup!}
                actionsDisabled={
                  props.disabled ||
                  props.setup?.actionsDisabled === true ||
                  props.setup?.activationUnresolved === true
                }
                detected={result()!}
                inputRef={(element) => {
                  manualInput = element;
                }}
              />
            </div>
          </div>
        </ModelDialog>
      </Show>
    </>
  );
}
