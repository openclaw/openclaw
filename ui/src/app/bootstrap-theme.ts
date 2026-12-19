import {
  builtinThemeBrandingOverrides,
  resolveThemeBranding,
} from "../../../packages/gateway-protocol/src/theme-builtin-branding.ts";
import { createChangeListeners } from "../../../src/shared/listeners.js";
import { formatUiError } from "../lib/format-error.ts";
import { listen } from "../lib/reactive/listener.ts";
import type { ApplicationGateway, ApplicationTheme, ApplicationThemePalette } from "./context.ts";
import {
  applyControlUiAccent,
  controlUiAppliedColors,
  syncControlUiSystemChrome,
} from "./control-ui-presentation.ts";
import { syncCustomThemeStyleTag } from "./custom-theme.ts";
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
import { resolveTheme, syncThemePaletteStylesheet, type ThemeMode } from "./theme.ts";
import { applyTypefaceOverrides, resolveTypefaces, syncTypefaceStylesheets } from "./typography.ts";

declare global {
  interface Window {
    __OPENCLAW_THEME_CACHE__?: {
      readAccent(key: string, theme: string): string | null | undefined;
      clear(): void;
      forget(key: string, theme: string): void;
      apply(
        key: string,
        theme: string,
        mode: ThemeMode,
        includeComputed?: boolean,
        accentPreference?: string,
      ): "light" | "dark" | undefined;
      save(
        key: string,
        theme: string,
        mode: "light" | "dark",
        palette?: CatalogTheme["palette"],
        fixedMode?: "light" | "dark",
        accentOverride?: string | null,
        expectedRaw?: string,
      ): string | undefined;
    };
  }
}

function themeBranding(settings: UiPreferences, catalogTheme?: CatalogTheme) {
  return (
    catalogTheme?.branding ?? resolveThemeBranding(builtinThemeBrandingOverrides(settings.theme))
  );
}

function subscribeMediaQuery(query: string, onChange: () => void): () => void {
  return listen(globalThis.matchMedia(query), "change", onChange);
}

function applyThemePresentation(
  settings: UiPreferences,
  catalogTheme: CatalogTheme | undefined,
  unavailable: boolean,
): { mode: "light" | "dark"; save?: () => void } | undefined {
  if (typeof document === "undefined") {
    return undefined;
  }
  const root = document.documentElement;
  const cache = window["__OPENCLAW_THEME_CACHE__"];
  cache?.clear();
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
  root.style.setProperty("--control-ui-text-scale", `${(settings.textScale ?? 100) / 100}`);
  const typefaces = resolveTypefaces(effectiveTheme, settings.fontUi, settings.fontChat);
  syncTypefaceStylesheets(typefaces);
  applyTypefaceOverrides(settings.fontUi, settings.fontChat);
  syncCustomThemeStyleTag(
    catalogTheme?.palette ?? (settings.theme === "custom" ? settings.customTheme : undefined),
  );
  const key = settingsKeyForGateway(settings.gatewayUrl);
  if (unavailable) {
    cache?.forget(key, settings.theme);
  }
  const stylesheet = document.getElementById(`openclaw-theme-palette-${settings.theme}`);
  const livePalette = dynamic
    ? Boolean(catalogTheme)
    : document.getElementById("openclaw-theme-tokens") !== null ||
      settings.theme === "claw" ||
      settings.theme === "custom" ||
      (stylesheet instanceof HTMLLinkElement && Boolean(stylesheet.sheet));
  const cachedMode =
    !livePalette && !unavailable
      ? cache?.apply(key, settings.theme, settings.themeMode, !dynamic)
      : undefined;
  root.style.colorScheme = root.dataset.themeMode;
  applyControlUiAccent(settings.accent);
  syncControlUiSystemChrome(true);

  let savedRaw: string | undefined;
  return {
    mode: cachedMode ?? resolvedMode,
    save:
      !root.classList.contains("openclaw-native-ios") && livePalette
        ? () => {
            savedRaw =
              cache?.save(
                key,
                settings.theme,
                resolvedMode,
                catalogTheme?.palette ??
                  (settings.theme === "custom" ? settings.customTheme : undefined),
                catalogTheme?.mode,
                controlUiAppliedColors.accentOverride,
                savedRaw,
              ) ?? savedRaw;
          }
        : undefined,
  };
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
  let appliedPalette: ApplicationThemePalette | null = null;
  let systemThemeCleanup: (() => void) | undefined;
  const listeners = createChangeListeners();

  let presentationGeneration = 0;
  let catalog: ReturnType<typeof createThemeCatalog> | undefined;
  let catalogLoading = false;
  let catalogRequested = false;
  let catalogLoadError: ThemeCatalogSnapshot | undefined;
  let disposed = false;
  let saveAppliedColors: (() => void) | undefined;
  const stopAppliedColors = controlUiAppliedColors.subscribe(() => saveAppliedColors?.());
  const publish = () => {
    saveAppliedColors = undefined;
    const generation = ++presentationGeneration;
    let preferencesPublished = false;
    const previousBranding = currentThemeBranding();
    const presentation = presentationPreferences();
    const catalogTheme = catalog?.theme(presentation.theme);
    const branding = themeBranding(presentation, catalogTheme);
    setCurrentThemeBranding(branding);
    syncThemePaletteStylesheet(presentation.theme, () => {
      if (
        disposed ||
        generation !== presentationGeneration ||
        gateway.connection.gatewayUrl !== presentation.gatewayUrl
      ) {
        return;
      }
      const applied = applyThemePresentation(
        presentation,
        catalogTheme,
        catalog?.isUnavailable(presentation.theme) ?? false,
      );
      const mode = catalogTheme?.mode ?? presentation.themeMode;
      appliedPalette = {
        revision: generation,
        theme: presentation.theme,
        resolvedMode:
          applied?.mode ??
          (resolveTheme(presentation.theme, mode).endsWith("light") ? "light" : "dark"),
      };
      saveAppliedColors = () => {
        if (
          !disposed &&
          generation === presentationGeneration &&
          gateway.connection.gatewayUrl === presentation.gatewayUrl
        ) {
          applied?.save?.();
        }
      };
      saveAppliedColors();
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
  const stopGateway = gateway.subscribe(() => {
    void loadCatalog();
    if (settings.gatewayUrl !== gateway.connection.gatewayUrl) {
      refresh();
    }
  });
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
      if (presentation.theme.includes("/") && appliedPalette?.theme === presentation.theme) {
        return appliedPalette.resolvedMode;
      }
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
      stopAppliedColors();
      saveAppliedColors = undefined;
      stopStorage?.();
      stopGateway();
      presentationGeneration += 1;
      detachSystemThemeListener();
      chromeBreakpointCleanup();
      listeners.clear();
    },
  };
}
