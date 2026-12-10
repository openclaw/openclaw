import type { ModelAuthStatusProfile, ModelsProbeResult } from "../../api/types.ts";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { providerUsageAttention } from "../../components/solid/provider-usage.tsx";
import { LearnMoreLink, SettingsStatus } from "../../components/solid/settings-ui.tsx";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { hasRoutineOAuthExpiry, isOAuthRefreshPending } from "../../lib/model-auth.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import type { ModelProviderRowMessage } from "./config-mutation.ts";
import type { ModelProviderAuthKind, ModelProviderCard } from "./data.ts";
registerEnglishCatalog(registerSettingsEnglish);

/** A failed refresh or a lost grant: only a fresh sign-in recovers the account. */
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
  if (!needsOAuthSignIn(profile) || profile.status === "expiring") {
    return undefined;
  }
  return profile.reasonCode !== "missing_credential"
    ? "modelProviders.status.signInExpired"
    : "modelProviders.status.missing";
}

/** `quiet` keeps only an account's own problem; the provider row reports everything else. */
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
      // Its meta line already says when, and the provider row already says "Expiring".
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

/**
 * Usable through OpenClaw: credentials it stores, or a catalog that reports the
 * provider ready (for example a CLI backend or plugin that owns its own login).
 */
/** Usage the provider reported, even an error, proves a credential it accepted. */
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

export function needsAuthAttention(card: ModelProviderCard): boolean {
  if (card.auth?.kind === "missing") {
    return true;
  }
  if (card.auth?.kind !== "expired" && card.auth?.kind !== "expiring") {
    return false;
  }
  // A rollup has no credential type. Unknown or mixed expiry retains its warning.
  // A refresh in progress is routine too; it settles without the operator.
  return !hasRoutineOAuthExpiry(card.auth.kind, card.profiles);
}

/**
 * The row's status already speaks for an account that is the provider's only credential.
 * With other credentials the row can't say which one failed, so a failing account keeps its word.
 */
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

/** Codex samples one login; it doesn't report a pool shared by the other credentials. */
export function hasSeparateAccountLimits(card: ModelProviderCard): boolean {
  return (
    card.id === "openai" &&
    card.profiles.some((profile) => profile.type !== "api_key") &&
    (card.profiles.length > 1 || Boolean(card.apiKey) || card.configApiKeys.length > 0)
  );
}

export function probeStatus(result: ModelsProbeResult): {
  kind: "ok" | "warn" | "danger";
  label: string;
} {
  const partial = result.status === "ok" && result.results.some((target) => target.status !== "ok");
  return {
    kind: partial ? "warn" : result.status === "ok" ? "ok" : "danger",
    label: t(`modelProviders.probe.status.${partial ? "partial" : result.status}`),
  };
}

export function renderProviderStatus(card: ModelProviderCard, result?: ModelsProbeResult) {
  if (card.catalogStatus === "auth-rejected") {
    // The card-wide outcome does not identify which saved credential was rejected.
    return <SettingsStatus kind="danger" label={t("modelProviders.status.denied")} />;
  }
  if (needsAuthAttention(card)) {
    return renderAuthStatus(card.auth);
  }
  if (card.catalogStatus === "unavailable") {
    return <SettingsStatus kind={"warn"} label={t("modelProviders.status.modelsUnavailable")} />;
  }
  // A successful catalog lists models; it does not prove inference access.
  // No inference was attempted without a model; keep the known setup status.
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
  // Unverified credentials have nothing to report; the row already names them.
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

export function renderMutationMessage(
  message: ModelProviderRowMessage | undefined,
  keyName?: string,
) {
  if (!message) {
    return undefined;
  }
  return (
    <>
      <InlineAlert
        tone={
          message.kind === "error"
            ? "danger"
            : message.kind === "warning" || message.excludedKeyId
              ? "warning"
              : "success"
        }
      >
        {message.text}
        {message.excludedKeyId ? (
          <>
            {" "}
            {keyName &&
            keyName !== message.excludedKeyId &&
            keyName !== t("modelProviders.profiles.kindApiKey")
              ? t("modelProviders.apiKey.namedOutsideOrder", { name: keyName })
              : t("modelProviders.apiKey.outsideOrder")}{" "}
            <LearnMoreLink url="https://docs.openclaw.ai/concepts/model-failover#rotation-order" />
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
