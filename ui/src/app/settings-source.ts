import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { gatewayOriginScope } from "../../../packages/gateway-client/src/gateway-origin-scope.ts";
import { CONTROL_UI_TOKEN_SESSION_KEY_PREFIX } from "../../../src/shared/control-ui-storage.js";
import { configuredUiDevGateway } from "../dev-gateway.ts";
import { getSafeSessionStorage } from "../local-storage.ts";
import { resolveControlUiPaths } from "./browser.ts";
import { isRemoteControlUiIngress } from "./remote-ingress.ts";
import type { UiSettings } from "./settings-contract.ts";
export type ScopedSessionSelection = {
  sessionKey: string;
  lastActiveSessionKey: string;
  selectedAgentId?: string;
};

export type ProfileNavigation = {
  railShortcuts?: string[];
};
export type PersistedUiSettings = Omit<
  UiSettings,
  | "token"
  | "sessionKey"
  | "lastActiveSessionKey"
  | "selectedAgentId"
  | "navCollapsed"
  | "sidebarEntries"
  | "background"
> &
  Partial<ProfileNavigation> & {
    token?: never;
    sessionsByGateway?: Record<string, ScopedSessionSelection>;
    navigationByProfile?: Record<string, Partial<ProfileNavigation> & Record<string, unknown>>;
    sidebarEntries?: unknown;
    sidebarPinnedRoutes?: unknown;
    personalSessionGroups?: unknown;
  };

export type PersistedSettingsSource = {
  gatewayUrl: string;
  parsed: PersistedUiSettings;
  available: boolean;
};

type SettingsStorageFallback = {
  key: string;
  record: PersistedUiSettings;
  pendingNavigation: Record<string, ProfileNavigation> | null;
};

const SETTINGS_KEY_PREFIX = "openclaw.control.settings.v1:";
export const LEGACY_SETTINGS_KEY = "openclaw.control.settings.v1";
const CURRENT_GATEWAY_SELECTION_KEY_PREFIX = "openclaw.control.currentGateway.v1:";
export const LEGACY_TOKEN_SESSION_KEY = "openclaw.control.token.v1";

export function settingsKeyForGateway(gatewayUrl: string): string {
  return `${SETTINGS_KEY_PREFIX}${gatewayOriginScope(gatewayUrl)}`;
}

export function currentGatewaySelectionKeyForPage(pageUrl: string): string {
  return `${CURRENT_GATEWAY_SELECTION_KEY_PREFIX}${gatewayOriginScope(pageUrl)}`;
}

export function deriveDefaultGatewayUrl(): { pageUrl: string; effectiveUrl: string } {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const basePath = resolveControlUiPaths(location.pathname)[0];
  const pageUrl = `${proto}://${location.host}${basePath}`;
  const devGateway = configuredUiDevGateway();
  if (devGateway) {
    return { pageUrl, effectiveUrl: devGateway.gatewayUrl };
  }
  if (isRemoteControlUiIngress() || globalThis.OPENCLAW_UI_DEV_SERVER !== true) {
    return { pageUrl, effectiveUrl: pageUrl };
  }
  const hostname = location.hostname;
  const host = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  return { pageUrl, effectiveUrl: `${proto}://${host}:18789` };
}

export const settingsStorageState: { fallback: SettingsStorageFallback | null } = {
  fallback: null,
};

export function readSettingsForGateway(
  storage: Storage | null,
  targetUrl: string,
): PersistedSettingsSource | null {
  const key = settingsKeyForGateway(targetUrl);
  const cached = settingsStorageState.fallback?.key === key ? settingsStorageState.fallback : null;
  let scoped: PersistedUiSettings | null | undefined;
  try {
    if (!storage && cached) {
      return { gatewayUrl: targetUrl, parsed: cached.record, available: false };
    }
    scoped = safeParseJson(storage?.getItem(key) ?? "") as PersistedUiSettings | null | undefined;
  } catch (error) {
    if (!cached) {
      throw error;
    }
    return { gatewayUrl: targetUrl, parsed: cached.record, available: false };
  }
  const storedUrl = normalizeOptionalString(scoped?.gatewayUrl);
  if (storedUrl && gatewayOriginScope(storedUrl) !== gatewayOriginScope(targetUrl)) {
    scoped = null;
  }
  if (cached?.pendingNavigation) {
    scoped = {
      ...scoped,
      ...cached.record,
      navigationByProfile: {
        ...scoped?.navigationByProfile,
        ...Object.fromEntries(
          Object.entries(cached.pendingNavigation).map(([id, pending]) => [
            id,
            { ...scoped?.navigationByProfile?.[id], ...pending },
          ]),
        ),
      },
    };
  }
  if (!scoped) {
    if (cached) {
      settingsStorageState.fallback = null;
    }
    return null;
  }
  const record = { ...scoped, gatewayUrl: normalizeOptionalString(scoped.gatewayUrl) ?? targetUrl };
  if (cached || !settingsStorageState.fallback?.pendingNavigation) {
    settingsStorageState.fallback = {
      key,
      record,
      pendingNavigation: cached?.pendingNavigation ?? null,
    };
  }
  return {
    gatewayUrl: record.gatewayUrl,
    parsed: record,
    available: Boolean(storage),
  };
}

export function tokenSessionKeyForGateway(gatewayUrl: string): string {
  return `${CONTROL_UI_TOKEN_SESSION_KEY_PREFIX}${gatewayOriginScope(gatewayUrl)}`;
}

export function loadSessionToken(gatewayUrl: string): string {
  try {
    const storage = getSafeSessionStorage();
    if (!storage) {
      return "";
    }
    storage.removeItem(LEGACY_TOKEN_SESSION_KEY);
    const token = storage.getItem(tokenSessionKeyForGateway(gatewayUrl));
    return normalizeOptionalString(token) ?? "";
  } catch {
    return "";
  }
}

export function selectSettingsSource(storage: Storage | null, targetGatewayUrl?: string) {
  const { pageUrl, effectiveUrl } = deriveDefaultGatewayUrl();
  let selectedGatewayUrl = targetGatewayUrl;
  if (!selectedGatewayUrl) {
    try {
      selectedGatewayUrl = normalizeOptionalString(
        storage?.getItem(currentGatewaySelectionKeyForPage(pageUrl)),
      );
    } catch {
      selectedGatewayUrl = settingsStorageState.fallback?.record.gatewayUrl;
    }
  }
  return (
    (selectedGatewayUrl ? readSettingsForGateway(storage, selectedGatewayUrl) : null) ??
    (targetGatewayUrl ? null : readSettingsForGateway(storage, effectiveUrl))
  );
}
