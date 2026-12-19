import {
  collectErrorGraphCandidates,
  formatErrorMessage,
  readErrorCauses,
  stringifyNonErrorCause,
} from "@openclaw/normalization-core/error-coercion";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { t } from "../i18n/index.ts";
import { redactToolDetail } from "./browser-redact.ts";
import {
  isProgrammingError,
  readErrorDisplayOverride,
  reportProgrammingError,
} from "./connection-error.ts";
import {
  isArchivedSessionLabelInUseError,
  isSessionWorktreeUnavailableError,
} from "./gateway-errors.ts";

export { UserFacingError } from "./connection-error.ts";

export function formatUiError(error: unknown, fallback = ""): string {
  if (isArchivedSessionLabelInUseError(error)) {
    return t("sessionsView.archivedSessionNameInUse");
  }
  if (isSessionWorktreeUnavailableError(error)) {
    return t("sessionsView.sessionWorktreeUnavailable");
  }
  const override = readErrorDisplayOverride(error, fallback);
  if (override !== undefined) {
    return override;
  }
  let message = formatErrorMessage(error);
  for (const cause of collectErrorGraphCandidates(error, readErrorCauses)) {
    if (isProgrammingError(cause)) {
      if (typeof error === "object" && error !== null) {
        reportProgrammingError(error);
      }
      message = message.replace(` | ${cause.message}`, "");
    }
  }
  return redactToolDetail(message) || fallback;
}

export function formatUiErrorDetails(error: unknown): string {
  const message = formatErrorMessage(error);
  const details = asNullableRecord(error)?.details;
  return redactToolDetail(
    details == null ? message : `${message}\n${stringifyNonErrorCause(details)}`,
  );
}

export function formatUiExternalText(value: string | null | undefined, fallback = ""): string {
  const text = value?.trim();
  return text ? redactToolDetail(text) : fallback;
}
