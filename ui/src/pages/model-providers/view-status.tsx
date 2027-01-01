import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { ModelAuthStatusProfile, ModelsProbeResult } from "../../api/types.ts";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { providerUsageAttention } from "../../components/solid/provider-usage.tsx";
import { DocsLink, SettingsStatus } from "../../components/solid/settings-ui.tsx";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { hasRoutineOAuthExpiry, isOAuthRefreshPending } from "../../lib/model-auth.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import type { AccountUsageScope } from "./account-usage.tsx";
import type { ModelProviderRowMessage } from "./config-mutation.ts";
import type { ModelProviderAuthKind, ModelProviderCard } from "./data.ts";

registerEnglishCatalog(registerSettingsEnglish);

export function needsOAuthSignIn(profile: ModelAuthStatusProfile): boolean {
  return (
    profile.type === "oauth" &&
    (profile.reasonCode === "refresh_failed" ||
      profile.reasonCode === "missing_credential" ||
      (!profile.externallyManaged &&
        !isOAuthRefreshPending(profile) &&
        (profile.status === "expired" || profile.status === "expiring")))
  );
}

function profileAuthProblem(profile: ModelAuthStatusProfile): string | undefined {
  if (profile.type === "api_key" && profile.reconnectRequired) {
    return "modelProviders.probe.status.auth";
  }
  if (!needsOAuthSignIn(profile) || profile.status === "expiring") {
    return undefined;
  }
  if (profile.reasonCode === "missing_credential") {
    return "modelProviders.status.missing";
  }
  return profile.status === "expired" &&
    profile.refreshExpiresAt !== undefined &&
    profile.refreshExpiresAt <= Date.now()
    ? "modelProviders.status.signInExpired"
    : "modelProviders.status.accessUnconfirmed";
}

export function profileStatus(
  profile: ModelProviderCard["profiles"][number],
  providerAuthRejected: boolean,
  quiet = false,
) {
  const problem = profileAuthProblem(profile);
  if (problem) {
    return <SettingsStatus kind="danger" label={t(problem)} />;
  }
  if (isOAuthRefreshPending(profile)) {
    return <SettingsStatus kind="muted" label={t("modelProviders.status.refreshing")} />;
  }
  if (
    profile.externallyManaged &&
    (profile.status === "expired" || profile.status === "expiring")
  ) {
    return quiet ? undefined : (
      <SettingsStatus
        kind="muted"
        label={t(
          profile.externallyManaged
            ? "modelProviders.status.managedExternally"
            : "modelProviders.status.configured",
        )}
      />
    );
  }
  switch (profile.status) {
    case "ok":
      if (quiet) {
        return undefined;
      }
      return (
        <SettingsStatus
          kind={providerAuthRejected ? "muted" : "ok"}
          label={t(
            providerAuthRejected ? "modelProviders.status.configured" : "modelProviders.status.ok",
          )}
        />
      );
    case "static":
      return quiet ? undefined : (
        <SettingsStatus kind={"ok"} label={t("modelProviders.status.configured")} />
      );
    case "expiring":
      return quiet && profile.expiry ? undefined : (
        <SettingsStatus kind={"warn"} label={t("modelProviders.status.expiring")} />
      );
    case "expired":
      return <SettingsStatus kind={"danger"} label={t("modelProviders.status.expired")} />;
    default:
      return <SettingsStatus kind={"muted"} label={t("modelProviders.status.missing")} />;
  }
}

const AUTH_STATUS: Record<
  ModelProviderAuthKind,
  { kind: "ok" | "warn" | "danger" | "muted"; labelKey: string }
> = {
  ok: { kind: "ok", labelKey: "modelProviders.status.ok" },
  expiring: { kind: "warn", labelKey: "modelProviders.status.expiring" },
  expired: { kind: "danger", labelKey: "modelProviders.status.expired" },
  missing: { kind: "danger", labelKey: "modelProviders.status.missing" },
  "api-key": { kind: "muted", labelKey: "modelProviders.status.apiKey" },
};

function renderAuthStatus(auth: ModelProviderCard["auth"]) {
  if (!auth) {
    return undefined;
  }
  const status = AUTH_STATUS[auth.kind];
  const label = t(status.labelKey);
  const detail = auth.expiryLabel
    ? t("modelProviders.expiresIn", { time: auth.expiryLabel })
    : undefined;
  return (
    <span title={detail ?? label}>
      {" "}
      <SettingsStatus kind={status.kind} label={label} />{" "}
    </span>
  );
}

export function isProviderUsable(card: ModelProviderCard): boolean {
  return (
    card.configApiKeys.length > 0 ||
    Boolean(card.apiKey) ||
    card.profiles.length > 0 ||
    card.availableModelCount > 0 ||
    card.catalogStatus === "ready" ||
    card.usage !== undefined
  );
}

export function providerSignInRejected(card: ModelProviderCard): boolean {
  return (
    card.auth?.kind === "missing" &&
    card.profiles.some(
      (profile) =>
        profile.type === "api_key" &&
        profile.status === "missing" &&
        profile.reasonCode !== "setup_inactive",
    )
  );
}

export function needsAuthAttention(card: ModelProviderCard): boolean {
  if (card.auth?.kind === "missing") {
    return true;
  }
  if (card.auth?.kind !== "expired" && card.auth?.kind !== "expiring") {
    return false;
  }
  return !hasRoutineOAuthExpiry(card.auth.kind, card.profiles);
}

export function providerStatusCoversAccount(card: ModelProviderCard): boolean {
  return (
    card.profiles.length === 1 &&
    !card.apiKey &&
    card.configApiKeys.length === 0 &&
    (card.catalogStatus === "auth-rejected" || needsAuthAttention(card))
  );
}

export function hasVerifiedProvider(card: ModelProviderCard): boolean {
  return card.catalogStatus === "ready" && !needsAuthAttention(card);
}

export function accountUsageMethod(
  provider: string,
  profile: ModelAuthStatusProfile,
): AccountUsageScope["method"] | undefined {
  if (provider === "openai" && profile.type !== "api_key") {
    return "codex.accountUsage";
  }
  return profile.accountUsage ? "usage.account" : undefined;
}

export function isOrganizationUsage({ profiles, usage }: ModelProviderCard): boolean {
  if (usage?.usageSource === "profile" || usage?.authProfileId) {
    return false;
  }
  return Boolean(
    usage?.costHistory ||
    (usage?.billing?.some((entry) => entry.type === "spend") &&
      !profiles.some((profile) => profile.type === "api_key" && profile.accountUsage)),
  );
}

export function hasIndependentUsage(card: ModelProviderCard): boolean {
  if (card.usage?.usageSource) {
    return card.usage.usageSource === "provider";
  }
  if (card.usage?.authProfileId) {
    return false;
  }
  return (
    Boolean(card.apiKey) ||
    card.configApiKeys.some(
      ({ key }) =>
        !card.profiles.some(
          (profile) =>
            profile.configuredForProvider &&
            profile.accountUsage &&
            normalizeProviderId(card.profileProviderIds[profile.profileId] ?? card.id) ===
              normalizeProviderId(key),
        ),
    )
  );
}

export function hasSeparateAccountLimits(card: ModelProviderCard): boolean {
  if (
    card.profiles.length > 1 &&
    (card.usage?.usageSource === "profile" || card.usage?.authProfileId)
  ) {
    return true;
  }
  return (
    card.profiles.some((profile) =>
      accountUsageMethod(card.profileProviderIds[profile.profileId] ?? card.id, profile),
    ) &&
    (card.profiles.length > 1 || hasIndependentUsage(card))
  );
}

export function isChatProbeFailureStatus(
  status: ModelsProbeResult["status"],
): status is "timeout" | "unknown" | "format" {
  return status === "unknown" || status === "timeout" || status === "format";
}

export function isChatOnlyProbeFailure(result: ModelsProbeResult): boolean {
  if (!isChatProbeFailureStatus(result.status)) {
    return false;
  }
  const active = result.results.filter(
    (target) => target.status !== "skipped" && target.status !== "no_model",
  );
  return active.length > 0 && active.every((target) => target.check === "chat");
}

export function probeStatusLabel(
  status: ModelsProbeResult["status"],
  chatCheck: boolean,
): string {
  if (chatCheck && (status === "timeout" || status === "unknown")) {
    return t(`modelProviders.probe.chatStatus.${status}`);
  }
  return t(`modelProviders.probe.status.${status}`);
}

export function probeStatus(result: ModelsProbeResult) {
  if (result.status === "skipped") {
    return undefined;
  }
  const partial =
    result.status === "ok" &&
    result.results.some((target) => target.status !== "ok" && target.status !== "skipped");
  return {
    kind: partial ? "warn" : result.status === "ok" ? "ok" : "danger",
    label: partial
      ? t("modelProviders.probe.status.partial")
      : probeStatusLabel(result.status, isChatOnlyProbeFailure(result)),
  } as const;
}

export function renderProviderStatus(card: ModelProviderCard, result?: ModelsProbeResult) {
  if (providerSignInRejected(card)) {
    return <SettingsStatus kind="danger" label={t("modelProviders.probe.status.auth")} />;
  }
  if (card.catalogStatus === "auth-rejected") {
    return <SettingsStatus kind="danger" label={t("modelProviders.status.denied")} />;
  }
  if (needsAuthAttention(card)) {
    return renderAuthStatus(card.auth);
  }
  if (card.catalogStatus === "unavailable") {
    return <SettingsStatus kind={"warn"} label={t("modelProviders.status.modelsUnavailable")} />;
  }
  const checked = result && result.status !== "no_model" && probeStatus(result);
  if (checked && checked.kind !== "ok") {
    return <SettingsStatus {...checked} />;
  }
  if (!isProviderUsable(card)) {
    return renderAuthStatus(card.auth);
  }
  const attention = hasSeparateAccountLimits(card) ? undefined : providerUsageAttention(card.usage);
  if (attention) {
    return <SettingsStatus kind={attention.kind} label={attention.label} />;
  }
  if (!hasVerifiedProvider(card)) {
    return undefined;
  }
  const ready = card.availableModelCount > 0;
  return (
    <SettingsStatus
      kind={ready ? "ok" : "muted"}
      label={t(ready ? "modelProviders.status.ready" : "modelProviders.status.ok")}
    />
  );
}

export function renderMutationMessage(message: ModelProviderRowMessage | undefined) {
  if (!message) {
    return undefined;
  }
  return (
    <>
      <InlineAlert
        tone={message.kind === "error" ? "danger" : message.kind}
        style={message.help ? { "--accent": "currentColor" } : undefined}
      >
        {message.text}
        {message.help ? (
          <>
            {" "}
            <DocsLink url={message.help.url}>{message.help.label}</DocsLink>
          </>
        ) : undefined}
      </InlineAlert>
      {message.warning ? (
        <InlineAlert tone="warning" role="status">
          {message.warning}
        </InlineAlert>
      ) : undefined}
    </>
  );
}
