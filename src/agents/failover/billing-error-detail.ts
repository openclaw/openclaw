import { parseApiErrorInfo } from "../../shared/assistant-error-format.js";
import { resolveMessageLocale } from "../../shared/message-locale.js";
import { resolveProviderDisplayName } from "../provider-display-name.js";

const REQUEST_AFFORDABILITY_USER_MESSAGE = {
  en: "⚠️ This request exceeds the available credit or spending allowance. Reduce the maximum output tokens (`max_tokens`), or check your account balance and key spending limit before trying again.",
  de: "⚠️ Diese Anfrage überschreitet das verfügbare Guthaben oder Ausgabenlimit. Verringere die maximale Anzahl der Ausgabetokens (`max_tokens`) oder prüfe dein Guthaben und das Ausgabenlimit des API-Schlüssels.",
};
const KEY_SPENDING_LIMIT_USER_MESSAGE = {
  en: "⚠️ The AI service reported that this API key has reached its spending limit. Check or increase the key spending limit, or choose another authorized key before trying again.",
  de: "⚠️ Das Ausgabenlimit dieses API-Schlüssels ist erreicht. Prüfe oder erhöhe das Limit oder wähle einen anderen autorisierten Schlüssel, bevor du es erneut versuchst.",
};
const PREPARED_BILLING_REMEDIES = new Set([
  ...Object.values(REQUEST_AFFORDABILITY_USER_MESSAGE),
  ...Object.values(KEY_SPENDING_LIMIT_USER_MESSAGE),
]);

/** Select safe billing remedies without changing classification or exposing provider diagnostics. */
export function renderBillingErrorDetail(raw?: string, locale?: string): string | undefined {
  const message = parseApiErrorInfo(raw)?.message ?? raw ?? "";
  // Prepared remedies re-enter reply normalization; keep their distinction.
  if (PREPARED_BILLING_REMEDIES.has(message)) {
    return message;
  }
  if (/\bfewer\s+max_tokens\b|\bcan only afford\s+\d+/i.test(message)) {
    return REQUEST_AFFORDABILITY_USER_MESSAGE[resolveMessageLocale(locale)];
  }
  if (
    /\b(?:api[ -]?)?key (?:spending |spend |budget )?limit (?:exceeded|reached|hit)\b/i.test(
      message,
    )
  ) {
    return KEY_SPENDING_LIMIT_USER_MESSAGE[resolveMessageLocale(locale)];
  }
  return undefined;
}

/** Format billing copy with optional provider/model and credential context. */
export function formatBillingErrorMessage(
  provider?: string,
  model?: string,
  authMode?: string,
  raw?: string,
  locale?: string,
): string {
  const detail = renderBillingErrorDetail(raw, locale);
  if (detail) {
    return detail;
  }
  const providerName = provider?.trim() && resolveProviderDisplayName(provider.trim());
  const modelName = model?.trim();
  const providerLabel =
    providerName && modelName ? `${providerName} (${modelName})` : providerName || undefined;
  const isSubscriptionAuth = authMode === "oauth" || authMode === "token";
  if (resolveMessageLocale(locale) === "de") {
    const name = providerLabel ?? "Der KI-Dienst";
    return isSubscriptionAuth
      ? `⚠️ ${name} meldet ein Abrechnungsproblem. Prüfe dein Abonnement und die Nutzungslimits und versuche es dann erneut.`
      : `⚠️ ${name} meldet ein Abrechnungsproblem. Prüfe dein Guthaben und die Nutzungslimits, bevor du es erneut versuchst.`;
  }
  if (isSubscriptionAuth) {
    return `⚠️ ${providerLabel ?? "API provider"} returned a billing error — check your account for subscription or usage limits, then try again.`;
  }
  return providerLabel
    ? `⚠️ ${providerLabel} returned a billing error — check your account's balance and usage limits before trying again.`
    : "⚠️ The AI service reported a billing problem. Check your account's credit balance and usage limits before trying again.";
}
