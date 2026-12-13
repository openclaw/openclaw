import { classifyProviderFailoverSignalWithPlugin } from "../../plugins/provider-failover.js";
import type { ProviderPlugin } from "../../plugins/provider-plugin.types.js";
import type { ProviderFailoverErrorContext } from "../../plugins/provider-transport.types.js";
import { normalizeProviderFailoverReason, type ProviderFailoverReason } from "./signal.js";
type ProviderSpecificErrorContext = ProviderFailoverErrorContext & {
  providerPlugin?: PreparedProviderFailoverOwner | null;
};
export type PreparedProviderFailoverOwner = Pick<
  ProviderPlugin,
  | "id"
  | "matchesContextOverflowError"
  | "matchesPrimaryResponseContextOverflow"
  | "matchesRequestScopedPaymentError"
  | "classifyFailoverReason"
  | "formatUserFacingError"
>;

export function classifyProviderPluginError(
  context: ProviderSpecificErrorContext,
): ProviderFailoverReason | null {
  const { providerPlugin, ...providerContext } = context;
  // Presentation has no provider owner; explicit absence must not trigger discovery.
  if (providerPlugin === null) {
    return null;
  }
  if (providerPlugin) {
    const ownedContext = { ...providerContext, provider: providerPlugin.id };
    if (ownedContext.responseErrorCode !== undefined) {
      return providerPlugin.matchesPrimaryResponseContextOverflow?.(
        ownedContext.responseErrorCode,
      ) === true
        ? "context_overflow"
        : null;
    }
    if (providerPlugin.matchesContextOverflowError?.(ownedContext)) {
      return "context_overflow";
    }
    return (
      normalizeProviderFailoverReason(providerPlugin.classifyFailoverReason?.(ownedContext)) ?? null
    );
  }
  return (
    classifyProviderFailoverSignalWithPlugin({
      provider: context.provider,
      context: providerContext,
    }) ?? null
  );
}
