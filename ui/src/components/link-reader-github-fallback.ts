import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import { t } from "../i18n/index.ts";
import { registerLinkReaderEnglish } from "../i18n/locales/en-link-reader.ts";
import { showToast } from "../lib/toast.ts";
import { linkReaderErrorMessage } from "./link-reader-error.ts";
import type { GitHubFallback } from "./panel-toggle-contract.ts";

registerLinkReaderEnglish();

export function openGitHubFallback({ doc, href }: GitHubFallback, error?: unknown): void {
  const reason = error instanceof GatewayRequestError ? error.message : "";
  const guidance =
    /^(GitHub request timed out|GitHub API rate limit exceeded|GitHub access denied|GitHub identity verification is rate limited|GitHub identity changed|The effective GitHub identity could not be verified)\b/.test(
      reason,
    )
      ? linkReaderErrorMessage(error)
      : /reconnect the (?:agent's )?GitHub identity/i.test(reason)
        ? t("linkReader.reconnectGitHub")
        : reason.includes("gateway.controlUi.github.token")
          ? t("linkReader.checkGitHubToken")
          : undefined;
  const link = doc?.links.item(0);
  if (doc?.defaultView && !doc.defaultView.closed) {
    const destination = link ?? doc.createElement("a");
    destination.href = href;
    destination.rel = "noreferrer";
    destination.click();
    if (guidance) {
      showToast({
        severity: "info",
        message: guidance,
        durationMs: error instanceof GatewayRequestError && error.retryable ? undefined : null,
        dedupeKey: "github-reader-recovery",
      });
    }
  } else {
    const action = document.createElement("a");
    action.href = href;
    action.target = "_blank";
    action.rel = "noopener noreferrer";
    action.dataset.linkReaderExternal = "";
    action.textContent = t("linkReader.openExternal", { provider: "GitHub" });
    const message = document.createElement("span");
    message.append(t("linkReader.githubOpenBlocked"), " ", action);
    if (guidance) {
      message.append(" ", guidance);
    }
    showToast({ severity: "info", message, durationMs: null });
  }
}
