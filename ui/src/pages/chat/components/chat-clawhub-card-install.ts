import { isGatewayProtocolResponseError } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { GatewayRequestError } from "../../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import type { ApplicationContext } from "../../../app/context.ts";
import { formatUiError, formatUiExternalText } from "../../../lib/format-error.ts";
import { canCallGatewayMethod } from "../../../lib/gateway-methods.ts";
import { readPluginCapabilityConsentError } from "../../../lib/plugins/capability-consent-error.ts";
import {
  runPluginConfigMutation,
  type PluginInstallRequest,
  type PluginMutationResult,
} from "../../../lib/plugins/index.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { showToast } from "../../../lib/toast.ts";
import { readPluginInstallPolicyWarning } from "../../plugins/install-policy-warning.ts";

// Multiple mounted recommendations can refer to the same plugin. Never cache request data.
const pending = new WeakMap<GatewayBrowserClient, Set<string>>();

export async function installPluginFromChatCard(
  context: Pick<ApplicationContext, "gateway" | "runtimeConfig">,
  client: GatewayBrowserClient,
  request: PluginInstallRequest,
  catalogId: string,
): Promise<"installed" | "review" | "retry" | "pending"> {
  const installs = pending.get(client) ?? new Set<string>();
  if (installs.has(catalogId)) {
    return "pending";
  }
  pending.set(client, installs);
  installs.add(catalogId);
  const allowed = () =>
    context.gateway.snapshot.client === client &&
    canCallGatewayMethod(context.gateway.snapshot, "plugins.install", "operator.admin");
  try {
    const { value, refreshError } = await runPluginConfigMutation(
      context.runtimeConfig,
      client,
      (admitted) => admitted.request<PluginMutationResult>("plugins.install", request),
      { canDispatch: allowed },
    );
    // The plugin page lists these beside its row; a card has no row to hold them.
    const warnings = [
      ...(value.warnings ?? []).map((warning) => formatUiExternalText(warning)),
      ...(refreshError ? [t("pluginsPage.configRefreshFailed", { error: refreshError })] : []),
    ];
    if (warnings.length && allowed()) {
      showToast({ severity: "warning", message: warnings.join("\n"), durationMs: 12_000 });
    }
    return "installed";
  } catch (error) {
    // Match plugin consent: only a correlated, unsaved rejection permits a new attempt.
    const details =
      error instanceof GatewayRequestError ? asOptionalRecord(error.details) : undefined;
    if (allowed()) {
      showToast({ severity: "error", message: formatUiError(error) });
    }
    return isGatewayProtocolResponseError(error) &&
      !details?.persistence &&
      !readPluginInstallPolicyWarning(error) &&
      !readPluginCapabilityConsentError(error)
      ? "retry"
      : "review";
  } finally {
    installs.delete(catalogId);
  }
}
