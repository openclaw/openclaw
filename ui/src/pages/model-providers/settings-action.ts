import type { ControlUiSettingId } from "../../../../src/shared/control-ui-settings/index.ts";
import type { ModelAuthStatusResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { canonicalModelAuthProviderId } from "../../lib/model-auth.ts";

export type ModelProviderSettingsAction = () => void;

/** Open Models, focusing a verified provider row without starting sign-in. */
export function readModelProviderSettingsAction(
  context: Pick<ApplicationContext, "navigate" | "settingsAgentSelection" | "gateway">,
  agentId: string,
  provider: string,
  authStatus: ModelAuthStatusResult | null | undefined,
): ModelProviderSettingsAction | undefined {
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
  return () => {
    context.settingsAgentSelection.set(agentId);
    context.navigate("model-providers", hash ? { hash } : search ? { search } : undefined);
  };
}
