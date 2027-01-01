import type { GatewayHelloOk } from "../api/gateway.ts";
import { t } from "../i18n/index.ts";
import { registerUpdateActionsEnglish } from "../i18n/locales/en-update-actions.ts";
import type { ApplicationStatusBanner } from "./update-overlay-helpers.ts";

registerUpdateActionsEnglish();

export function judgeMissingRun(
  before: GatewayHelloOk["server"],
  running: GatewayHelloOk["server"],
  wantedVersion: string | undefined,
): ApplicationStatusBanner | undefined {
  const version = running?.version;
  if (!version) {
    return undefined;
  }
  if (version !== before?.version) {
    return version === wantedVersion
      ? { tone: "info", text: t("updates.nowRunning", { version }) }
      : undefined;
  }
  return running?.buildId === before?.buildId
    ? { tone: "danger", text: t("updates.notApplied", { version }) }
    : undefined;
}
