import {
  builtinThemeBrandingOverrides,
  resolveThemeBranding,
} from "../../../packages/gateway-protocol/src/theme-builtin-branding.ts";
import { isThemeId, type ThemeId } from "../../../packages/gateway-protocol/src/theme-ids.ts";
import { createChangeListeners } from "../../../src/shared/listeners.js";
import { formatUiError } from "../lib/format-error.ts";
import { listen } from "../lib/reactive/listener.ts";
import {
  bootRecordOwner,
  sameBootRecordOwner,
  subscribeBootRecordChanges,
  type BootThemeRecord,
} from "./boot-record.ts";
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
  bootRecord?: BootThemeRecord | null,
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
  const saved = nativeIOS ? undefined : bootRecord?.theme;
  let bootTheme: { id: ThemeId; value: CatalogTheme } | undefined =
    saved?.id === settings.theme
      ? {
          id: saved.id,
          value: {
            palette: saved.palette,
            mode: saved.mode,
            branding: resolveThemeBranding(undefined),
          },
        }
      : undefined;
  const selectedTheme = (id: UiPreferences["theme"]) => {
    const live = catalog?.theme(id);
    if (live && bootTheme?.id === id) {
      bootTheme.value = live;
    }
    return live ?? (bootTheme?.id === id ? bootTheme.value : undefined);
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
            if (bootTheme && catalog?.theme(bootTheme.id) === null) {
              bootTheme = undefined;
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
  const rejectBootTheme = () => {
    if (bootTheme) {
      bootTheme = undefined;
      publish();
    }
  };
  const bootConnectionRevision = gateway.connectionRevision;
  const bootOwner = bootRecord ? bootRecordOwner(bootRecord) : undefined;
  const stopBootRecord = bootRecord
    ? subscribeBootRecordChanges(({ scope, replacement, retiredOwner }) => {
        if (
          (scope === undefined || scope === bootRecord.scope) &&
          !sameBootRecordOwner(replacement, bootOwner) &&
          (!retiredOwner || sameBootRecordOwner(retiredOwner, bootOwner))
        ) {
          rejectBootTheme();
        }
      })
    : undefined;
  const stopGateway = gateway.subscribe((snapshot) => {
    if (
      bootTheme &&
      (gateway.connectionRevision !== bootConnectionRevision ||
        snapshot.lastErrorAuthReason ||
        (snapshot.lastErrorCode && snapshot.lastErrorCode !== "GATEWAY_BUSY") ||
        (snapshot.phase === "connected" &&
          (bootRecord?.recoveryScope
            ? bootRecord.recoveryScope !== snapshot.hello?.auth?.recoveryScope
            : snapshot.selfUser !== undefined &&
              bootRecord?.profileId !== (snapshot.selfUser?.id ?? null))))
    ) {
      rejectBootTheme();
    }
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
      stopBootRecord?.();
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
