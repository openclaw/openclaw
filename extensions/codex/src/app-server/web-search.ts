import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { buildHostnameAllowlistPolicyFromSuffixAllowlist } from "openclaw/plugin-sdk/ssrf-policy";
import {
  normalizeOptionalString,
  normalizeUniqueTrimmedStringList,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type { JsonObject } from "./protocol.js";

export type CodexWebSearchPlan = {
  kind: "native-hosted" | "managed" | "disabled";
  suppressManagedWebSearch: boolean;
  threadConfig: JsonObject;
  webFetchHostnameAllowlist?: string[];
};

export type CodexNativeWebSearchSupport = "supported" | "standalone" | "unsupported" | "unknown";

const CODEX_NATIVE_WEB_SEARCH_DISABLED_CONFIG: JsonObject = {
  "features.standalone_web_search": false,
  web_search: "disabled",
};

export function buildCodexNativeWebSearchThreadConfig(
  config: OpenClawConfig | undefined,
  standalone = false,
): JsonObject {
  const nativeConfig = config?.tools?.web?.search?.openaiCodex;
  const threadConfig: JsonObject = {
    "features.standalone_web_search": standalone,
    web_search: nativeConfig?.mode === "live" ? "live" : "cached",
  };
  const allowedDomains = normalizeUniqueTrimmedStringList(nativeConfig?.allowedDomains);
  if (allowedDomains.length > 0) {
    threadConfig["tools.web_search.allowed_domains"] = allowedDomains;
  }
  if (nativeConfig?.contextSize) {
    threadConfig["tools.web_search.context_size"] = nativeConfig.contextSize;
  }
  for (const key of ["country", "region", "city", "timezone"] as const) {
    const value = normalizeOptionalString(nativeConfig?.userLocation?.[key]);
    if (value) {
      threadConfig[`tools.web_search.location.${key}`] = value;
    }
  }
  return threadConfig;
}

export function resolveCodexWebSearchPlan(params: {
  config?: OpenClawConfig;
  disableTools?: boolean;
  nativeToolSurfaceEnabled?: boolean;
  nativeProviderWebSearchSupport?: CodexNativeWebSearchSupport;
  webSearchAllowed?: boolean;
}): CodexWebSearchPlan {
  const managedPlan = (suppressManagedWebSearch: boolean): CodexWebSearchPlan => ({
    kind: suppressManagedWebSearch ? "disabled" : "managed",
    suppressManagedWebSearch,
    threadConfig: CODEX_NATIVE_WEB_SEARCH_DISABLED_CONFIG,
  });
  if (
    params.disableTools === true ||
    params.webSearchAllowed === false ||
    params.config?.tools?.web?.search?.enabled === false
  ) {
    return managedPlan(true);
  }
  const nativeConfig = params.config?.tools?.web?.search?.openaiCodex;
  const managedSearchExplicit =
    normalizeOptionalString(params.config?.tools?.web?.search?.provider) !== undefined ||
    nativeConfig?.enabled === false;
  const nativeProviderSupportsSearch =
    params.nativeProviderWebSearchSupport === undefined ||
    params.nativeProviderWebSearchSupport === "supported" ||
    params.nativeProviderWebSearchSupport === "standalone";
  const nativeSearchEnabled =
    params.nativeToolSurfaceEnabled !== false &&
    nativeProviderSupportsSearch &&
    !managedSearchExplicit;
  if (!nativeSearchEnabled) {
    const suppressManagedWebSearch =
      !managedSearchExplicit &&
      normalizeUniqueTrimmedStringList(nativeConfig?.allowedDomains).length > 0;
    return managedPlan(suppressManagedWebSearch);
  }
  return {
    kind: "native-hosted",
    suppressManagedWebSearch: true,
    threadConfig: buildCodexNativeWebSearchThreadConfig(
      params.config,
      params.nativeProviderWebSearchSupport === "standalone",
    ),
    webFetchHostnameAllowlist: buildHostnameAllowlistPolicyFromSuffixAllowlist(
      nativeConfig?.allowedDomains,
    )?.hostnameAllowlist,
  };
}
