import type { ControlUiSettingId } from "../../../../src/shared/control-ui-settings/index.ts";
import type { ModelAuthStatusResult } from "../../api/types.ts";
import { pathForRoute } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { canonicalModelAuthProviderId } from "../../lib/model-auth.ts";

export type ModelProviderSettingsLink = { href: string; open: () => void };

/** Open Models, focusing a verified provider row without starting sign-in. */
export function readModelProviderSettingsLink(
  context: Pick<ApplicationContext, "basePath" | "navigate" | "settingsAgentSelection" | "gateway">,
  agentId: string,
  provider: string,
  authStatus: ModelAuthStatusResult | null | undefined,
): ModelProviderSettingsLink | undefined {
  if (!canCallGatewayMethod(context.gateway.snapshot, "models.authStatus", "operator.read")) {
    return undefined;
  }
  const cardId = canonicalModelAuthProviderId(provider);
  const providerRow =
    authStatus?.ts && !authStatus.unavailable
      ? authStatus.providers.find(
          (row) =>
            !row.nativeAuth &&
            canonicalModelAuthProviderId(row.provider) === cardId &&
            (!row.usage || canonicalModelAuthProviderId(row.usage.providerId) === cardId),
        )
      : undefined;
  const canFocusSignIn =
    providerRow &&
    authStatus?.providerCapabilities?.some(
      (capability) =>
        capability.provider === providerRow.provider &&
        capability.loginOptions?.some((option) => option.kind !== "secret"),
    );
  // ProviderRow owns this anchor; the verified row is sufficient without loading the Settings catalog.
  const settingId: ControlUiSettingId = `providers.${cardId}`;
  const hash = canFocusSignIn ? "#" + encodeURIComponent(settingId) : undefined;
  // The existing query opens a verified configured provider, not its credential editor.
  const search =
    !hash && providerRow && providerRow.status !== "missing"
      ? "?provider=" + encodeURIComponent(cardId)
      : undefined;
  return {
    href: pathForRoute("model-providers", context.basePath) + (search ?? "") + (hash ?? ""),
    open: () => {
      context.settingsAgentSelection.set(agentId);
      context.navigate("model-providers", hash ? { hash } : search ? { search } : undefined);
    },
  };
}
