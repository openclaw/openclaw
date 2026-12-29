import type { JSX } from "@solidjs/web";
import type { WebPushSnapshot } from "../../app/web-push.ts";
import type { ConfigFormProps } from "../../components/config-form.shared.ts";
import type { createConfigPage } from "./config-page-state.ts";
import type { SettingsMediaDeviceState } from "./view-state.ts";
import type { TabIconViewProps } from "./view-tab-icon.tsx";

type ConfigPageProps = ReturnType<ReturnType<typeof createConfigPage>["configProps"]>;
type ConfigData = {
  [Key in keyof ConfigPageProps]: Key extends
    | "onSave"
    | "onRawDiscard"
    | "onOpenFile"
    | "presentationRetired"
    | "setSessionObserverEnabled"
    | "setSessionObserverUtilityModel"
    | "onNativeNotificationsSendTest"
    | "onImportCustomTheme"
    | "onCameraSelect"
    | "onWebPushSubscribe"
    | "onWebPushUnsubscribe"
    | "onWebPushTest"
    | "onWebPushSetUserPreferences"
    | "onWebPushSetDevicePreferences"
    ? ConfigPageProps[Key]
    : ConfigPageProps[Key] extends (...args: infer Args) => unknown
      ? (...args: Args) => void
      : ConfigPageProps[Key];
};

type ConfigViewOptions = Partial<
  Pick<
    ConfigData,
    | "schemaRead"
    | "onRetrySchema"
    | "configReadAccess"
    | "appearanceDataRequested"
    | "onAppearanceDataNeeded"
    | "mutationAllowed"
    | "openFileAllowed"
    | "rawDraftPending"
    | "rawAvailable"
    | "showModeToggle"
    | "showSectionDocs"
    | "localeOverride"
    | "localeResetValue"
    | "themeCatalog"
    | "onRetryThemeCatalog"
    | "customThemeImportExpanded"
    | "onOpenCustomThemeImport"
    | "onCustomThemeImportFocus"
    | "terminalFontFamily"
    | "forceShowAdvanced"
    | "forceAdvancedSection"
    | "sessionObserverEnabled"
    | "sessionObserverUtilityModel"
    | "sessionObserverResolvedModel"
    | "sessionObserverModelsScope"
    | "sessionObserverModelsUnavailable"
    | "sessionObserverDisabled"
    | "setSessionObserverEnabled"
    | "setSessionObserverUtilityModel"
    | "lobsterdexHref"
    | "onOpenLobsterdex"
    | "onMicrophoneRefresh"
    | "onMicrophoneSelect"
    | "onCameraRefresh"
    | "onCameraSelect"
    | "pluginsHref"
    | "configPath"
    | "navRootLabel"
    | "showRootTab"
    | "includeVirtualSections"
    | "nativeNotifications"
    | "onNativeNotificationsRequestPermission"
    | "onNativeNotificationsSendTest"
    | "iosAppSettings"
    | "onOpenIosAppNotifications"
    | "notificationAgents"
    | "onNotificationAgentsLoad"
    | "onWebPushSubscribe"
    | "onWebPushUnsubscribe"
    | "onWebPushTest"
    | "onWebPushSetUserPreferences"
    | "onWebPushSetDevicePreferences"
    | "chatMessageMaxWidth"
    | "chatFollowUpMode"
    | "openLinksInControlUiBrowser"
  >
> & {
  secretFields: ConfigPageProps["secretFields"] | undefined;
  textScale: number;
  hiddenSessionCatalogIds: ReadonlySet<string>;
  hiddenSessionCatalogLabels: {
    read: () => ReadonlyMap<string, string>;
    scope: object | null;
  };
  sessionSourcePlugins?: {
    read: () => ReadonlySet<string> | null;
    scope: object | null;
  };
  sessionObserverModels?: readonly ConfigPageProps["sessionObserverModels"][number][];
  microphone?: SettingsMediaDeviceState;
  camera?: SettingsMediaDeviceState;
  onOpenFile?: ConfigPageProps["onOpenFile"];
  webPush?: WebPushSnapshot;
  includeSections?: readonly string[];
  excludeSections?: readonly string[];
  embeddedEditor?: boolean;
  sectionTitle?: string;
  progressive?: boolean;
  sectionPrelude?: JSX.Element;
  renderSection?: (editor: JSX.Element) => JSX.Element;
  settingsLayout?: "tabs" | "accordion" | "stack";
  curatedSections?: ConfigFormProps["curatedSections"];
};

export type ConfigProps = Omit<ConfigData, keyof ConfigViewOptions | keyof TabIconViewProps> &
  ConfigViewOptions &
  TabIconViewProps;
