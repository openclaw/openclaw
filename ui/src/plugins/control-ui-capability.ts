import type {
  PluginControlUiDiagnostic,
  PluginsControlUiCatalog,
} from "../../../packages/gateway-protocol/src/schema/plugins.js";
import type {
  ControlUiAction,
  ControlUiAccessory,
  ControlUiDisposer,
  ControlUiHost,
  ControlUiNavigationItem,
  ControlUiPage,
  ControlUiPanel,
  ControlUiReplacement,
  ControlUiSurface,
  ControlUiWidget,
} from "../../../src/plugin-sdk/control-ui.js";

export type ControlUiRegistration<T> = {
  key: `${string}/${string}`;
  pluginId: string;
  /** Display name from the owning module descriptor. */
  pluginName?: string;
  /** Host-admitted passive SVG data URL from the owning plugin manifest. */
  panelIcon?: string;
  /** Host-admitted passive SVG data URL for this plugin's navigation entries. */
  navigationIcon?: string;
  value: T;
  host: ControlUiHost;
  signal: AbortSignal;
};

export type ControlUiContributions = {
  pages: ControlUiPage;
  navigation: ControlUiNavigationItem;
  panels: ControlUiPanel;
  actions: ControlUiAction;
  accessories: ControlUiAccessory;
  widgets: ControlUiWidget;
  inlineViews: Parameters<ControlUiHost["ui"]["registerInlineView"]>[0];
  replacements: ControlUiReplacement;
};

/** A loaded Settings view with the setting IDs its manifest declares for it. */
export type LoadedSettingsView<View> = {
  view: View;
  settings: import("../../../src/plugins/manifest-types.js").PluginManifestControlUiSettingsView["settings"];
  signal: AbortSignal;
  dispose: () => void;
};

// Application consumers use the registry contract; construction and activation
// ownership stay in the runtime without a dependency back through app context.
export type ControlUiPluginCapability = {
  loadSettingsView: {
    (
      placement: import("../../../src/plugin-sdk/control-ui-settings.js").ControlUiSettingsView["placement"],
      signal: AbortSignal,
    ): Promise<
      LoadedSettingsView<
        import("../../../src/plugin-sdk/control-ui-settings.js").ControlUiSettingsView
      >
    >;
    (
      placement: import("../../../src/plugin-sdk/control-ui-settings.js").ControlUiChannelSettingsView["placement"],
      signal: AbortSignal,
    ): Promise<
      LoadedSettingsView<
        import("../../../src/plugin-sdk/control-ui-settings.js").ControlUiChannelSettingsView
      >
    >;
  };
  readonly repositorySources: Readonly<NonNullable<PluginsControlUiCatalog["repositorySources"]>>;
  readonly repositorySourceCatalogStatus: "pending" | "complete" | "failed";
  readonly errors: readonly PluginControlUiDiagnostic[];
  readonly hasPlugins: boolean;
  /** Advances before notifications, including plugin-owned presentation mutations. */
  readonly revision: number;
  readonly registryStatus: "pending" | "complete" | "failed";
  readonly canReload: boolean;
  isLoading: (pluginId: string) => boolean;
  inlineViewLabel: (key: string) => string | undefined;
  reload: () => Promise<void>;
  refresh: () => Promise<void>;
  subscribe: (listener: () => void) => ControlUiDisposer;
  registrations: <K extends keyof ControlUiContributions>(
    kind: K,
  ) => ControlUiRegistration<ControlUiContributions[K]>[];
  selectedReplacement: (
    surface: ControlUiSurface,
  ) => ControlUiRegistration<ControlUiReplacement> | undefined;
  selectReplacement: (surface: ControlUiSurface, key: string | null) => void;
  reportError: (pluginId: string, error: unknown) => void;
};
