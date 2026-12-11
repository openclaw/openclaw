import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import {
  FAILURE_CAUSES,
  isProviderFailureReason,
  type ProviderFailureReason,
  type ProviderFailureRecovery,
} from "./failure-causes.js";
export type { ProviderFailureRecovery } from "./failure-causes.js";

/** Facts from the failure classifier, not a second classifier of the displayed text. */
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

/** Presentation returned by the settings owner, not a second registry of destinations. */
export type ProviderFailureSetting = {
  /** Verb phrase used as the link label, e.g. "set up a fallback model". */
  label: string;
  /** Human location used when there is no externally reachable Gateway address. */
  place: string;
  url?: string;
};

export type ProviderFailureNotice = {
  sentence: string;
  /** An action opens a control or offers a chat command; it never sends the failed message. */
  recovery?: ProviderFailureRecovery;
  setting?: ProviderFailureSetting;
};

/** Shared by channel notices and the Control UI; clients draw controls, not command prose. */
export function resolveProviderFailureNotice(
  failure: ProviderFailure,
  options: {
    /** Authored names from the provider/model owners; never pass raw ids as a fallback. */
    names?: { provider?: string; model?: string };
    surface?: "control-ui";
    allowedRecovery?: readonly ProviderFailureRecovery[];
    setting?: ProviderFailureSetting;
    nowMs?: number;
    locale?: string;
    timeZone?: string;
  } = {},
): ProviderFailureNotice {
  const cause = FAILURE_CAUSES[failure.failoverReason];
  let deadline = "";
  const resetAt = asDateTimestampMs(failure.rateLimitResetAt);
  if (
    failure.failoverReason === "rate_limit" &&
    resetAt !== undefined &&
    resetAt > (options.nowMs ?? Date.now()) + 60_000
  ) {
    try {
      const reset = new Intl.DateTimeFormat(options.locale ?? "en", {
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
        timeZone: options.timeZone ?? "UTC",
      }).format(resetAt);
      deadline = " until " + reset;
    } catch {
      // An invalid display preference must not suppress the cause sentence.
    }
  }
  const values = {
    provider: options.names?.provider || "the model provider",
    model: options.names?.model || "the selected model",
    deadline,
  };
  const template =
    options.surface === "control-ui" && "controlUiSentence" in cause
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

/** One grammar for rich links, plain addresses, and words-only notices. */
export function renderProviderFailureChannelText(
  notice: ProviderFailureNotice,
  linkStyle: "anchor" | "address" = "address",
): string {
  const step = notice.recovery && CHANNEL_RECOVERY[notice.recovery];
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
      : label + " in " + setting.place);
  const recovery = [step, link].filter(Boolean).join(", or ");
  const text =
    notice.sentence + (recovery ? " " + recovery[0]!.toUpperCase() + recovery.slice(1) + "." : "");
  return linkStyle === "anchor" ? "> " + text : text;
}
