import {
  projectChatErrorDetail,
  type ChatEvent,
} from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { isTimeoutError, resolveFailoverReasonFromError } from "../agents/failover-error.js";
import { renderCodexAppServerFailureCopy } from "../agents/failover/user-copy.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolvePublicLifecycleErrorNotice } from "../shared/assistant-error-format.js";
import {
  isProviderErrorDetailsEnabled,
  renderProviderErrorWithoutDetails,
  stripProviderErrorDetails,
} from "../shared/provider-run-failure-presentation.js";
import { formatForLog } from "./ws-log.js";

export function projectLifecycleChatErrorDetail(
  data: NonNullable<Parameters<typeof resolvePublicLifecycleErrorNotice>[0]>,
  notice = resolvePublicLifecycleErrorNotice(data),
) {
  if (notice?.source === "policy") {
    return undefined;
  }
  const detail = projectChatErrorDetail(data.errorObservation);
  if (notice?.source === "host" && detail) {
    delete detail.providerErrorMessagePreview;
  }
  return detail;
}

export function projectPublicLifecycleChatError(
  data: NonNullable<Parameters<typeof resolvePublicLifecycleErrorNotice>[0]>,
  terminalError: unknown,
  audience: "direct" | "speech" = "direct",
) {
  const publicNotice = resolvePublicLifecycleErrorNotice(data);
  const errorDetail = projectLifecycleChatErrorDetail(data, publicNotice);
  const showProviderDetails =
    audience === "direct" &&
    isProviderErrorDetailsEnabled(getRuntimeConfigSnapshot() ?? undefined, "direct");
  if (!showProviderDetails && errorDetail) {
    delete errorDetail.providerErrorMessagePreview;
  }
  const rawMessage =
    publicNotice?.text ?? (terminalError ? formatForLog(terminalError) : undefined);
  const errorMessage = rawMessage
    ? (renderCodexAppServerFailureCopy(rawMessage) ??
      (showProviderDetails
        ? rawMessage
        : publicNotice
          ? stripProviderErrorDetails(rawMessage)
          : audience === "speech"
            ? renderProviderErrorWithoutDetails(stripProviderErrorDetails(rawMessage), errorDetail)
            : typeof data.errorNotice === "string"
              ? stripProviderErrorDetails(data.errorNotice)
              : renderProviderErrorWithoutDetails(rawMessage, errorDetail)))
    : undefined;
  return { errorMessage, errorDetail, showProviderDetails };
}

export type ChatErrorKind = NonNullable<Extract<ChatEvent, { state: "error" }>["errorKind"]>;

const CHAT_ERROR_KINDS = new Set<ChatErrorKind>([
  "refusal",
  "timeout",
  "rate_limit",
  "context_length",
  "unknown",
]);

export function readChatErrorKind(value: unknown): ChatErrorKind | undefined {
  for (const kind of CHAT_ERROR_KINDS) {
    if (kind === value) {
      return kind;
    }
  }
  return undefined;
}

export function resolveChatErrorKindFromError(error: unknown): ChatErrorKind | undefined {
  if (error === undefined) {
    return undefined;
  }
  const message = formatErrorMessage(error).toLowerCase();
  if (
    message.includes("refusal") ||
    message.includes("content_filter") ||
    message.includes("sensitive")
  ) {
    return "refusal";
  }
  const reason = resolveFailoverReasonFromError(error);
  if (reason === "rate_limit" || reason === "overloaded") {
    return "rate_limit";
  }
  if (reason === "context_overflow") {
    return "context_length";
  }
  return isTimeoutError(error) ? "timeout" : undefined;
}
