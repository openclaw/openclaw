import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import type { FAILOVER_REASONS } from "../../packages/gateway-protocol/src/failover-reasons.js";
import {
  CONTEXT_OVERFLOW_ERROR_TITLE,
  CONTEXT_OVERFLOW_RECOVERY_GUIDANCE,
  formatProviderCyberPolicyText,
} from "./assistant-error-format.js";
import { resolveProviderFailure, resolveProviderFailureNotice } from "./provider-failure-notice.js";
import {
  formatRunFailurePresentationText,
  type RunFailurePresentation,
  type RunFailureRecovery,
} from "./run-failure-notice.js";

type FailoverReason = (typeof FAILOVER_REASONS)[number];
/** The existing wire fields distinguish an inline sentence from a card. Only cards have actions. */
type ProviderRunFailurePresentation = { title: string } & (
  | { description?: never; recoveries?: never }
  | { description: string; recoveries?: readonly RunFailureRecovery[] }
);
type RequestFailureCopy = ProviderRunFailurePresentation & {
  legacyTitle?: string;
  legacyDescription?: string;
};

export const ERROR_DETAILS_HINT =
  "For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow` in your terminal.";
export const API_KEY_EXPIRED_ERROR_CODE = "api_key_expired";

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
const REQUEST_FAILURE_COPY = new Map<string, RequestFailureCopy | undefined>(
  Object.entries({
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
    timeout: {
      title: "The request took too long.",
      description: "Check the conversation for any completed work before trying again.",
      recoveries: ["retry"],
    },
    tls_certificate: {
      title: "Couldn't connect securely to the AI service.",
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
    no_error_details: undefined,
    unclassified: undefined,
    unknown: undefined,
  } satisfies Record<FailoverReason, RequestFailureCopy | undefined>),
);

const API_KEY_EXPIRED_COPY: RequestFailureCopy = {
  title: "API key expired",
  description: "Create a new key with your model provider and replace the one OpenClaw uses.",
  legacyTitle: "Your API key has expired.",
};
const API_KEY_REJECTED_COPY: RequestFailureCopy = {
  title: "API key rejected",
  description: "Check or replace the key OpenClaw uses.",
  legacyTitle: "The model provider rejected your API key.",
};
const FREE_TIER_CLIENT_RESTRICTED_COPY: RequestFailureCopy = {
  title: "You can use this model’s free tier only in the model provider’s own app.",
};
const ITEM_CONFLICT_COPY: RequestFailureCopy = {
  title: "Conversation state unavailable",
  description: "The AI service could not recover its saved state for this conversation.",
  legacyTitle: "The AI service could not recover saved conversation state (item_conflict).",
  legacyDescription:
    "Retry this turn. If it still fails, run /compact or choose another model, and share the Gateway logs with the operator.",
  recoveries: ["retry", "choose_model"],
};

function formatLegacyRequestFailureText(copy: RequestFailureCopy): string {
  return formatRunFailurePresentationText({
    title: copy.legacyTitle ?? copy.title,
    description: copy.legacyDescription ?? copy.description,
  });
}

export const PROVIDER_SCHEMA_REJECTION_USER_TEXT =
  formatLegacyRequestFailureText(FORMAT_REJECTION_COPY);
export const API_KEY_EXPIRED_USER_TEXT = formatLegacyRequestFailureText(API_KEY_EXPIRED_COPY);
export const ITEM_CONFLICT_USER_TEXT = `⚠️ ${formatLegacyRequestFailureText(ITEM_CONFLICT_COPY)}`;
export const ASSISTANT_REQUEST_FAILURE_COPY = [...REQUEST_FAILURE_COPY.values()].flatMap((copy) =>
  copy ? [formatLegacyRequestFailureText(copy)] : [],
);

type RequestFailureFacts = {
  reason?: unknown;
  status?: number;
  code?: unknown;
};

function resolveRequestFailureCopy(facts: RequestFailureFacts): RequestFailureCopy | undefined {
  if (facts.code === API_KEY_EXPIRED_ERROR_CODE) {
    return API_KEY_EXPIRED_COPY;
  }
  if (facts.code === "api_key_rejected") {
    return API_KEY_REJECTED_COPY;
  }
  if (facts.code === "free_tier_client_restricted") {
    return FREE_TIER_CLIENT_RESTRICTED_COPY;
  }
  if (facts.code === "item_conflict") {
    return ITEM_CONFLICT_COPY;
  }
  const reason =
    facts.reason === "timeout" && facts.status !== undefined && facts.status >= 500
      ? "server_error"
      : facts.reason;
  return typeof reason === "string" ? REQUEST_FAILURE_COPY.get(reason) : undefined;
}

export function renderClassifiedAssistantRequestFailureCopy(
  facts: RequestFailureFacts,
): string | undefined {
  const copy = resolveRequestFailureCopy(facts);
  return copy && formatLegacyRequestFailureText(copy);
}

/** Existing chat.errorDetail and recorded cause/observation carry these same facts. */
export function readProviderRunFailurePresentation(
  observation: unknown,
  options?: Pick<
    NonNullable<Parameters<typeof resolveProviderFailureNotice>[1]>,
    "names" | "locale" | "timeZone" | "nowMs"
  > & {
    /** The surface has an admitted link to this provider's settings. */
    openModelsAvailable?: () => boolean;
    chooseModelAvailable?: boolean;
  },
): ProviderRunFailurePresentation | undefined {
  const facts = asOptionalRecord(observation);
  const code = facts?.providerErrorCode ?? facts?.code;
  const openModels = () => (options?.openModelsAvailable?.() ? (["open_models"] as const) : []);
  if (
    code === "free_tier_client_restricted" &&
    (options?.chooseModelAvailable || openModels().length)
  ) {
    return {
      title: "Free tier restricted",
      description: FREE_TIER_CLIENT_RESTRICTED_COPY.title,
      recoveries: [
        ...(options?.chooseModelAvailable ? (["choose_model"] as const) : []),
        ...openModels(),
      ],
    };
  }
  const policy = formatProviderCyberPolicyText(code);
  if (policy) {
    return { title: policy };
  }
  if (
    code !== API_KEY_EXPIRED_ERROR_CODE &&
    code !== "api_key_rejected" &&
    code !== "free_tier_client_restricted" &&
    code !== "item_conflict"
  ) {
    const failure = resolveProviderFailure({
      provider: readStringValue(facts?.provider) ?? "unknown",
      model: readStringValue(facts?.model),
      failoverReason: readStringValue(facts?.failoverReason),
      rateLimitResetAt:
        typeof facts?.rateLimitResetAt === "number" ? facts.rateLimitResetAt : undefined,
    });
    if (failure) {
      const { sentence } = resolveProviderFailureNotice(failure, {
        ...options,
        surface: "control-ui",
      });
      switch (failure.failoverReason) {
        case "rate_limit":
          return {
            title: "Rate limit reached",
            description: sentence,
            recoveries: ["choose_model"],
          };
        case "billing":
          return {
            title: "Billing problem",
            description: sentence,
            recoveries: ["choose_model", ...openModels()],
          };
        case "auth":
          return options?.openModelsAvailable?.()
            ? { title: "Sign-in failed", description: sentence, recoveries: ["open_models"] }
            : { title: sentence };
        case "auth_permanent":
          return {
            title: "Account rejected",
            description: sentence,
            ...(openModels().length ? { recoveries: openModels() } : {}),
          };
      }
    }
  }
  const copy = resolveRequestFailureCopy({
    reason: facts?.failoverReason,
    status: typeof facts?.httpStatus === "number" ? facts.httpStatus : undefined,
    code,
  });
  if (!copy) {
    return undefined;
  }
  const {
    legacyTitle: _legacyTitle,
    legacyDescription: _legacyDescription,
    ...presentation
  } = copy;
  if (
    (code === API_KEY_EXPIRED_ERROR_CODE || code === "api_key_rejected") &&
    presentation.description &&
    openModels().length
  ) {
    return {
      title: presentation.title,
      description: presentation.description,
      recoveries: openModels(),
    };
  }
  return presentation;
}
