import {
  builtinThemeBrandingOverrides,
  resolveThemeBranding,
} from "../../../packages/gateway-protocol/src/theme-builtin-branding.ts";
import { isThemeId } from "../../../packages/gateway-protocol/src/theme-ids.ts";
import type { ControlUiBootstrapConfig } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { createChangeListeners } from "../../../src/shared/listeners.js";
import { formatUiError } from "../lib/format-error.ts";
import { listen } from "../lib/reactive/listener.ts";
import type { BootRecord } from "./boot-record.ts";
import { subscribeWarmBootConnection } from "./bootstrap-warm-boot.ts";
import type { ApplicationGateway, ApplicationTheme, ApplicationThemePalette } from "./context.ts";
import { applyControlUiAccent, syncControlUiSystemChrome } from "./control-ui-presentation.ts";
import { nativeEmbedHost } from "./native-web-chrome.ts";
import { backgroundPreferenceStorageKey } from "./settings-background.ts";
import {
  bindUiPreferences,
  loadUiPreferences,
  patchSettings,
  settingsKeyForGateway,
  type UiPreferences,
  type UiSettings,
} from "./settings.ts";
import { syncThemeBackgroundArtwork } from "./theme-background-artwork.ts";
import { currentThemeBranding, setCurrentThemeBranding } from "./theme-branding.ts";
import type { CatalogTheme, createThemeCatalog, ThemeCatalogSnapshot } from "./theme-catalog.ts";
import { resolveStartupCatalogTheme } from "./theme-definition.ts";
import { applyThemePalette } from "./theme-presentation.ts";
import { resolveTheme, syncThemePaletteStylesheet, type ThemeMode } from "./theme.ts";
import { applyTypefaceOverrides, resolveTypefaces, syncTypefaceStylesheets } from "./typography.ts";

function themeBranding(settings: UiPreferences, catalogTheme?: CatalogTheme) {
  return (
    catalogTheme?.branding ?? resolveThemeBranding(builtinThemeBrandingOverrides(settings.theme))
  );
}

function subscribeMediaQuery(query: string, onChange: () => void): () => void {
  return listen(globalThis.matchMedia(query), "change", onChange);
}

function applyThemePresentation(settings: UiPreferences, catalogTheme?: CatalogTheme): void {
  if (typeof document === "undefined") {
    return;
  }
  const root = document.documentElement;
  const { effectiveTheme, resolvedMode } = applyThemePalette(settings, catalogTheme);
  const branding = themeBranding(settings, catalogTheme);
  syncThemeBackgroundArtwork(root, branding, resolvedMode, settings.background?.visibility);
  root.dataset.themeMascot = branding.mascot;
  if (branding.avatarHat) {
    root.dataset.themeAvatarHat = branding.avatarHat;
  } else {
    delete root.dataset.themeAvatarHat;
  }
  root.style.setProperty("--control-ui-text-scale", `${(settings.textScale ?? 100) / 100}`);
  const typefaces = resolveTypefaces(effectiveTheme, settings.fontUi, settings.fontChat);
  syncTypefaceStylesheets(typefaces);
  applyTypefaceOverrides(settings.fontUi, settings.fontChat);
  applyControlUiAccent(settings.accent);
  syncControlUiSystemChrome(true);
}

function livePreferencesKey(settings: UiPreferences): string {
  const {
    sessionKey: _sessionKey,
    lastActiveSessionKey: _lastActiveSessionKey,
    selectedAgentId: _selectedAgentId,
    ...preferences
  } = settings;
  return JSON.stringify(preferences);
}

function appearanceKey(settings: UiPreferences): string {
  return JSON.stringify([
    settings.theme,
    settings.themeMode,
    settings.accent,
    settings.fontUi,
    settings.fontChat,
    settings.textScale,
    settings.customTheme,
    settings.background?.visibility,
  ]);
}

export function createApplicationTheme(
  initialSettings: UiSettings,
  gateway: ApplicationGateway,
  bootstrap?: ControlUiBootstrapConfig["preferences"],
  bootRecord?: BootRecord | null,
): ApplicationTheme & { dispose: () => void } {
  const { token: _token, ...initialPreferences } = initialSettings;
  let settings: UiPreferences = initialPreferences;
  const nativeIOS = typeof window !== "undefined" && nativeEmbedHost()?.platform === "ios";
  const presentationPreferences = (): UiPreferences =>
    nativeIOS
      ? {
          ...settings,
          theme: "claw",
          themeMode: "system",
          accent: "theme",
          fontUi: "system",
          fontChat: "system",
          customTheme: undefined,
        }
      : settings;
  const bootstrapScope = initialSettings.gatewayUrl;
  let bootstrapTheme = resolveStartupCatalogTheme(settings.theme, bootstrap, bootRecord);
  const restoresBootPalette = bootstrapTheme && bootstrapTheme.id !== bootstrap?.theme?.theme.id;
  const bootstrapProfile = bootstrap?.profileId ?? bootRecord?.profileId ?? undefined;
  const selectedTheme = (id: UiPreferences["theme"]) =>
    catalog ? catalog.theme(id) : bootstrapTheme?.id === id ? bootstrapTheme.value : undefined;
  let appliedPalette: ApplicationThemePalette | null = null;
  let systemThemeCleanup: (() => void) | undefined;
  const listeners = createChangeListeners();

  let presentationGeneration = 0;
  let catalog: ReturnType<typeof createThemeCatalog> | undefined;
  let catalogLoading = false;
  let catalogRequested = false;
  let catalogLoadError: ThemeCatalogSnapshot | undefined;
  let disposed = false;
  const publish = () => {
    const generation = ++presentationGeneration;
    let preferencesPublished = false;
    const previousBranding = currentThemeBranding();
    const presentation = presentationPreferences();
    const catalogTheme = selectedTheme(presentation.theme);
    const branding = themeBranding(presentation, catalogTheme);
    setCurrentThemeBranding(branding);
    syncThemePaletteStylesheet(presentation.theme, () => {
      if (generation !== presentationGeneration) {
        return;
      }
      applyThemePresentation(presentation, catalogTheme);
      const mode = catalogTheme?.mode ?? presentation.themeMode;
      appliedPalette = {
        revision: generation,
        theme: presentation.theme,
        catalogTheme:
          catalogTheme && isThemeId(presentation.theme) && presentation.theme.includes("/")
            ? { id: presentation.theme, mode: catalogTheme.mode, palette: catalogTheme.palette }
            : undefined,
        resolvedMode: resolveTheme(presentation.theme, mode).endsWith("light") ? "light" : "dark",
      };
      if (preferencesPublished) {
        listeners.publish();
      }
      if (
        typeof document !== "undefined" &&
        (previousBranding.brandIcon !== "claw" || branding.brandIcon !== "claw")
      ) {
        void import("./control-ui-environment-presentation.runtime.ts").then(
          ({ invalidateControlUiFaviconPalette, syncControlUiFavicon }) => {
            if (!disposed) {
              invalidateControlUiFaviconPalette();
              syncControlUiFavicon();
            }
          },
        );
      }
    });
    preferencesPublished = true;
    listeners.publish();
  };

  const loadCatalog = async () => {
    if (
      disposed ||
      catalog ||
      catalogLoading ||
      gateway.snapshot.phase !== "connected" ||
      (bootstrapTheme && gateway.snapshot.selfUser === undefined) ||
      (!catalogRequested && !presentationPreferences().theme.includes("/"))
    ) {
      return;
    }
    catalogLoading = true;
    try {
      const { createThemeCatalog } = await import("./theme-catalog.ts");
      if (!disposed) {
        catalog = createThemeCatalog(
          gateway,
          () => {
            if (settings.theme.includes("/")) {
              publish();
            } else {
              listeners.publish();
            }
          },
          listeners.publish,
          bootstrapTheme,
        );
        bootstrapTheme = undefined;
        catalogLoadError = undefined;
      }
    } catch (error) {
      if (!disposed) {
        catalogLoadError = {
          themes: [],
          error: formatUiError(error),
        };
        publish();
      }
    } finally {
      catalogLoading = false;
    }
  };

  const detachSystemThemeListener = () => {
    systemThemeCleanup?.();
    systemThemeCleanup = undefined;
  };

  const syncSystemThemeListener = () => {
    detachSystemThemeListener();
    if (presentationPreferences().themeMode !== "system") {
      return;
    }
    systemThemeCleanup = subscribeMediaQuery("(prefers-color-scheme: light)", () => {
      if (presentationPreferences().themeMode === "system") {
        publish();
      }
    });
  };

  const chromeBreakpointCleanup = subscribeMediaQuery(
    "(max-width: 768px), (max-width: 932px) and (max-height: 500px) and (orientation: landscape)",
    () => syncControlUiSystemChrome(),
  );

  const refresh = (options?: { notify?: boolean }) => {
    const next = loadUiPreferences(gateway.connection.gatewayUrl);
    const changed = livePreferencesKey(next) !== livePreferencesKey(settings);
    const appearanceChanged = appearanceKey(next) !== appearanceKey(settings);
    settings = next;
    if (changed) {
      void loadCatalog();
    }
    if (appearanceChanged) {
      publish();
      syncSystemThemeListener();
    } else if (changed || options?.notify) {
      listeners.publish();
    }
  };
  const stopPreferences = bindUiPreferences({
    gatewayUrl: () => gateway.connection.gatewayUrl,
    refresh,
  });
  const onStorage = (event: StorageEvent) => {
    if (
      event.key === null ||
      event.key === settingsKeyForGateway(gateway.connection.gatewayUrl) ||
      event.key === backgroundPreferenceStorageKey(gateway.connection.gatewayUrl)
    ) {
      refresh();
    }
  };
  const stopStorage =
    typeof globalThis.addEventListener === "function"
      ? listen(globalThis, "storage", onStorage)
      : undefined;
  const stopGateway = gateway.subscribe(() => {
    if (
      bootstrapTheme &&
      (gateway.connection.gatewayUrl !== bootstrapScope ||
        (gateway.snapshot.phase === "connected" &&
          gateway.snapshot.selfUser !== undefined &&
          gateway.snapshot.selfUser?.id !== bootstrapProfile))
    ) {
      bootstrapTheme = undefined;
      publish();
    }
    void loadCatalog();
    if (settings.gatewayUrl !== gateway.connection.gatewayUrl) {
      refresh();
    }
  });
  const stopWarmBoot =
    bootRecord && restoresBootPalette
      ? subscribeWarmBootConnection(gateway, bootRecord, () => {
          bootstrapTheme = undefined;
          catalog?.dispose();
          catalog = undefined;
          publish();
        })
      : undefined;
  syncSystemThemeListener();
  publish();
  void loadCatalog();

  return {
    get branding() {
      const presentation = presentationPreferences();
      return themeBranding(presentation, selectedTheme(presentation.theme));
    },
    get catalog() {
      if (!catalogRequested) {
        catalogRequested = true;
        void loadCatalog();
      }
      return catalog?.snapshot(settings.theme) ?? catalogLoadError;
    },
    get settings() {
      return settings;
    },
    get mode() {
      return settings.themeMode;
    },
    get resolvedMode() {
      const presentation = presentationPreferences();
      const mode = selectedTheme(presentation.theme)?.mode ?? presentation.themeMode;
      return resolveTheme(presentation.theme, mode).endsWith("light") ? "light" : "dark";
    },
    get appliedPalette() {
      return appliedPalette;
    },
    recordServerSelection: listeners.publish,
    setMode(mode: ThemeMode) {
      patchSettings({ themeMode: mode });
    },
    refresh,
    retryCatalog() {
      void (catalog?.refresh() ?? loadCatalog());
    },
    subscribe: listeners.subscribe,
    dispose() {
      disposed = true;
      catalog?.dispose();
      stopPreferences();
      stopStorage?.();
      stopGateway();
      stopWarmBoot?.();
      presentationGeneration += 1;
      detachSystemThemeListener();
      chromeBreakpointCleanup();
      listeners.clear();
    },
  };
}
