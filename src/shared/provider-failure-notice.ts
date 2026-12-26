import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import {
  FAILURE_CAUSES,
  isProviderFailureReason,
  type ProviderFailureReason,
  type ProviderFailureRecovery,
} from "./failure-causes.js";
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

export function resolveProviderFailureNotice(
  failure: ProviderFailure,
  options: {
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
  const nowMs = options.nowMs ?? Date.now();
  if (
    failure.failoverReason === "rate_limit" &&
    resetAt !== undefined &&
    resetAt > nowMs + 60_000
  ) {
    try {
      const timeZone = options.timeZone ?? "UTC";
      const day = new Intl.DateTimeFormat("en", { timeZone });
      const reset = new Intl.DateTimeFormat(options.locale ?? "en", {
        ...(day.format(resetAt) !== day.format(nowMs) &&
          ({ month: "short", day: "numeric" } as const)),
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
        timeZone,
      }).format(resetAt);
      deadline = " until " + reset;
    } catch {}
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
