import {
  builtinThemeBrandingOverrides,
  resolveThemeBranding,
} from "../../../packages/gateway-protocol/src/theme-builtin-branding.ts";
import { createChangeListeners } from "../../../src/shared/listeners.js";
import { formatUiError } from "../lib/format-error.ts";
import { listen } from "../lib/reactive/listener.ts";
import type { ApplicationGateway, ApplicationTheme, ApplicationThemePalette } from "./context.ts";
import { applyControlUiAccent, syncControlUiSystemChrome } from "./control-ui-presentation.ts";
import { syncCustomThemeStyleTag } from "./custom-theme.ts";
import { nativeAppearance, nativeEmbedHost } from "./native-web-chrome.ts";
import { backgroundPreferenceStorageKey } from "./settings-background.ts";
import {
  bindUiPreferences,
  loadUiPreferences,
  patchSettings,
  settingsKeyForGateway,
  type UiPreferences,
  type UiSettings,
} from "./settings.ts";
import { retryControlUiImport } from "./stale-chunk-reload.ts";
import type { syncThemeBackgroundArtwork } from "./theme-background-artwork.ts";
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

let syncArtwork: typeof syncThemeBackgroundArtwork | undefined;

function applyThemePresentation(
  settings: UiPreferences,
  catalogTheme: CatalogTheme | undefined,
  isCurrent: () => boolean,
): void {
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
  const visibility = settings.background?.visibility;
  if (syncArtwork) {
    syncArtwork(root, branding, resolvedMode, visibility);
  } else if (branding.artwork?.backgrounds?.[resolvedMode]?.url) {
    // The built-in and native palettes do not need the plugin artwork loader.
    void retryControlUiImport(() => import("./theme-background-artwork.ts"))
      .then(({ syncThemeBackgroundArtwork }) => {
        syncArtwork = syncThemeBackgroundArtwork;
        if (isCurrent()) {
          syncArtwork(root, branding, resolvedMode, visibility);
        }
      })
      .catch(() => {});
  }
  root.dataset.themeMascot = branding.mascot;
  if (branding.avatarHat) {
    root.dataset.themeAvatarHat = branding.avatarHat;
  } else {
    delete root.dataset.themeAvatarHat;
  }
  // Plugin semantic styles select on [data-theme-resolved]; keep it in lockstep
  // with data-theme-mode before their lazy stylesheet loads.
  root.dataset.themeResolved = root.dataset.themeMode;
  root.style.colorScheme = root.dataset.themeMode;
  root.style.setProperty("--control-ui-text-scale", `${(settings.textScale ?? 100) / 100}`);
  const typefaces = resolveTypefaces(effectiveTheme, settings.fontUi, settings.fontChat);
  syncTypefaceStylesheets(typefaces);
  applyTypefaceOverrides(settings.fontUi, settings.fontChat);
  syncCustomThemeStyleTag(catalogTheme?.palette ?? settings.customTheme);
  applyControlUiAccent(settings.accent);
  // Custom palette CSS can change while the theme ID and inline styles stay the same.
  syncControlUiSystemChrome(true);
}

function livePreferencesKey(settings: UiPreferences): string {
  // Persisted navigation bindings are boot/resume state. Live selection is
  // published by the Gateway and agent-selection owners, not theme subscribers.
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
  // Embedded iOS pages belong to the native app. Keep the saved web appearance
  // intact while presenting the device color scheme and a native sans-serif UI.
  const nativeIOS = typeof window !== "undefined" && nativeEmbedHost()?.platform === "ios";
  const presentationPreferences = (): UiPreferences => {
    if (!nativeIOS) {
      return settings;
    }
    const appearance = nativeAppearance();
    return {
      ...settings,
      theme: appearance?.theme ?? "claw",
      themeMode: appearance?.themeMode ?? "system",
      accent: "theme",
      fontUi: "system",
      fontChat: "system",
      customTheme: undefined,
    };
  };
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
    const catalogTheme = catalog?.theme(presentation.theme);
    const branding = themeBranding(presentation, catalogTheme);
    setCurrentThemeBranding(branding);
    syncThemePaletteStylesheet(presentation.theme, () => {
      // A slower palette cannot overwrite a newer selection or a disposed app.
      if (generation !== presentationGeneration) {
        return;
      }
      applyThemePresentation(
        presentation,
        catalogTheme,
        () => generation === presentationGeneration,
      );
      const mode = catalogTheme?.mode ?? presentation.themeMode;
      appliedPalette = {
        revision: generation,
        theme: presentation.theme,
        resolvedMode: resolveTheme(presentation.theme, mode).endsWith("light") ? "light" : "dark",
      };
      // Computed-style consumers need the applied palette, not just the new
      // preference. Synchronous application shares the publication below.
      if (preferencesPublished) {
        listeners.publish();
      }
      if (
        typeof document !== "undefined" &&
        (previousBranding.brandIcon !== "claw" || branding.brandIcon !== "claw")
      ) {
        void import("./control-ui-environment-presentation.runtime.ts").then(
          ({ invalidateControlUiFaviconPalette, syncControlUiFavicon }) => {
            // Before the shell connects, the theme still owns palette readiness.
            // Read the latest presentation when this lazy runtime becomes available.
            if (!disposed) {
              invalidateControlUiFaviconPalette();
              syncControlUiFavicon();
            }
          },
        );
      }
    });
    // Live preferences cannot wait for a palette download. Presentation keeps
    // its own generation fence; subscribers consume the new snapshot now.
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
            // Built-in and locally imported palettes do not depend on the server catalog.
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
    settings = next;
    if (changed) {
      void loadCatalog();
    }
    if (appearanceChanged) {
      publish();
      syncSystemThemeListener();
    } else if (changed || options?.notify) {
      // Navigation and profile readiness do not reapply or retire the palette.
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
  // Connection changes refresh scoped preferences and the document's theme owner.
  const stopGateway = gateway.subscribe(() => {
    void loadCatalog();
    if (settings.gatewayUrl !== gateway.connection.gatewayUrl) {
      refresh();
    }
  });
  const stopNativeAppearance = nativeIOS
    ? listen(window, "openclaw:native-appearance-changed", () => {
        publish();
        syncSystemThemeListener();
      })
    : undefined;
  syncSystemThemeListener();
  publish();
  void loadCatalog();

  return {
    get branding() {
      const presentation = presentationPreferences();
      return themeBranding(presentation, catalog?.theme(presentation.theme));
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
      const mode = catalog?.theme(presentation.theme)?.mode ?? presentation.themeMode;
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
      stopNativeAppearance?.();
      stopStorage?.();
      stopGateway();
      presentationGeneration += 1;
      detachSystemThemeListener();
      chromeBreakpointCleanup();
      listeners.clear();
    },
  };
}
