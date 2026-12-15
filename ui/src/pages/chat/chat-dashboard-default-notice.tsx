import { insert } from "@solidjs/web";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { ErrorDetails } from "../../components/config-error.tsx";
import { CopyButton } from "../../components/solid/copy-button.tsx";
import { t } from "../../i18n/index.ts";
import { formatUiError, formatUiErrorDetails } from "../../lib/format-error.ts";
import { createDetachedRoot } from "../../lib/reactive/detached-root.ts";
import { showToast } from "../../lib/toast.ts";

export function showDashboardDefaultSaveError(anchor: Element, error?: unknown): void {
  const title = t("chat.sidePanel.defaultSaveError");
  const description =
    error == null ? undefined : formatUiError(error).trim().split(/\r?\n/u)[0] || undefined;
  const diagnostic =
    error == null || (error instanceof GatewayRequestError && error.gatewayCode === "FORBIDDEN")
      ? ""
      : formatUiErrorDetails(error).trim();
  if (!diagnostic || diagnostic === description) {
    showToast({ severity: "error", message: title, description, anchor });
    return;
  }
  createDetachedRoot((dispose) => {
    const message = anchor.ownerDocument.createDocumentFragment();
    insert(
      message,
      <>
        {title}
        <div class="app-toast__description">{description}</div>
        <ErrorDetails
          error={diagnostic}
          label={t("chat.errorDetails")}
          action={
            <CopyButton text={diagnostic} idleLabel={t("chat.copyError")} bare iconFeedback />
          }
        />
      </>,
    );
    showToast({ severity: "error", message, anchor, onDismiss: dispose });
  });
}
