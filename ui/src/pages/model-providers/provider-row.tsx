import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { resolveDefaultTokenProfileId } from "../../../../src/agents/auth-profiles/identity.js";
import { splitTrailingAuthProfile } from "../../../../src/agents/model-ref-profile.js";
import type { ModelsProbeResult } from "../../api/types.ts";
import { pathForMemoryTab } from "../../app-route-paths.ts";
import { providerDisplayLabel } from "../../components/provider-icon-data.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { ProviderBrandIcon } from "../../components/solid/provider-icon.tsx";
import {
  hasProviderUsageDetails,
  ProviderUsagePanel,
} from "../../components/solid/provider-usage.tsx";
import { SettingsSelect } from "../../components/solid/settings-select.tsx";
import { SettingsStatus } from "../../components/solid/settings-ui.tsx";
import { formatUiExternalText } from "../../lib/format-error.ts";
import { canonicalModelAuthProviderId } from "../../lib/model-auth.ts";
import { modelSettingFallbacks, modelSettingPrimary } from "../../lib/model-setting.ts";
import { t } from "../../lib/reactive/i18n.ts";
import {
  modelCatalogRef,
  type ModelProviderCard,
  type ModelProviderRemovalTarget,
} from "./data.ts";
import { apiKeySource, profileIdentity, ProviderProfiles } from "./profiles-view.tsx";
import {
  accountUsageMethod,
  hasIndependentUsage,
  hasSeparateAccountLimits,
  isOrganizationUsage,
  isProviderUsable,
  needsAuthAttention,
  renderMutationMessage,
  renderProviderStatus,
  isChatOnlyProbeFailure,
  isChatProbeFailureStatus,
  probeStatus,
  probeStatusLabel,
} from "./view-status.tsx";
import type { ModelProvidersViewProps } from "./view-types.ts";

type ProviderRowProps = ModelProvidersViewProps & { card: ModelProviderCard };

export function configMutationDisabled(state: ModelProvidersViewProps): boolean {
  return !state.canMutate || state.configBusy;
}

function modelsText(card: ModelProviderCard): string | null {
  if (card.modelCount === 0) {
    return null;
  }
  if (card.unknownModelCount === card.modelCount) {
    return card.modelCount === 1
      ? t("modelProviders.modelAvailabilityUnknown")
      : t("modelProviders.modelsAvailabilityUnknown", { count: String(card.modelCount) });
  }
  if (card.unknownModelCount > 0) {
    return t("modelProviders.modelsAvailabilityPartial", {
      count: String(card.modelCount),
      available: String(card.availableModelCount),
      unknown: String(card.unknownModelCount),
    });
  }
  if (card.availableModelCount < card.modelCount) {
    return card.modelCount === 1
      ? t("modelProviders.modelsAvailableOne", { available: String(card.availableModelCount) })
      : t("modelProviders.modelsAvailable", {
          available: String(card.availableModelCount),
          count: String(card.modelCount),
        });
  }
  return card.modelCount === 1
    ? t("modelProviders.modelOne")
    : t("modelProviders.models", { count: String(card.modelCount) });
}

function keySource(card: ModelProviderCard): string | undefined {
  if (card.apiKey?.source === "config") {
    return t("modelProviders.credentials.keyFromConfig");
  }
  if (card.apiKey?.source !== "env") {
    return undefined;
  }
  return card.apiKey.envVar
    ? t("modelProviders.credentials.keyFromEnvNamed", { name: card.apiKey.envVar })
    : t("modelProviders.credentials.keyFromEnv");
}

function hasKeyRow(card: ModelProviderCard, showProfiles: boolean): boolean {
  const savedKeys = card.profiles.filter((profile) => profile.type === "api_key").length;
  const sourceKeys = keySource(card) === undefined ? 0 : 1;
  return savedKeys + sourceKeys === 1 && (sourceKeys === 1 || showProfiles);
}

function CredentialRow(props: { title: string; detail?: string; action?: JSX.Element }) {
  return (
    <div class="model-providers__profile model-providers__credentials" data-settings-info>
      <div class="model-providers__profile-copy">
        <strong>{props.title}</strong>
        <Show when={props.detail}>
          <span>{props.detail}</span>
        </Show>
      </div>
      <span class="model-providers__profile-actions">{props.action}</span>
    </div>
  );
}

function hiddenCredentialSummary(card: ModelProviderCard): string | undefined {
  const count = (type: ModelProviderCard["profiles"][number]["type"]) =>
    card.profiles.filter((profile) => profile.type === type).length;
  const parts = [];
  if (count("oauth") > 0) {
    parts.push(t("modelProviders.credentials.oauth", { count: String(count("oauth")) }));
  }
  if (count("token") > 0) {
    parts.push(t("modelProviders.credentials.tokenProfiles", { count: String(count("token")) }));
  }
  if (count("api_key") > 0 && apiKeySource(card) === undefined) {
    parts.push(t("modelProviders.credentials.profileKey", { count: String(count("api_key")) }));
  }
  if (parts.length > 0) {
    return parts.join(" · ");
  }
  if (apiKeySource(card) !== undefined) {
    return undefined;
  }
  return t(
    isProviderUsable(card)
      ? "modelProviders.row.managedOutside"
      : "modelProviders.credentials.none",
  );
}

function ProviderCredentials(props: ProviderRowProps) {
  const showProfiles = () => props.card.profiles.length > 0 && props.canViewProfiles;
  const keyAction = () =>
    hasKeyRow(props.card, showProfiles()) ? <KeyButton {...props} replace /> : undefined;
  return (
    <section class="provider-row__accounts" aria-label={t("modelProviders.row.accounts")}>
      <Show
        when={showProfiles()}
        fallback={
          <Show when={hiddenCredentialSummary(props.card)}>
            {(summary) => <CredentialRow title={summary()} />}
          </Show>
        }
      >
        <ProviderProfiles
          {...props}
          canMutate={props.canMutate && !props.configBusy}
          keyAction={keySource(props.card) === undefined ? keyAction : undefined}
        />
      </Show>
      <Show when={keySource(props.card)}>
        {(source) => (
          <CredentialRow
            title={t("modelProviders.apiKey.label")}
            detail={source()}
            action={keyAction()}
          />
        )}
      </Show>
    </section>
  );
}

function renderEmbeddingCheckHint(agentLabel: string, basePath: string) {
  return (
    <small class="model-providers__probe-note">
      {t("modelProviders.probe.embeddingHint", { agent: agentLabel })}{" "}
      <a href={pathForMemoryTab("overview", basePath)} data-app-route="">
        {t("modelProviders.probe.embeddingLink")}
      </a>
    </small>
  );
}

function renderProbeResult(
  result: ModelsProbeResult | undefined,
  agentLabel: string,
  basePath: string,
) {
  if (!result) {
    return undefined;
  }
  const summary = probeStatus(result);
  const chatOnlyFailure = isChatOnlyProbeFailure(result);
  return (
    <div class="model-providers__probe" role="status">
      {summary && (
        <div class="model-providers__probe-summary">
          <SettingsStatus {...summary} />
        </div>
      )}
      <For each={result.results}>
        {(target) => {
          const chatFailure = () =>
            target.check === "chat" && isChatProbeFailureStatus(target.status);
          return (
            <div class="model-providers__probe-target">
              <span>{target.label}</span>
              <span>
                {probeStatusLabel(target.status, chatFailure())}
                {target.latencyMs !== undefined
                  ? ` · ${t("modelProviders.probe.latency", { ms: String(target.latencyMs) })}`
                  : ""}
              </span>
              {target.error ? <small>{formatUiExternalText(target.error)}</small> : undefined}
              {!chatOnlyFailure && chatFailure()
                ? renderEmbeddingCheckHint(agentLabel, basePath)
                : undefined}
            </div>
          );
        }}
      </For>
      {chatOnlyFailure ? renderEmbeddingCheckHint(agentLabel, basePath) : undefined}
    </div>
  );
}

export function createKeyReplacement(
  props: ModelProvidersViewProps,
  provider: () => string,
  target?: () => string | undefined,
) {
  const keys = createMemo(() => {
    const id = normalizeProviderId(provider());
    if (!id || !props.canViewProfiles) {
      return [];
    }
    const owner = props.authStatus?.providers.find(
      (entry) => normalizeProviderId(entry.provider) === id,
    );
    const profiles = owner?.profiles.filter((profile) => profile.type === "api_key") ?? [];
    const defaultId = resolveDefaultTokenProfileId(id);
    const saved = profiles.map((profile) => ({
      value:
        profile.configuredForProvider && profile.profileId === defaultId
          ? "config"
          : profile.profileId,
      label: profileIdentity(profile, profiles),
      profileId: profile.profileId,
      configured: profile.configuredForProvider,
      shared: profile.configuredForProvider || profile.shared === true,
      named: Boolean(profile.displayName || profile.email || profiles.length > 1),
    }));
    if (owner?.apiKey?.source !== "config") {
      return saved;
    }
    const shared = saved.find((key) => key.profileId === defaultId);
    return [
      ...saved,
      {
        value: "config",
        label: shared
          ? t("modelProviders.apiKey.configAndAccount", { account: shared.label })
          : t("modelProviders.credentials.configKey"),
        profileId: undefined,
        configured: true,
        shared: true,
        named: false,
      },
    ];
  });
  const [choice, setChoice] = createSignal<string | undefined>((previous) =>
    provider() ? (previous ?? (keys().length === 1 ? keys()[0]!.value : undefined)) : undefined,
  );
  const selected = createMemo(() => {
    const profileId = target?.();
    return keys().find((key) => (profileId ? key.profileId === profileId : key.value === choice()));
  });
  const needsChoice = () =>
    !selected() && (target?.() !== undefined || keys().length > 1 || choice() !== undefined);
  return {
    profileId: () => (selected()?.configured ? undefined : selected()?.profileId),
    needsChoice,
    shared: () => {
      const key = selected();
      if (key) {
        return key.shared;
      }
      const providers = props.authStatus?.sharedApiKeyProviders;
      return providers === "all" || providers?.includes(normalizeProviderId(provider()));
    },
    label: () => {
      const key = selected();
      if (!key) {
        return undefined;
      }
      return key.named || target?.()
        ? t("modelProviders.apiKey.replaceFor", { account: key.label })
        : t("modelProviders.apiKey.replaceNamed");
    },
    picker: (disabled: boolean) => (
      <Show when={!target?.() && (keys().length > 1 || needsChoice())}>
        <SettingsSelect
          aria-label={t("modelProviders.apiKey.replaceNamed")}
          disabled={disabled}
          value={selected()?.value ?? ""}
          options={[
            { value: "", label: t("modelProviders.login.chooseAccount"), disabled: true },
            ...keys(),
          ]}
          onChange={(event) => setChoice(event.currentTarget.value)}
        />
      </Show>
    ),
  };
}

export function ApiKeyInput(props: {
  value: string;
  disabled: boolean;
  onInput: (value: string) => void;
  replace?: boolean;
  labelHidden?: boolean;
  inputRef?: (element: HTMLInputElement) => void;
  labelOnly?: boolean;
}) {
  return (
    <label class="field">
      <span class={{ "settings-control__sr-label": props.labelHidden }}>
        {t("modelProviders.apiKey.label")}
      </span>
      <input
        ref={(element) => props.inputRef?.(element)}
        type="password"
        autocomplete="off"
        placeholder={
          props.labelOnly
            ? undefined
            : t(
                props.replace
                  ? "modelProviders.apiKey.replacePlaceholder"
                  : "modelProviders.apiKey.placeholder",
              )
        }
        value={props.value}
        disabled={props.disabled}
        onInput={(event) => props.onInput(event.currentTarget.value)}
      />
    </label>
  );
}

function keyEditorOpen(props: ProviderRowProps): boolean {
  return props.keyEditorProvider === props.card.id;
}

function KeyButton(props: ProviderRowProps & { replace?: boolean }) {
  const authModeBlocked = () =>
    Boolean(props.card.configAuthMode && props.card.configAuthMode !== "api-key");
  return (
    <Show when={props.card.apiKeySupported !== false && !keyEditorOpen(props)}>
      <button
        class="btn btn--sm"
        disabled={
          Boolean(props.busy[`key:${props.card.id}`]) ||
          configMutationDisabled(props) ||
          authModeBlocked()
        }
        title={
          authModeBlocked()
            ? t("modelProviders.apiKey.authModeBlocked", { mode: props.card.configAuthMode ?? "" })
            : (props.mutationBlockedReason ?? "")
        }
        aria-label={t("modelProviders.actionNamed", {
          action: t(
            props.replace ? "modelProviders.apiKey.replaceNamed" : "modelProviders.apiKey.set",
          ),
          name: providerName(props.card),
        })}
        onClick={() => props.onOpenKeyEditor(props.card.id)}
      >
        {t(props.replace ? "modelProviders.apiKey.replace" : "modelProviders.apiKey.set")}
      </button>
    </Show>
  );
}

function KeyForm(props: ProviderRowProps & { onCancel?: () => void }) {
  const busy = () => Boolean(props.busy[`key:${props.card.id}`]);
  const authModeBlocked = () =>
    props.card.apiKeySupported === false ||
    Boolean(props.card.configAuthMode && props.card.configAuthMode !== "api-key");
  const disabled = () => busy() || configMutationDisabled(props) || authModeBlocked();
  const provider = () => props.card.configKey ?? props.card.id;
  const replacement = createKeyReplacement(props, provider);
  let input: HTMLInputElement | undefined;
  onSettled(() => {
    input?.focus();
  });
  return (
    <div class="model-providers__inline-form">
      {replacement.picker(disabled())}
      <Show when={replacement.label()}>{(label) => <strong>{label()}</strong>}</Show>
      <ApiKeyInput
        labelHidden
        inputRef={(element) => (input = element)}
        value={props.keyDraft}
        disabled={disabled()}
        onInput={(value) => props.onKeyDraftChange(value)}
        replace={
          props.card.apiKey?.source === "config" ||
          props.card.profiles.some((profile) => profile.type === "api_key")
        }
      />
      <div class="model-providers__form-actions">
        <button
          class="btn btn--sm"
          disabled={busy()}
          onClick={() => {
            props.onCloseKeyEditor();
            props.onCancel?.();
          }}
        >
          {t("common.cancel")}
        </button>
        <button
          class="btn primary btn--sm"
          disabled={disabled() || replacement.needsChoice() || !props.keyDraft.trim()}
          onClick={() => props.onSaveKey(props.card.id, provider(), replacement.profileId())}
        >
          {props.busy[`check:key:${props.card.id}`]
            ? t("modelProviders.apiKey.checking")
            : busy()
              ? t("modelProviders.saving")
              : t("common.save")}
        </button>
      </div>
    </div>
  );
}

function KeyEditor(props: ProviderRowProps & { onCancel?: () => void }) {
  return (
    <Show when={keyEditorOpen(props)}>
      <KeyForm {...props} />
    </Show>
  );
}

function defaultModelsUsing(props: ProviderRowProps): string | undefined {
  const { primary, fallbacks, utilityModel } = props.defaultModels;
  const names = [
    primary,
    ...fallbacks,
    modelSettingPrimary(utilityModel),
    ...modelSettingFallbacks(utilityModel),
  ].flatMap((ref) => {
    const model = ref ? splitTrailingAuthProfile(ref).model : "";
    const entry = props.configuredModels.find((candidate) => modelCatalogRef(candidate) === model);
    const provider = entry?.provider ?? (model.includes("/") ? model.split("/", 1)[0] : "");
    return provider && canonicalModelAuthProviderId(provider) === props.card.id
      ? [entry?.name ?? model]
      : [];
  });
  return names.length ? [...new Set(names)].join(", ") : undefined;
}

function removalPlan(card: ModelProviderCard): {
  removeTargets: ModelProviderRemovalTarget[];
  keptSource?: string;
  configKey?: string;
} {
  const providers = new Set(card.logoutTargets.map((target) => target.provider));
  for (const profile of card.profiles) {
    if (profile.type === "api_key" && profile.logoutSupported) {
      providers.add(card.profileProviderIds[profile.profileId] ?? card.id);
    }
  }
  const references = card.configApiKeys.filter((key) => key.reference);
  const external = [
    card.apiKey?.source === "env" ? apiKeySource(card) : undefined,
    references.length
      ? t("modelProviders.remove.secretReferences", {
          keys: references.map(({ key }) => key).join(", "),
        })
      : undefined,
    card.profiles.some((profile) => profile.externallyManaged || profile.source === "external")
      ? t("modelProviders.row.managedOutside")
      : undefined,
  ]
    .filter(Boolean)
    .join("; ");
  const configKey = card.configApiKeys.find((key) => !key.reference)?.key;
  return {
    ...(configKey ? { configKey } : {}),
    removeTargets: [
      ...[...providers].map((provider) => ({ provider })),
      ...(configKey ? [{ provider: configKey, credentialType: "api_key" as const }] : []),
    ],
    ...(external ? { keptSource: external } : {}),
  };
}

function ProviderActions(props: ProviderRowProps) {
  const removal = () => removalPlan(props.card);
  const defaultModels = () => defaultModelsUsing(props);
  const removalLabel = (key: string) =>
    t("modelProviders.actionNamed", {
      action: t("modelProviders.remove.action"),
      name: props.card.configKeys.length > 1 ? key : providerName(props.card),
    });
  const connected = () => isProviderUsable(props.card) || props.card.profiles.length > 0;
  const connectName = () =>
    t(connected() ? "modelProviders.profiles.addAccount" : "modelProviders.login.action");
  const connectLabel = () =>
    t(connected() ? "modelProviders.profiles.addAccount" : "modelProviders.row.connect");
  const probeLabel = () =>
    t(
      props.busy[`probe:${props.card.id}`]
        ? "modelProviders.probe.testing"
        : "modelProviders.probe.test",
    );
  return (
    <div class="model-providers__card-actions provider-row__footer">
      <For each={props.card.configKeys}>
        {(configKey) => (
          <button
            class="btn btn--sm btn--ghost danger"
            disabled={
              configMutationDisabled(props) || Boolean(props.busy["logout:" + props.card.id])
            }
            title={props.mutationBlockedReason ?? ""}
            aria-label={removalLabel(configKey)}
            onClick={() =>
              props.onRequestLogout({
                cardId: props.card.id,
                label: providerName(props.card),
                removeConfigKey: configKey,
                defaultModels: defaultModels(),
              })
            }
          >
            {props.card.configKeys.length > 1
              ? removalLabel(configKey)
              : t("modelProviders.remove.action")}
          </button>
        )}
      </For>
      <Show when={removal().removeTargets.length > 0}>
        <button
          class="btn btn--sm btn--ghost danger provider-row__remove"
          disabled={configMutationDisabled(props) || Boolean(props.busy[`logout:${props.card.id}`])}
          title={props.mutationBlockedReason ?? ""}
          aria-label={t("modelProviders.actionNamed", {
            action: t("modelProviders.remove.accessAction"),
            name: providerName(props.card),
          })}
          onClick={() =>
            props.onRequestLogout({
              cardId: props.card.id,
              label: providerName(props.card),
              ...removal(),
              ...(defaultModels() ? { defaultModels: defaultModels() } : {}),
            })
          }
        >
          {t("modelProviders.remove.accessAction")}
        </button>
      </Show>
      <Show when={isProviderUsable(props.card)}>
        <button
          class="btn btn--sm"
          disabled={
            Boolean(props.busy[`probe:${props.card.id}`]) ||
            !props.canMutate ||
            !props.probeAvailable
          }
          title={
            !props.probeAvailable
              ? t("modelProviders.probe.unavailable")
              : (props.mutationBlockedReason ?? "")
          }
          aria-label={t("modelProviders.actionNamed", {
            action: probeLabel(),
            name: providerName(props.card),
          })}
          onClick={() =>
            props.onProbe(
              props.card.id,
              providerName(props.card),
              props.card.credentialProviderIds.length
                ? props.card.credentialProviderIds
                : [props.card.id],
            )
          }
        >
          {probeLabel()}
        </button>
      </Show>
      <Show when={props.canConnect(props.card)}>
        <button
          class="btn btn--sm"
          data-models-connect-provider={props.card.id}
          aria-label={t("modelProviders.actionNamed", {
            action: connectName(),
            name: providerName(props.card),
          })}
          disabled={configMutationDisabled(props) || props.loginBusy}
          onClick={() => props.onConnect(props.card)}
        >
          {connectLabel()}
        </button>
      </Show>
      <Show when={!hasKeyRow(props.card, props.canViewProfiles)}>
        <KeyButton {...props} />
      </Show>
    </div>
  );
}

function providerName(card: ModelProviderCard): string {
  if (card.providerName) {
    return card.providerName;
  }
  return card.displayName && card.displayName !== card.id
    ? card.displayName
    : providerDisplayLabel(card.id);
}

function needsCredentialFix(card: ModelProviderCard): boolean {
  return (
    card.catalogStatus === "auth-rejected" ||
    (needsAuthAttention(card) && card.auth?.kind !== "expiring")
  );
}

function credentialLine(card: ModelProviderCard): string | undefined {
  if (card.profiles.length === 1) {
    return profileIdentity(card.profiles[0]!, card.profiles);
  }
  if (card.profiles.length > 1) {
    return t("modelProviders.profiles.accounts", { count: String(card.profiles.length) });
  }
  return (
    apiKeySource(card) ??
    (isProviderUsable(card) ? t("modelProviders.row.managedOutside") : undefined)
  );
}

function ProviderListItem(props: {
  card: ModelProviderCard;
  class: JSX.HTMLAttributes<HTMLLIElement>["class"];
  children: JSX.Element;
}) {
  return (
    <li
      id={`providers.${props.card.id}`}
      class={["provider-row model-providers__row", props.class]}
      data-provider-id={props.card.id}
    >
      {props.children}
    </li>
  );
}

export function ProviderRow(props: ProviderRowProps & { revealOrder?: boolean }) {
  let summary: HTMLButtonElement | undefined;
  const card = () => props.card;
  const message = () => props.messages[`key:${card().id}`] ?? props.messages[card().id];
  const keyRejection = () =>
    keyEditorOpen(props) &&
    message()?.kind === "error" &&
    props.probeResults[card().id]?.status === "auth";
  const organizationUsage = () => isOrganizationUsage(card());
  const accountScoped = () => hasSeparateAccountLimits(card()) && !organizationUsage();
  const shownByAccount = createMemo(() => {
    const { id, profiles, profileProviderIds, usage } = card();
    return (
      props.canViewProfiles &&
      usage &&
      canonicalModelAuthProviderId(usage.provider) === id &&
      !organizationUsage() &&
      !usage.error &&
      !hasIndependentUsage(card()) &&
      profiles.some((profile) => {
        const { profileId } = profile;
        const owner = profileProviderIds[profileId] ?? id;
        const method = accountUsageMethod(owner, profile);
        return (
          method &&
          (method !== "usage.account" || usage.accountUsage !== false) &&
          props.accountUsage?.(method, profileId) &&
          canonicalModelAuthProviderId(owner) === id &&
          (!usage.authProfileId || usage.authProfileId === profileId)
        );
      })
    );
  });
  const limits = () =>
    !shownByAccount() &&
    (hasProviderUsageDetails(card().usage) || (accountScoped() && card().usage?.plan))
      ? card().usage
      : undefined;
  const [expanded, setExpanded] = createSignal<boolean | undefined>(
    (previous) => props.revealOrder || previous,
  );
  const startsOpen = () =>
    keyEditorOpen(props) ||
    Boolean(message()) ||
    Boolean(props.probeResults[card().id]) ||
    Boolean(props.busy[`probe:${card().id}`]) ||
    needsCredentialFix(card()) ||
    props.providerQuery === card().id;
  const open = () => expanded() ?? startsOpen();
  const summaryCard = createMemo(() =>
    open() && shownByAccount() ? { ...card(), usage: undefined } : card(),
  );
  const detailId = () => `provider-detail-${card().id.replace(/[^a-z0-9-]/giu, "-")}`;
  const credential = () => (open() ? undefined : credentialLine(card()));
  return (
    <ProviderListItem card={card()} class={{ "provider-row--open": open() }}>
      <button
        type="button"
        class="provider-row__summary model-providers__head"
        ref={(element) => (summary = element)}
        aria-expanded={open() ? "true" : "false"}
        aria-controls={detailId()}
        onClick={() => setExpanded(!open())}
      >
        <ProviderBrandIcon
          provider={card().id}
          presentation={card()}
          class="provider-row__icon model-providers__icon"
        />
        <span class="provider-row__identity">
          <span class="provider-row__name">{providerName(card())}</span>
          <span class="provider-row__meta settings-row__desc">
            <span class="provider-row__meta-part">{credential()}</span>
            <Show when={!accountScoped() && summaryCard().usage?.plan}>
              {(plan) => <span class="provider-row__meta-part provider-row__plan">{plan()}</span>}
            </Show>
            <span class="provider-row__meta-part">{modelsText(card())}</span>
          </span>
        </span>
        <span class="provider-row__status">
          {(!open() || !keyRejection()) &&
            renderProviderStatus(summaryCard(), props.probeResults[card().id])}
        </span>
        <Icon name="chevronDown" class="provider-row__chevron" />
      </button>
      <Show when={open()}>
        <div class="provider-row__detail" id={detailId()}>
          <ProviderCredentials {...props} />
          <Show when={card().voiceApiKeyRequired}>
            <CredentialRow
              title={t("modelProviders.voice.title")}
              detail={t(
                card().id === "openai"
                  ? "modelProviders.voice.detail"
                  : "modelProviders.voice.providerDetail",
                { provider: providerName(card()) },
              )}
              action={<SettingsStatus kind="warn" label={t("modelProviders.voice.status")} />}
            />
          </Show>
          <KeyEditor {...props} onCancel={() => summary?.focus()} />
          {keyRejection() && renderMutationMessage(message())}
          <Show when={limits()}>
            {(usage) => (
              <section
                class="provider-row__limits-pane"
                aria-label={t("modelProviders.limits.title")}
              >
                <Show when={accountScoped()}>
                  <span class="settings-row__title">
                    {t("modelProviders.limits.oneAccount")}
                    {usage().plan ? ` · ${usage().plan}` : ""}
                  </span>
                </Show>
                <Show when={hasProviderUsageDetails(usage())}>
                  <ProviderUsagePanel compact usage={usage()} />
                </Show>
              </section>
            )}
          </Show>
          <Show when={!keyRejection()}>
            {renderProbeResult(
              props.probeResults[card().id],
              props.credentialAgentLabel,
              props.basePath,
            )}
            {renderMutationMessage(message())}
          </Show>
          <ProviderActions {...props} />
        </div>
      </Show>
    </ProviderListItem>
  );
}

export function UnconnectedProviderRow(props: ProviderRowProps) {
  const card = () => props.card;
  const message = () => props.messages[`key:${card().id}`] ?? props.messages[card().id];
  const catalog = () =>
    card().modelCount === 0
      ? undefined
      : t("modelProviders.row.catalogOnly", {
          models:
            card().modelCount === 1
              ? t("modelProviders.modelOne")
              : t("modelProviders.models", { count: String(card().modelCount) }),
        });
  return (
    <ProviderListItem card={card()} class="provider-row--quiet">
      <div class="provider-row__summary model-providers__head">
        <ProviderBrandIcon
          provider={card().id}
          presentation={card()}
          class="provider-row__icon model-providers__icon"
        />
        <span class="provider-row__identity">
          <span class="provider-row__name">{providerName(card())}</span>
          <span class="provider-row__meta settings-row__desc">
            {renderProviderStatus(card()) ?? catalog()}
          </span>
        </span>
        <ProviderActions {...props} />
      </div>
      <KeyEditor {...props} />
      {renderMutationMessage(message())}
    </ProviderListItem>
  );
}
