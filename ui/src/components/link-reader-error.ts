import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import { formatUiError } from "../lib/format-error.ts";
import { t } from "../lib/reactive/i18n.ts";

export function linkReaderErrorMessage(error: unknown): string {
  return error instanceof GatewayRequestError
    ? formatUiError(error.message, t("linkReader.unavailable"))
    : t("linkReader.unavailable");
}
