import type { ChatWorkContext } from "../../../packages/gateway-protocol/src/chat-work-context.ts";
import type { PluginControlUiDiagnostic } from "../../../packages/gateway-protocol/src/schema/plugins.js";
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
  ControlUiView,
  ControlUiWidget,
} from "../../../src/plugin-sdk/control-ui.js";

export type ControlUiRegistration<T> = {
  key: `${string}/${string}`;
  pluginId: string;
  pluginName?: string;
  panelIcon?: string;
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
  noticeViews: Parameters<ControlUiHost["ui"]["registerNoticeView"]>[0];
  filePreviewRenderers: {
    id: string;
    extensions: readonly string[];
    mount: ControlUiView<{ name: string; bytes: Uint8Array }>;
  };
  replacements: ControlUiReplacement;
};

export type LoadedSettingsView<View> = {
  view: View;
  settings: import("../../../src/plugins/manifest-types.js").PluginManifestControlUiSettingsView["settings"];
  signal: AbortSignal;
  dispose: () => void;
};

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
  readonly errors: readonly PluginControlUiDiagnostic[];
  readonly hasPlugins: boolean;
  readonly revision: number;
  readonly registryStatus: "pending" | "complete" | "failed";
  readonly canReload: boolean;
  isLoading: (pluginId: string) => boolean;
  inlineViewLabel: (key: string) => string | undefined;
  reload: () => Promise<void>;
  refresh: () => Promise<void>;
  subscribe: (listener: () => void) => ControlUiDisposer;
  openPanelReference?: (
    event: MouseEvent & { currentTarget: HTMLElement },
    context: Pick<ChatWorkContext, "page" | "detail">,
    sessionKey?: string,
    agentId?: string,
  ) => void;
  registrations: <K extends keyof ControlUiContributions>(
    kind: K,
  ) => ControlUiRegistration<ControlUiContributions[K]>[];
  selectedReplacement: (
    surface: ControlUiSurface,
  ) => ControlUiRegistration<ControlUiReplacement> | undefined;
  selectReplacement: (surface: ControlUiSurface, key: string | null) => void;
  reportError: (pluginId: string, error: unknown, page?: AbortSignal) => void;
};
