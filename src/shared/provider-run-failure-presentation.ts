import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  CONTEXT_OVERFLOW_ERROR_TITLE,
  CONTEXT_OVERFLOW_RECOVERY_GUIDANCE,
  formatProviderCyberPolicyText,
  GATEWAY_CREDENTIAL_COPY,
} from "./assistant-error-format.js";
import type { MessageLocale } from "./message-locale.js";
import { resolveProviderFailureNotice } from "./provider-failure-notice.js";
import bundledProviderNames from "./provider-names.generated.js";
import {
  API_KEY_EXPIRED_ERROR_CODE,
  FREE_TIER_INLINE_TITLE,
  PROVIDER_MODELS_TITLES,
  readProviderModelsTitle,
  readStoredRequestFailureId,
  readTypedProviderInlineTitle,
  REQUEST_REASONS,
  TLS_CERTIFICATE_INLINE_TITLE,
  type ProviderRunFailureCapabilities,
  type RequestFailureFacts,
  type RequestFailureId,
} from "./provider-run-failure-shape.js";
import {
  formatRunFailurePresentationText,
  RUN_FAILURE_FALLBACK_SUMMARY,
  type RunFailurePresentation,
  type RunFailureRecovery,
} from "./run-failure-notice.js";

/** The existing wire fields distinguish an inline sentence from a card. Only cards have actions. */
type ProviderRunFailurePresentation = { title: string } & (
  | { description?: never; recoveries?: never }
  | { description: string; recoveries?: readonly RunFailureRecovery[] }
);
type RequestFailureCopy = ProviderRunFailurePresentation & {
  legacyTitle?: string;
  legacyDescription?: string;
};

export function refusedProviderRoutePresentation(
  provider: unknown,
): RunFailurePresentation | undefined {
  const names: Readonly<Record<string, string>> = bundledProviderNames;
  if (typeof provider !== "string" || !Object.hasOwn(names, provider)) {
    return undefined;
  }
  return {
    title: `${names[provider]} isn’t responding.`,
    description: "Check that it’s running.",
    recoveries: ["retry"],
  };
}

export const ERROR_DETAILS_HINT =
  "For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow` in your terminal.";
export const ERROR_DETAILS_SEPARATOR = "\n\nError details: ";
export function isProviderErrorDetailsEnabled(
  config: OpenClawConfig | undefined,
  audience: "direct" | "group" | "history" | "cronWebhooks",
): boolean {
  return (
    config?.messages?.providerErrorDetails?.[audience] ??
    (audience === "group" ? (config?.messages?.groupChat?.providerErrorDetails ?? false) : true)
  );
}

export function stripProviderErrorDetails(text: string): string {
  return text.replace(/\n\n(?:Error details|Fehlerdetails): [^\r\n]*/gu, "");
}

export function renderProviderErrorWithoutDetails(text: string, observation?: unknown): string {
  const summary = stripProviderErrorDetails(text);
  if (summary !== text) {
    return summary;
  }
  const facts = asOptionalRecord(observation);
  return (
    renderClassifiedAssistantRequestFailureCopy({
      reason: facts?.failoverReason,
      status: typeof facts?.httpStatus === "number" ? facts.httpStatus : undefined,
      code: facts?.providerErrorCode,
      providerRuntimeFailureKind: facts?.providerRuntimeFailureKind,
    }) ?? RUN_FAILURE_FALLBACK_SUMMARY
  );
}

export { API_KEY_EXPIRED_ERROR_CODE } from "./provider-run-failure-shape.js";

export const HARNESS_UPDATE_PRESENTATION = {
  title: "Harness update required",
  description:
    "This model needs a newer version of the harness. Start a new session for help updating it.",
  recoveries: ["start_new_session"],
} satisfies RunFailurePresentation;

export function describeRunFailureRecovery(presentation: RunFailurePresentation | undefined) {
  return (
    presentation?.description || "An unexpected error stopped the reply before it was complete."
  );
}

const SIGN_IN_GUIDANCE =
  "Sign in again under Models in the OpenClaw app or run `openclaw configure`.";
const FORMAT_REJECTION_COPY = {
  title: "Request not accepted",
  description: "The AI service rejected the format of this request.",
  recoveries: ["start_new_session", "choose_model"],
  legacyTitle: "The AI service couldn't accept this request.",
  legacyDescription:
    "Try a new conversation with /new, or choose another model in the OpenClaw app.",
} satisfies RequestFailureCopy;

/** Keep the legacy channel string and the desktop presentation with the same classified cause. */
const REQUEST_FAILURE_COPY: Record<RequestFailureId, RequestFailureCopy> = {
  auth: {
    title: "Couldn't sign in to the AI service.",
    legacyDescription: SIGN_IN_GUIDANCE,
  },
  auth_permanent: {
    title: "The AI service isn't accepting your login.",
    legacyDescription: SIGN_IN_GUIDANCE,
  },
  format: FORMAT_REJECTION_COPY,
  rate_limit: {
    title: "The AI service needs a short break.",
    // A provider deadline may be much later. The legacy owner renders it when known.
    legacyDescription: "Please try again in a few minutes.",
  },
  overloaded: {
    title: "The AI service is busy.",
    description: "The model provider is handling more requests than it can serve right now.",
    legacyDescription: "Please try again in a moment, or choose another model.",
    recoveries: ["retry", "choose_model"],
  },
  billing: {
    title: "The AI service reported a billing problem.",
    description: "Check your account's credit balance and usage limits before trying again.",
  },
  server_error: {
    title: "The AI service is having trouble.",
    description: "The model provider returned a server error before completing the request.",
    legacyDescription: "Please try again in a moment.",
    recoveries: ["retry"],
  },
  route_unavailable: {
    title: "Model unavailable",
    description: "The model provider cannot serve the selected model right now.",
    legacyTitle: "The provider cannot serve this model right now.",
    legacyDescription: "Choose another model.",
    recoveries: ["choose_model"],
  },
  connection: {
    title: "Couldn't connect to the AI service.",
    description: "Check the conversation for any completed work before trying again.",
    recoveries: ["retry"],
  },
  timeout: {
    title: "The request took too long.",
    description: "Check the conversation for any completed work before trying again.",
    recoveries: ["retry"],
  },
  tls_certificate: {
    title: TLS_CERTIFICATE_INLINE_TITLE,
    legacyDescription: ERROR_DETAILS_HINT,
  },
  context_overflow: {
    title: "Conversation too long",
    description:
      "This model cannot process all the messages and instructions in this conversation.",
    legacyTitle: CONTEXT_OVERFLOW_ERROR_TITLE,
    legacyDescription: CONTEXT_OVERFLOW_RECOVERY_GUIDANCE,
    recoveries: ["start_new_session", "choose_model"],
  },
  model_not_found: {
    title: "This model was not found.",
    description: "Choose another model in the OpenClaw app.",
    legacyDescription: "Choose another model in the OpenClaw app or run `openclaw configure`.",
    recoveries: ["choose_model"],
  },
  session_expired: {
    title: "Session expired",
    description: "The AI service can no longer use the session for this conversation.",
    legacyTitle: "Your AI session expired.",
    legacyDescription:
      "Start a new conversation with /new. If it happens again, sign in under Models in the OpenClaw app.",
    recoveries: ["start_new_session"],
  },
  empty_response: {
    title: "No reply received",
    description: "The model provider responded without including a message.",
    legacyTitle: "The AI service returned an empty reply.",
    legacyDescription: "Please try again.",
    recoveries: ["retry"],
  },
  [API_KEY_EXPIRED_ERROR_CODE]: {
    title: PROVIDER_MODELS_TITLES[API_KEY_EXPIRED_ERROR_CODE],
    description: "Create a new key with your model provider and replace the one OpenClaw uses.",
    legacyTitle: "Your API key has expired.",
  },
  api_key_rejected: {
    title: PROVIDER_MODELS_TITLES.api_key_rejected,
    description: "Check or replace the key OpenClaw uses.",
    legacyTitle: "The model provider rejected your API key.",
  },
  free_tier_client_restricted: {
    title: FREE_TIER_INLINE_TITLE,
  },
  gateway_credential_missing: {
    title: "Credentials not found",
    description: GATEWAY_CREDENTIAL_COPY.gateway_credential_missing,
    legacyTitle: GATEWAY_CREDENTIAL_COPY.gateway_credential_missing,
    legacyDescription: "",
    recoveries: ["retry"],
  },
  gateway_provider_not_in_session: {
    title: "Provider outside this session",
    description: GATEWAY_CREDENTIAL_COPY.gateway_provider_not_in_session,
    legacyTitle: GATEWAY_CREDENTIAL_COPY.gateway_provider_not_in_session,
    legacyDescription: "",
    recoveries: ["retry"],
  },
  invalid_provider_content_type: {
    title: "The provider didn't return a model response.",
    description:
      "Its address returned something else, such as a web page. Check the provider's base URL. OpenAI-compatible servers usually need /v1 at the end. If you can't change it, choose another model or ask whoever manages OpenClaw.",
    recoveries: ["retry", "choose_model"],
  },
  persistent_chain_lost: {
    title: "Persistent lost the response chain",
    description:
      "OpenClaw couldn't match this step to the previous response. Try again to check completed actions and continue from there.",
    recoveries: ["retry"],
  },
  item_conflict: {
    title: "Conversation state unavailable",
    description: "The AI service could not recover its saved state for this conversation.",
    legacyTitle: "The AI service could not recover saved conversation state (item_conflict).",
    legacyDescription:
      "Retry this turn. If it still fails, run /compact or choose another model, and share the Gateway logs with the operator.",
    recoveries: ["retry", "choose_model"],
  },
};

function formatLegacyRequestFailureText(copy: RequestFailureCopy): string {
  return formatRunFailurePresentationText({
    title: copy.legacyTitle ?? copy.title,
    description: copy.legacyDescription ?? copy.description,
  });
}

export const PROVIDER_SCHEMA_REJECTION_USER_TEXT =
  formatLegacyRequestFailureText(FORMAT_REJECTION_COPY);
export const API_KEY_EXPIRED_USER_TEXT = formatLegacyRequestFailureText(
  REQUEST_FAILURE_COPY[API_KEY_EXPIRED_ERROR_CODE],
);
export const ITEM_CONFLICT_USER_TEXT = `⚠️ ${formatLegacyRequestFailureText(REQUEST_FAILURE_COPY.item_conflict)}`;
export const REQUEST_TIMEOUT_USER_TEXT = `⚠️ ${formatLegacyRequestFailureText(REQUEST_FAILURE_COPY.timeout)}`;
export const ASSISTANT_REQUEST_FAILURE_COPY = REQUEST_REASONS.map((id) =>
  formatLegacyRequestFailureText(REQUEST_FAILURE_COPY[id]),
);

const GERMAN_REQUEST_FAILURE_COPY = {
  auth: "Die Anmeldung beim KI-Dienst ist fehlgeschlagen. Melde dich unter Modelle in der OpenClaw-App erneut an oder führe `openclaw configure` aus.",
  auth_permanent:
    "Der KI-Dienst akzeptiert deine Anmeldung nicht. Melde dich unter Modelle in der OpenClaw-App erneut an oder führe `openclaw configure` aus.",
  format:
    "Der KI-Dienst konnte diese Anfrage nicht annehmen. Starte mit /new ein neues Gespräch oder wähle ein anderes Modell in der OpenClaw-App.",
  rate_limit:
    "Der KI-Dienst benötigt eine kurze Pause. Bitte versuche es in wenigen Minuten erneut.",
  overloaded:
    "Der KI-Dienst ist ausgelastet. Versuche es gleich erneut oder wähle ein anderes Modell.",
  billing:
    "Der KI-Dienst meldet ein Abrechnungsproblem. Prüfe dein Guthaben und die Nutzungslimits, bevor du es erneut versuchst.",
  server_error: "Beim KI-Dienst ist ein Fehler aufgetreten. Bitte versuche es gleich erneut.",
  route_unavailable:
    "Der Anbieter kann dieses Modell gerade nicht bereitstellen. Wähle ein anderes Modell.",
  timeout:
    "Die Anfrage hat zu lange gedauert. Prüfe den Gesprächsverlauf auf bereits erledigte Arbeit, bevor du es erneut versuchst.",
  tls_certificate:
    "Die sichere Verbindung zum KI-Dienst ist fehlgeschlagen. Details findest du unter Einstellungen → Protokolle oder mit `openclaw logs --follow`.",
  context_overflow:
    "Die Anfrage ist zu groß für dieses Modell. Kürze sie oder wähle ein Modell mit einem größeren Kontextfenster.",
  model_not_found:
    "Dieses Modell wurde nicht gefunden. Wähle ein anderes Modell in der OpenClaw-App oder führe `openclaw configure` aus.",
  session_expired:
    "Deine KI-Sitzung ist abgelaufen. Starte mit /new ein neues Gespräch. Melde dich bei erneutem Auftreten unter Modelle in der OpenClaw-App an.",
  empty_response: "Der KI-Dienst hat eine leere Antwort zurückgegeben. Bitte versuche es erneut.",
  connection:
    "Die Verbindung zum KI-Dienst ist fehlgeschlagen. Prüfe den Gesprächsverlauf auf bereits erledigte Arbeit, bevor du es erneut versuchst.",
  api_key_expired:
    "Dieser API-Schlüssel ist abgelaufen. Erstelle beim Anbieter einen neuen Schlüssel und ersetze ihn in OpenClaw oder im Geheimnisspeicher. Eine erneute Anmeldung verlängert diesen Schlüssel nicht.",
  api_key_rejected:
    "Der Modellanbieter hat den API-Schlüssel abgelehnt. Prüfe oder ersetze den Schlüssel, den OpenClaw verwendet.",
  free_tier_client_restricted:
    "Du kannst dieses Modell im kostenlosen Tarif nur in der App des Anbieters nutzen. Wähle ein anderes Modell oder nutze einen kostenpflichtigen Tarif.",
  gateway_credential_missing:
    "Das Gateway hat für diesen Modellanbieter keine Zugangsdaten gefunden. Füge den Anbieter im Gateway oder im Zugangsdaten-Speicher hinzu oder verbinde ihn erneut.",
  gateway_provider_not_in_session:
    "Dieser Anbieter ist verbunden. Füge ihn der aktuellen Gateway-Sitzung hinzu und versuche es erneut.",
  persistent_chain_lost:
    "OpenClaw konnte diesen Schritt keiner vorherigen Antwort zuordnen. Versuche es erneut, damit OpenClaw bereits erledigte Aktionen prüft und dort fortfährt.",
  item_conflict:
    "Der KI-Dienst hat gespeicherte Gesprächsdaten abgewiesen (item_conflict). Versuche es erneut. Wenn das Problem bestehen bleibt, führe /compact aus oder wähle ein anderes Modell und gib dem Betreiber die Gateway-Protokolle.",
} satisfies Record<RequestFailureId, string>;

export function renderClassifiedAssistantRequestFailureCopy(
  facts: RequestFailureFacts,
  locale?: MessageLocale,
): string | undefined {
  const id = readRequestFailureId(facts);
  if (!id) {
    return undefined;
  }
  return locale === "de"
    ? GERMAN_REQUEST_FAILURE_COPY[id]
    : formatLegacyRequestFailureText(REQUEST_FAILURE_COPY[id]);
}

function readRequestFailureId({
  reason,
  status,
  code,
  providerRuntimeFailureKind,
}: RequestFailureFacts): RequestFailureId | undefined {
  const id = readStoredRequestFailureId(
    reason === "timeout" && (status ?? 0) >= 500 ? "server_error" : reason,
    code,
  );
  return id === "timeout" &&
    (providerRuntimeFailureKind === "connection" || providerRuntimeFailureKind === "dns")
    ? "connection"
    : id;
}

function readProviderRunFailureShape(
  observation: unknown,
  available?: ProviderRunFailureCapabilities,
) {
  const facts = asOptionalRecord(observation);
  const code = facts?.providerErrorCode ?? facts?.code;
  const policy = formatProviderCyberPolicyText(code);
  if (policy) {
    return { kind: "text", title: policy } as const;
  }
  const id = readRequestFailureId({
    reason: facts?.failoverReason,
    status: typeof facts?.httpStatus === "number" ? facts.httpStatus : undefined,
    providerRuntimeFailureKind: facts?.providerRuntimeFailureKind,
    code,
  });
  if (!id) {
    return undefined;
  }
  const modelTitle = readProviderModelsTitle(id);
  const modelsTitle = modelTitle && available?.openModelsAvailable?.() ? modelTitle : undefined;
  const inlineTitle = readTypedProviderInlineTitle(id);
  if (inlineTitle) {
    return { kind: "text", title: inlineTitle } as const;
  }
  switch (id) {
    case "free_tier_client_restricted":
      return modelsTitle || available?.chooseModelAvailable
        ? ({ kind: "card", id, modelsTitle } as const)
        : ({ kind: "text", title: FREE_TIER_INLINE_TITLE } as const);
    case "auth":
    case "auth_permanent":
    case "rate_limit":
    case "billing": {
      const provider = readStringValue(facts?.provider) ?? "unknown";
      if (provider) {
        return { kind: "provider", id, modelsTitle, provider, facts } as const;
      }
      return id === "billing"
        ? ({ kind: "card", id, modelsTitle: undefined } as const)
        : ({ kind: "text", title: REQUEST_FAILURE_COPY[id].title } as const);
    }
    default:
      return { kind: "card", id, modelsTitle } as const;
  }
}

/** Existing chat.errorDetail and recorded cause/observation carry these same facts. */
export function readProviderRunFailurePresentation(
  observation: unknown,
  options?: Pick<
    NonNullable<Parameters<typeof resolveProviderFailureNotice>[1]>,
    "names" | "locale" | "timeZone" | "nowMs"
  > &
    ProviderRunFailureCapabilities,
): ProviderRunFailurePresentation | undefined {
  const shape = readProviderRunFailureShape(observation, options);
  if (!shape) {
    return undefined;
  }
  if (shape.kind === "text") {
    return { title: shape.title };
  }
  const { id, modelsTitle } = shape;
  const openModels = modelsTitle ? (["open_models"] as const) : [];
  if (shape.kind === "provider") {
    const { provider, facts } = shape;
    const { sentence } = resolveProviderFailureNotice(
      {
        provider,
        model: readStringValue(facts?.model),
        failoverReason: shape.id,
        rateLimitResetAt:
          typeof facts?.rateLimitResetAt === "number" ? facts.rateLimitResetAt : undefined,
      },
      { ...options, surface: "control-ui" },
    );
    switch (shape.id) {
      case "rate_limit":
        return { title: "Rate limit reached", description: sentence, recoveries: ["choose_model"] };
      case "billing":
        return {
          title: PROVIDER_MODELS_TITLES.billing,
          description: sentence,
          recoveries: ["choose_model", ...openModels],
        };
      case "auth":
        return modelsTitle
          ? { title: modelsTitle, description: sentence, recoveries: openModels }
          : { title: sentence };
      case "auth_permanent":
        return {
          title: PROVIDER_MODELS_TITLES.auth_permanent,
          description: sentence,
          ...(openModels.length ? { recoveries: openModels } : {}),
        };
    }
  }
  if (id === "free_tier_client_restricted") {
    return {
      title: PROVIDER_MODELS_TITLES.free_tier_client_restricted,
      description: FREE_TIER_INLINE_TITLE,
      recoveries: [
        ...(options?.chooseModelAvailable ? (["choose_model"] as const) : []),
        ...openModels,
      ],
    };
  }
  const {
    legacyTitle: _legacyTitle,
    legacyDescription: _legacyDescription,
    ...presentation
  } = REQUEST_FAILURE_COPY[id];
  return modelsTitle && presentation.description
    ? { ...presentation, recoveries: openModels }
    : presentation;
}
