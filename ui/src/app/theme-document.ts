import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeUiAppearancePreference } from "../../../packages/gateway-protocol/src/schema/ui-appearance-preferences.ts";
import {
  CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
  type ControlUiBootstrapConfig,
} from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { configuredUiDevGateway } from "../dev-gateway.ts";
import { getSafeLocalStorage } from "../local-storage.ts";
import { resolveControlUiDocumentMode } from "./approval-deep-link.ts";
import { readCredentialBootRecord } from "./boot-record.credentials.ts";
import { resolveControlUiPaths } from "./browser.ts";
import { parseImportedCustomTheme } from "./custom-theme.ts";
import { documentPreferencesForConnection } from "./document-preferences.ts";
import { normalizeNativeClientMetadata, readNativeControlAuth } from "./native-control-auth.ts";
import { nativeEmbedHost } from "./native-web-chrome.ts";
import { hasEmbedderTransport, isRemoteControlUiIngress } from "./remote-ingress.ts";
import { reconcilePreference, retainedPreferenceSuperseded } from "./server-prefs-decision.ts";
import {
  LAST_SEEN_KEY,
  PENDING_KEY,
  RETAINED_LOCAL_KEY,
  readStorage,
} from "./server-prefs-storage-access.ts";
import {
  deriveDefaultGatewayUrl,
  loadSessionToken,
  selectSettingsSource,
} from "./settings-source.ts";
import { resolveStartupCatalogTheme } from "./theme-definition.ts";
import { THEME_PREFS, type ThemePreferences } from "./theme-preferences.ts";
import { applyThemePalette } from "./theme-presentation.ts";
import { parseThemeSelection, syncThemePaletteStylesheet } from "./theme.ts";

function initializeDocumentTheme(): void {
  const storage = getSafeLocalStorage();
  const remote = isRemoteControlUiIngress();
  const defaults = deriveDefaultGatewayUrl();
  const [basePath, resourceBasePath] = resolveControlUiPaths(location.pathname);
  const documentMode = resolveControlUiDocumentMode(location.pathname, basePath);
  const hash = new URLSearchParams(location.hash.replace(/^#/, ""));
  const query = new URLSearchParams(location.search);
  const { auth: nativeAuth } = readNativeControlAuth(location.hash, remote);
  const nativeTarget = normalizeOptionalString(nativeAuth?.gatewayUrl);
  const target =
    nativeTarget ?? (remote ? defaults.effectiveUrl : configuredUiDevGateway()?.gatewayUrl);
  let source: ReturnType<typeof selectSettingsSource> = null;
  try {
    source = selectSettingsSource(storage, target);
  } catch {}
  const stored = source?.parsed;
  const gatewayUrl =
    target ??
    (documentMode ? defaults.effectiveUrl : undefined) ??
    (source?.gatewayUrl === defaults.pageUrl ? defaults.effectiveUrl : source?.gatewayUrl) ??
    defaults.effectiveUrl;
  const nativeIOS = nativeEmbedHost()?.platform === "ios";
  if (nativeIOS) {
    document.documentElement.classList.add("openclaw-native-ios");
  }
  const customTheme = parseImportedCustomTheme(stored?.customTheme) ?? undefined;
  const selected = parseThemeSelection(stored?.theme, stored?.themeMode);
  const settings: ThemePreferences = {
    theme: selected.theme === "custom" && !customTheme ? "claw" : selected.theme,
    themeMode: selected.mode,
    customTheme,
  };
  const documentConfig = safeParseJson(
    document.documentElement.getAttribute(CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE) ?? "",
  ) as ControlUiBootstrapConfig | null;
  const urlTarget = normalizeOptionalString(query.get("gatewayUrl") ?? hash.get("gatewayUrl"));
  let token = remote ? "" : loadSessionToken(gatewayUrl);
  const nativeToken = normalizeOptionalString(nativeAuth?.token);
  if (nativeAuth?.nativeConnectAuth === true || nativeAuth?.token === null || nativeToken) {
    token = nativeAuth?.nativeConnectAuth === true ? "" : (nativeToken ?? "");
  }
  const urlToken = remote
    ? undefined
    : normalizeOptionalString(hash.get("token") ?? query.get("token"));
  if (urlToken && (!urlTarget || urlTarget === gatewayUrl)) {
    token = urlToken;
  }
  const preferences = documentPreferencesForConnection({
    preferences:
      documentConfig?.basePath.replace(/\/$/, "") === resourceBasePath
        ? documentConfig.preferences
        : undefined,
    gatewayUrl,
    resourceBasePath,
    token,
    password: nativeAuth?.nativeConnectAuth === true ? undefined : nativeAuth?.password,
    native: Boolean(
      normalizeNativeClientMetadata(nativeAuth?.client) ||
      (nativeAuth?.nativeConnectAuth === true && nativeTarget),
    ),
  });
  if (preferences) {
    const scope = preferences.profileId
      ? `${gatewayUrl}:profile:${preferences.profileId}`
      : gatewayUrl;
    const read = (root: string) =>
      asOptionalRecord(safeParseJson(readStorage(root, scope) ?? "")) ?? {};
    const lastSeen = read(LAST_SEEN_KEY);
    const pending = read(PENDING_KEY);
    const retained = read(RETAINED_LOCAL_KEY);
    const config = asOptionalRecord(asOptionalRecord(preferences.config?.ui)?.prefs) ?? {};
    const profileReady = Boolean(preferences.profileId && preferences.entries);
    for (const key of ["theme", "themeMode"] as const) {
      const spec = THEME_PREFS[key];
      const configValue = spec.extract(config[key]);
      const profileValue = normalizeUiAppearancePreference(
        `ui.${key}`,
        preferences.entries?.[`ui.${key}`],
      );
      const value = profileValue ?? configValue;
      const retainedEntry = asOptionalRecord(retained[key]);
      const superseded =
        profileReady &&
        retainedPreferenceSuperseded(
          retainedEntry?.state === "confirmed" ? "confirmed" : "pending",
          value,
          lastSeen[key],
        );
      const next = reconcilePreference({
        ready: !preferences.profileId || profileReady,
        appearance: true,
        restore: profileReady,
        scopeChanged: false,
        firstSnapshot: !Object.keys(lastSeen).length,
        pending: Object.hasOwn(pending, key),
        pendingValue: pending[key],
        retained: superseded ? undefined : retainedEntry,
        configValue,
        value,
        hasValue: value !== undefined,
        previous: lastSeen[key],
        hadPrevious: Object.hasOwn(lastSeen, key),
        canReset: true,
        extract: spec.extract,
      });
      if (next === undefined || (key === "theme" && next === "custom" && !customTheme)) {
        continue;
      }
      Object.assign(
        settings,
        key === "theme"
          ? THEME_PREFS.theme.write(THEME_PREFS.theme.extract(next))
          : THEME_PREFS.themeMode.write(THEME_PREFS.themeMode.extract(next)),
      );
    }
  }
  if (nativeIOS) {
    Object.assign(settings, { theme: "claw", themeMode: "system", customTheme: undefined });
  }
  const bootRecord =
    !documentMode && !remote && !hasEmbedderTransport() && !nativeIOS && !urlTarget
      ? readCredentialBootRecord({
          gatewayUrl,
          token,
          bootstrapToken: hash.get("bootstrapToken") ?? "",
          password: nativeAuth?.password ?? "",
        })
      : null;
  const catalogTheme = resolveStartupCatalogTheme(settings.theme, preferences, bootRecord);
  applyThemePalette(settings, catalogTheme?.value);
  syncThemePaletteStylesheet(settings.theme, () => {}, true);
  if (
    stored &&
    typeof stored.navWidth === "number" &&
    stored.navWidth >= 240 &&
    stored.navWidth <= 400
  ) {
    document.documentElement.style.setProperty("--openclaw-boot-nav-width", `${stored.navWidth}px`);
  }
  if (stored?.chatSendShortcut === "modifier-enter") {
    document.documentElement.setAttribute("data-openclaw-boot-send-shortcut", "modifier");
  }
}

try {
  initializeDocumentTheme();
} catch {}
