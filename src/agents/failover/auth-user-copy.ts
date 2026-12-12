import { resolveMessageLocale } from "../../shared/message-locale.js";
import { resolveProviderDisplayName } from "../provider-display-name.js";
import type { FailoverReason } from "./signal.js";

type AuthProfileFailureCopyParams = {
  locale?: string;
  reason: FailoverReason;
  provider: string;
  allInCooldown: boolean;
  recoveryHint?: string;
};

const authProfileUnavailableCopy = (provider: string) =>
  `Couldn't reach ${provider} with any of your saved logins right now.`;

const AUTH_PROFILE_COOLDOWN_COPY = {
  auth: (provider: string) =>
    `Couldn't sign in to ${provider}. Your saved login looks expired or no longer works.`,
  auth_permanent: (provider: string) => `${provider} isn't accepting your saved login anymore.`,
  format: authProfileUnavailableCopy,
  rate_limit: (provider: string) =>
    `${provider} is asking us to slow down. Please wait a moment before trying again.`,
  overloaded: (provider: string) =>
    `${provider} is overloaded right now. Please wait a moment before trying again.`,
  billing: (provider: string) =>
    `${provider} rejected the request — looks like a billing issue on the account.`,
  server_error: (provider: string) =>
    `${provider} is having issues right now. Please wait a moment before trying again.`,
  route_unavailable: (provider: string) =>
    `${provider} cannot serve this model right now. Choose another model.`,
  timeout: (provider: string) =>
    `${provider} hasn't been responding. Please wait a moment before trying again.`,
  tls_certificate: authProfileUnavailableCopy,
  context_overflow: authProfileUnavailableCopy,
  model_not_found: (provider: string) => `${provider} can't find the model you're using right now.`,
  session_expired: (provider: string) =>
    `Couldn't sign in to ${provider}. Your saved login looks expired or no longer works.`,
  empty_response: authProfileUnavailableCopy,
  no_error_details: authProfileUnavailableCopy,
  unclassified: authProfileUnavailableCopy,
  unknown: authProfileUnavailableCopy,
} satisfies Record<FailoverReason, (provider: string) => string>;

const AUTH_PROFILE_DIRECT_COPY: Partial<Record<FailoverReason, (provider: string) => string>> = {
  auth: AUTH_PROFILE_COOLDOWN_COPY.auth,
  auth_permanent: (provider) => `${provider} isn't accepting your saved login.`,
  billing: AUTH_PROFILE_COOLDOWN_COPY.billing,
  session_expired: AUTH_PROFILE_COOLDOWN_COPY.session_expired,
};

const AUTH_PROFILE_RECOVERY_REASONS = new Set<FailoverReason>([
  "auth",
  "auth_permanent",
  "billing",
  "context_overflow",
  "session_expired",
  "empty_response",
  "no_error_details",
  "unclassified",
  "unknown",
]);

export function renderAuthProfileFailoverCopy(params: AuthProfileFailureCopyParams): string {
  const provider = resolveProviderDisplayName(params.provider);
  if (resolveMessageLocale(params.locale) === "de") {
    const descriptions: Partial<Record<FailoverReason, string>> = {
      auth: `Die Anmeldung bei ${provider} ist fehlgeschlagen. Deine gespeicherte Anmeldung ist möglicherweise abgelaufen.`,
      auth_permanent: `${provider} akzeptiert deine gespeicherte Anmeldung nicht mehr.`,
      session_expired: `Die Anmeldung bei ${provider} ist abgelaufen.`,
      billing: `${provider} meldet ein Abrechnungsproblem. Prüfe dein Guthaben und die Nutzungslimits.`,
      rate_limit: `${provider} benötigt eine kurze Pause. Bitte versuche es gleich erneut.`,
      overloaded: `${provider} ist gerade überlastet. Bitte versuche es gleich erneut.`,
      timeout: `${provider} antwortet nicht rechtzeitig. Prüfe erledigte Arbeit, bevor du es erneut versuchst.`,
      server_error: `Bei ${provider} ist ein Fehler aufgetreten. Bitte versuche es gleich erneut.`,
      route_unavailable: `${provider} kann dieses Modell gerade nicht bereitstellen. Wähle ein anderes Modell.`,
      model_not_found: `${provider} findet dieses Modell nicht. Wähle ein anderes Modell.`,
    };
    const description =
      descriptions[params.reason] ??
      `Keine deiner gespeicherten Anmeldungen bei ${provider} ist gerade verfügbar.`;
    return [
      description,
      AUTH_PROFILE_RECOVERY_REASONS.has(params.reason) ? params.recoveryHint : undefined,
    ]
      .filter(Boolean)
      .join(" ");
  }
  const description = params.allInCooldown
    ? AUTH_PROFILE_COOLDOWN_COPY[params.reason](provider)
    : AUTH_PROFILE_DIRECT_COPY[params.reason]?.(provider);
  const hint = AUTH_PROFILE_RECOVERY_REASONS.has(params.reason) ? params.recoveryHint : null;
  return [description ?? authProfileUnavailableCopy(provider), hint].filter(Boolean).join(" ");
}
