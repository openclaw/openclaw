import {
  builtinThemeBrandingOverrides,
  resolveThemeBranding,
} from "../../../packages/gateway-protocol/src/theme-builtin-branding.ts";
import { isThemeId, type ThemeId } from "../../../packages/gateway-protocol/src/theme-ids.ts";
import { createChangeListeners } from "../../../src/shared/listeners.js";
import { formatUiError } from "../lib/format-error.ts";
import { listen } from "../lib/reactive/listener.ts";
import type { ApplicationGateway, ApplicationTheme, ApplicationThemePalette } from "./context.ts";
import { applyControlUiAccent, syncControlUiSystemChrome } from "./control-ui-presentation.ts";
import { syncCustomThemeStyleTag } from "./custom-theme.ts";
import { nativeEmbedHost } from "./native-web-chrome.ts";
import { backgroundPreferenceStorageKey } from "./settings-background.ts";
import {
  bindUiPreferences,
  clearSavedThemePalette,
  loadUiPreferences,
  patchSettings,
  readSavedThemePalette,
  settingsKeyForGateway,
  writeSavedThemePalette,
  type UiPreferences,
  type UiSettings,
} from "./settings.ts";
import { syncThemeBackgroundArtwork } from "./theme-background-artwork.ts";
import { currentThemeBranding, setCurrentThemeBranding } from "./theme-branding.ts";
import type { CatalogTheme, createThemeCatalog, ThemeCatalogSnapshot } from "./theme-catalog.ts";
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
  const dynamic = settings.theme.includes("/");
  const effectiveTheme = dynamic && !catalogTheme ? "claw" : settings.theme;
  const mode = catalogTheme?.mode ?? settings.themeMode;
  const resolvedTheme = resolveTheme(effectiveTheme, mode);
  const resolvedMode = resolvedTheme.endsWith("light") ? "light" : "dark";
  root.dataset.themeId = effectiveTheme;
  root.dataset.theme = resolvedTheme;
  root.dataset.themeMode = resolvedMode;
  const branding = themeBranding(settings, catalogTheme);
  syncThemeBackgroundArtwork(root, branding, resolvedMode, settings.background?.visibility);
  root.dataset.themeMascot = branding.mascot;
  if (branding.avatarHat) {
    root.dataset.themeAvatarHat = branding.avatarHat;
  } else {
    delete root.dataset.themeAvatarHat;
  }
  root.dataset.themeResolved = root.dataset.themeMode;
  root.style.colorScheme = root.dataset.themeMode;
  root.style.setProperty("--control-ui-text-scale", `${(settings.textScale ?? 100) / 100}`);
  const typefaces = resolveTypefaces(effectiveTheme, settings.fontUi, settings.fontChat);
  syncTypefaceStylesheets(typefaces);
  applyTypefaceOverrides(settings.fontUi, settings.fontChat);
  syncCustomThemeStyleTag(catalogTheme?.palette ?? settings.customTheme);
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
  let cacheOwner = nativeIOS
    ? undefined
    : (readSavedThemePalette(initialSettings.gatewayUrl, settings.theme) ?? undefined);
  let cacheScope = initialSettings.gatewayUrl;
  const cachedTheme = (): { id: ThemeId; value: CatalogTheme } | undefined =>
    cacheOwner
      ? {
          id: cacheOwner.id,
          value: {
            palette: cacheOwner.palette,
            mode: cacheOwner.mode,
            branding: resolveThemeBranding(undefined),
          },
        }
      : undefined;
  let bootTheme = cachedTheme();
  const selectedTheme = (id: UiPreferences["theme"]) => {
    const live = catalog?.theme(id);
    if (live && bootTheme?.id === id) {
      bootTheme.value = live;
    }
    return live ?? (bootTheme?.id === id ? bootTheme.value : undefined);
  };
  let appliedPalette: ApplicationThemePalette | null = null;
  let appliedCatalog: { id: ThemeId; value: CatalogTheme; connectionRevision: number } | undefined;
  let persistedCatalog: CatalogTheme | undefined;
  let persistedProfileId: string | null | undefined;
  let systemThemeCleanup: (() => void) | undefined;
  const listeners = createChangeListeners();

  let presentationGeneration = 0;
  let catalog: ReturnType<typeof createThemeCatalog> | undefined;
  let catalogLoading = false;
  let catalogRequested = false;
  let catalogLoadError: ThemeCatalogSnapshot | undefined;
  let disposed = false;
  const persistAppliedPalette = () => {
    if (
      !appliedCatalog ||
      nativeIOS ||
      disposed ||
      gateway.snapshot.phase !== "connected" ||
      gateway.connectionRevision !== appliedCatalog.connectionRevision ||
      settings.theme !== appliedCatalog.id ||
      catalog?.theme(appliedCatalog.id) !== appliedCatalog.value
    ) {
      return;
    }
    const profileId =
      gateway.snapshot.selfUser === undefined ? undefined : (gateway.snapshot.selfUser?.id ?? null);
    if (persistedCatalog === appliedCatalog.value && persistedProfileId === profileId) {
      return;
    }
    const written = writeSavedThemePalette(gateway.connection.gatewayUrl, {
      id: appliedCatalog.id,
      mode: appliedCatalog.value.mode,
      palette: appliedCatalog.value.palette,
      profileId,
    });
    if (written) {
      cacheOwner = written;
      cacheScope = gateway.connection.gatewayUrl;
      persistedCatalog = appliedCatalog.value;
      persistedProfileId = profileId;
    }
  };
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
        resolvedMode: resolveTheme(presentation.theme, mode).endsWith("light") ? "light" : "dark",
      };
      appliedCatalog =
        catalogTheme &&
        catalog?.theme(presentation.theme) === catalogTheme &&
        isThemeId(presentation.theme) &&
        presentation.theme.includes("/")
          ? {
              id: presentation.theme,
              value: catalogTheme,
              connectionRevision: gateway.connectionRevision,
            }
          : undefined;
      persistAppliedPalette();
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
            if (cacheOwner && catalog?.theme(cacheOwner.id) === null) {
              clearSavedThemePalette(cacheScope, cacheOwner);
              cacheOwner = undefined;
              bootTheme = undefined;
              persistedCatalog = undefined;
            }
            if (settings.theme.includes("/")) {
              publish();
            } else {
              listeners.publish();
            }
          },
          listeners.publish,
        );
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
    const scopeChanged = next.gatewayUrl !== settings.gatewayUrl;
    if (scopeChanged) {
      cacheScope = next.gatewayUrl;
      cacheOwner = nativeIOS
        ? undefined
        : (readSavedThemePalette(next.gatewayUrl, next.theme) ?? undefined);
      bootTheme = cachedTheme();
      appliedCatalog = undefined;
    }
    if (scopeChanged || next.theme !== settings.theme) {
      persistedCatalog = undefined;
    }
    settings = next;
    if (changed) {
      void loadCatalog();
    }
    if (scopeChanged || appearanceChanged) {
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
  let previousConnection = gateway.connection;
  const stopGateway = gateway.subscribe((snapshot) => {
    const connection = gateway.connection;
    const targetChanged = previousConnection.gatewayUrl !== connection.gatewayUrl;
    const authChanged =
      previousConnection.token !== connection.token ||
      previousConnection.password !== connection.password ||
      previousConnection.bootstrapToken !== connection.bootstrapToken;
    previousConnection = connection;
    if (targetChanged) {
      refresh();
    } else if (
      authChanged ||
      snapshot.lastErrorAuthReason ||
      (cacheOwner &&
        cacheOwner.profileId !== undefined &&
        snapshot.phase === "connected" &&
        snapshot.selfUser !== undefined &&
        cacheOwner.profileId !== (snapshot.selfUser?.id ?? null))
    ) {
      const wasProvisional = bootTheme && !catalog?.theme(settings.theme);
      if (cacheOwner) {
        clearSavedThemePalette(cacheScope, cacheOwner);
      }
      bootTheme = undefined;
      cacheOwner = undefined;
      appliedCatalog = undefined;
      persistedCatalog = undefined;
      if (wasProvisional) {
        publish();
      }
    }
    void loadCatalog();
    if (settings.gatewayUrl !== gateway.connection.gatewayUrl) {
      refresh();
    }
    persistAppliedPalette();
  });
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
      presentationGeneration += 1;
      detachSystemThemeListener();
      chromeBreakpointCleanup();
      listeners.clear();
    },
  };
}
