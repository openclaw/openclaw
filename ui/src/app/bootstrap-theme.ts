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
import {
  applyTypefaceOverrides,
  resolveTypefaces,
  syncTypefaceStylesheets,
  whenTypefacesReady,
  type TypefacePair,
} from "./typography.ts";

function themeBranding(settings: UiPreferences, catalogTheme?: CatalogTheme | null) {
  return (
    catalogTheme?.branding ?? resolveThemeBranding(builtinThemeBrandingOverrides(settings.theme))
  );
}

function subscribeMediaQuery(query: string, onChange: () => void): () => void {
  return listen(globalThis.matchMedia(query), "change", onChange);
}

function applyThemePresentation(
  settings: UiPreferences,
  catalogTheme: CatalogTheme | null | undefined,
  viewer: ApplicationGateway["snapshot"]["selfUser"],
): "light" | "dark" {
  const root = globalThis.document?.documentElement;
  const dynamic = settings.theme.includes("/");
  const boot =
    dynamic && catalogTheme === undefined && root?.dataset.themeId === settings.theme
      ? document.getElementById("openclaw-custom-theme")?.dataset
      : undefined;
  const pending =
    boot &&
    boot.bootScope === settingsKeyForGateway(settings.gatewayUrl) &&
    (!boot.bootProfile || viewer === undefined || boot.bootProfile === viewer?.id);
  const effectiveTheme = dynamic && !catalogTheme && !pending ? "claw" : settings.theme;
  const fixedMode = pending && boot.fixedMode;
  const mode =
    fixedMode === "light" || fixedMode === "dark"
      ? fixedMode
      : (catalogTheme?.mode ?? settings.themeMode);
  const resolvedTheme = resolveTheme(effectiveTheme, mode);
  const resolvedMode = resolvedTheme.endsWith("light") ? "light" : "dark";
  if (!root) {
    return resolvedMode;
  }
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
  const typefaces = resolveTypefaces(
    pending ? "claw" : effectiveTheme,
    settings.fontUi,
    settings.fontChat,
  );
  syncTypefaceStylesheets(typefaces);
  applyTypefaceOverrides(settings.fontUi, settings.fontChat);
  if (!pending) {
    syncCustomThemeStyleTag(catalogTheme?.palette ?? settings.customTheme);
  }
  applyControlUiAccent(settings.accent);
  syncControlUiSystemChrome(true);
  return resolvedMode;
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
    settings.gatewayUrl,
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
          themeMode: "system",
          ...(settings.theme === "claw"
            ? {
                fontUi: settings.fontUi ?? "system",
                fontChat: settings.fontChat ?? "system",
              }
            : {}),
        }
      : settings;
  let appliedPalette: ApplicationThemePalette | null = null;
  let appliedTypefaces: TypefacePair | null = null;
  let committedBranding = currentThemeBranding();
  let systemThemeCleanup: (() => void) | undefined;
  const listeners = createChangeListeners();

  let presentationGeneration = 0;
  let cancelPendingTypefaces: (() => void) | undefined;
  let catalog: ReturnType<typeof createThemeCatalog> | undefined;
  let catalogLoading = false;
  let catalogRequested = false;
  let catalogLoadError: ThemeCatalogSnapshot | undefined;
  let disposed = false;
  const publish = () => {
    const generation = ++presentationGeneration;
    cancelPendingTypefaces?.();
    cancelPendingTypefaces = undefined;
    let preferencesPublished = false;
    const previousBranding = currentThemeBranding();
    const presentation = presentationPreferences();
    const catalogTheme = catalog?.select(presentation.theme);
    const branding = themeBranding(presentation, catalogTheme);
    const typefaces = resolveTypefaces(
      presentation.theme,
      presentation.fontUi,
      presentation.fontChat,
    );
    const waitForTypefaces =
      appliedTypefaces !== null &&
      (typefaces.ui !== appliedTypefaces.ui || typefaces.chat !== appliedTypefaces.chat);
    if (!waitForTypefaces) {
      committedBranding = branding;
      setCurrentThemeBranding(branding);
    }
    const commit = () => {
      if (waitForTypefaces) {
        committedBranding = branding;
        setCurrentThemeBranding(branding);
      }
      appliedTypefaces = typefaces;
      appliedPalette = {
        revision: generation,
        theme: presentation.theme,
        resolvedMode: applyThemePresentation(presentation, catalogTheme, gateway.snapshot.selfUser),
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
    };
    let pending = waitForTypefaces ? 2 : 1;
    const complete = () => {
      if (generation !== presentationGeneration) {
        return;
      }
      pending -= 1;
      if (pending > 0) {
        return;
      }
      cancelPendingTypefaces = undefined;
      commit();
    };
    syncThemePaletteStylesheet(presentation.theme, complete);
    if (waitForTypefaces) {
      const cancel = whenTypefacesReady(typefaces, complete);
      if (generation === presentationGeneration && pending > 0) {
        cancelPendingTypefaces = cancel;
      }
    }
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
      return committedBranding;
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
      if (appliedPalette?.theme === presentation.theme && presentation.theme.includes("/")) {
        return appliedPalette.resolvedMode;
      }
      return resolveTheme(presentation.theme, presentation.themeMode).endsWith("light")
        ? "light"
        : "dark";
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
      cancelPendingTypefaces?.();
      cancelPendingTypefaces = undefined;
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
