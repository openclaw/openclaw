import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import {
  FAILURE_CAUSES,
  isProviderFailureReason,
  type ProviderFailureReason,
  type ProviderFailureRecovery,
} from "./failure-causes.js";
import type { MessageLocale } from "./message-locale.js";
export type { ProviderFailureRecovery } from "./failure-causes.js";

export type ProviderFailure = {
  provider: string;
  model?: string;
  failoverReason: ProviderFailureReason;
  rateLimitResetAt?: number;
};

export function resolveProviderFailure(facts: {
  provider?: string;
  model?: string;
  failoverReason?: string | null;
  rateLimitResetAt?: number;
}): ProviderFailure | undefined {
  const { provider, model, failoverReason, rateLimitResetAt } = facts;
  return provider && isProviderFailureReason(failoverReason)
    ? {
        provider,
        failoverReason,
        ...(model && { model }),
        ...(rateLimitResetAt !== undefined && { rateLimitResetAt }),
      }
    : undefined;
}

export type ProviderFailureSetting = {
  label: string;
  place: string;
  url?: string;
};

export type ProviderFailureNotice = {
  sentence: string;
  recovery?: ProviderFailureRecovery;
  setting?: ProviderFailureSetting;
};

const GERMAN_FAILURE_SENTENCES = {
  rate_limit: "{provider} begrenzt die Anfragen an {model}{deadline}.",
  billing: "{provider} meldet ein Abrechnungsproblem mit dem Konto, das OpenClaw verwendet.",
  auth: "OpenClaw konnte sich bei {provider} nicht anmelden.",
  auth_permanent: "{provider} akzeptiert das Konto, das OpenClaw verwendet, nicht.",
} satisfies Record<ProviderFailureReason, string>;

export function resolveProviderFailureNotice(
  failure: ProviderFailure,
  options: {
    names?: { provider?: string; model?: string };
    surface?: "control-ui";
    allowedRecovery?: readonly ProviderFailureRecovery[];
    setting?: ProviderFailureSetting;
    nowMs?: number;
    locale?: string;
    messageLocale?: MessageLocale;
    timeZone?: string;
  } = {},
): ProviderFailureNotice {
  const german = options.messageLocale === "de";
  const cause = FAILURE_CAUSES[failure.failoverReason];
  let deadline = "";
  const resetAt = asDateTimestampMs(failure.rateLimitResetAt);
  if (
    failure.failoverReason === "rate_limit" &&
    resetAt !== undefined &&
    resetAt > (options.nowMs ?? Date.now()) + 60_000
  ) {
    try {
      const reset = new Intl.DateTimeFormat(options.locale ?? options.messageLocale ?? "en", {
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
        timeZone: options.timeZone ?? "UTC",
      }).format(resetAt);
      deadline = (german ? " bis " : " until ") + reset;
    } catch {}
  }
  const values = {
    provider:
      options.names?.provider ||
      (german
        ? failure.failoverReason === "auth"
          ? "dem Modellanbieter"
          : "Der Modellanbieter"
        : "the model provider"),
    model: options.names?.model || (german ? "das ausgewählte Modell" : "the selected model"),
    deadline,
  };
  const template = german
    ? GERMAN_FAILURE_SENTENCES[failure.failoverReason]
    : options.surface === "control-ui" && "controlUiSentence" in cause
      ? cause.controlUiSentence
      : cause.sentence;
  const sentence = template.replace(
    /\{(provider|model|deadline)\}/gu,
    (_, key: keyof typeof values) => values[key],
  );
  return {
    sentence: sentence.replace(/^the (model provider|selected model)\b/u, "The $1"),
    ...(options.allowedRecovery?.includes(cause.recovery) ? { recovery: cause.recovery } : {}),
    ...(options.setting ? { setting: options.setting } : {}),
  };
}

const CHANNEL_RECOVERY: Record<ProviderFailureRecovery, string> = {
  switch_model: "send /model to choose another model",
  sign_in: "send /login to sign in again",
};

const GERMAN_CHANNEL_RECOVERY: Record<ProviderFailureRecovery, string> = {
  switch_model: "sende /model, um ein anderes Modell auszuwählen",
  sign_in: "sende /login, um dich erneut anzumelden",
};

export function renderProviderFailureChannelText(
  notice: ProviderFailureNotice,
  linkStyle: "anchor" | "address" = "address",
  messageLocale?: MessageLocale,
): string {
  const german = messageLocale === "de";
  const steps = german ? GERMAN_CHANNEL_RECOVERY : CHANNEL_RECOVERY;
  const step = notice.recovery && steps[notice.recovery];
  const setting = notice.setting;
  const label =
    setting &&
    (step ? setting.label : setting.label.charAt(0).toUpperCase() + setting.label.slice(1));
  const link =
    setting &&
    (setting.url
      ? linkStyle === "anchor"
        ? "[" + label + "](<" + setting.url + ">)"
        : label + ": " + setting.url
      : german
        ? label + " (" + setting.place + ")"
        : label + " in " + setting.place);
  const recovery = [step, link].filter(Boolean).join(german ? ", oder " : ", or ");
  const text =
    notice.sentence + (recovery ? " " + recovery[0]!.toUpperCase() + recovery.slice(1) + "." : "");
  return linkStyle === "anchor" ? "> " + text : text;
}
