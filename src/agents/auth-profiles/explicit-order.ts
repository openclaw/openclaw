import { findNormalizedProviderKey } from "@openclaw/model-catalog-core/provider-id";
import type { AuthProfileStore } from "./types.js";

/** Shares stored-over-config order precedence with CLI runtime selection. */
export function resolveExplicitAuthOrderSelection(params: {
  storeOrder: AuthProfileStore["order"] | undefined;
  configuredOrder: Record<string, string[]> | undefined;
  providerKey: string;
  providerAuthKey: string;
}): {
  order: string[] | undefined;
  fromStore: boolean;
  orderKey: string | undefined;
} {
  const { storeOrder, configuredOrder, providerKey, providerAuthKey } = params;
  for (const source of [storeOrder, configuredOrder]) {
    if (!source) {
      continue;
    }
    const orderKey =
      findNormalizedProviderKey(source, providerAuthKey) ??
      (providerAuthKey === providerKey
        ? undefined
        : findNormalizedProviderKey(source, providerKey));
    if (orderKey !== undefined) {
      return { order: source[orderKey], fromStore: source === storeOrder, orderKey };
    }
  }
  return { order: undefined, fromStore: false, orderKey: undefined };
}
