import type { RouteId } from "../../app-route-paths.ts";
import type { NativeDeviceSettingsSnapshot } from "../../app/native-device-settings.ts";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";
import { registerRouteSubtitlesEnglish } from "../../i18n/locales/en-route-subtitles.ts";
import { registerSessionOrganizationSharedEnglish } from "../../i18n/locales/en-session-organization-shared.ts";
import {
  appearanceSettingsRouteTarget,
  APPEARANCE_SETTINGS_TARGET_IDS,
  SETTINGS_ROUTE_TARGETS,
} from "./route-data.ts";
import { sessionSourcePresentations } from "./session-source-presentation.ts";

registerRouteSubtitlesEnglish();

registerChatComposerEnglish();

registerSessionOrganizationSharedEnglish();

export const SESSION_STORAGE_SETTINGS_TARGET_ID = "settings-session-storage";

export const CONNECTION_SETTINGS_TARGET_IDS = {
  host: "settings-connection-host",
} as const;

export const COMMUNICATION_SETTINGS_TARGET_IDS = {
  notifications: "settings-communications-notifications",
  meetingCapture: "settings-communications-meeting-capture",
} as const;

export const PROFILE_SETTINGS_TARGET_IDS = {
  identity: "settings-profile-identity",
  personalInstructions: "settings-profile-personal-instructions",
  githubConnections: "settings-profile-github-connections",
  attribution: "settings-profile-attribution",
} as const;

export type SettingsSearchTarget = {
  readonly routeId: RouteId;
  readonly labelKey: string;
  readonly hash: string;
  readonly searchKeys: readonly string[];
  readonly nativeSearchKeys?: Readonly<
    Record<string, (snapshot: NativeDeviceSettingsSnapshot) => boolean>
  >;
  readonly search?: string;
  readonly aliases?: string;
  readonly requiresIdentity?: true;
  readonly requiresMultipleProfiles?: true;
  readonly requiresNativeDeviceSettings?: true;
};

export const SETTINGS_SEARCH_TARGETS = {
  codeMode: {
    routeId: "ai-agents",
    labelKey: "configView.toolWorkflows.codeMode",
    search: "?section=tools",
    hash: "#config-section-tools",
    searchKeys: [
      "configView.toolWorkflows.codeModeDescription",
      "configView.toolWorkflows.executor",
    ],
    aliases: "code mode auto node quickjs executor",
  },
  toolSearch: {
    routeId: "ai-agents",
    labelKey: "configView.toolWorkflows.toolSearch",
    search: "?section=tools",
    hash: "#config-section-tools",
    searchKeys: ["configView.toolWorkflows.toolSearchDescription"],
    aliases: "tool search deferred schemas catalog",
  },
  webSearch: {
    routeId: "search",
    labelKey: "tabs.search",
    hash: "",
    searchKeys: [
      "searchPage.enabled",
      "searchPage.provider",
      "searchPage.test",
      "searchPage.setup",
    ],
    aliases:
      "web internet native hosted automatic provider brave parallel google gemini searxng codex openai api key endpoint",
  },
  appearanceBackground: {
    routeId: "appearance",
    labelKey: "configView.appearance.background.title",
    hash: `#${APPEARANCE_SETTINGS_TARGET_IDS.background}`,
    searchKeys: [
      "configView.appearance.background.custom",
      "configView.appearance.background.newSession",
      "configView.appearance.background.sessions",
      "configView.appearance.background.visibility",
    ],
    aliases: "wallpaper photo picture image backdrop hide disable opt out",
  },
  sessionStorage: {
    routeId: "ai-agents",
    labelKey: "configView.sessionStorage.title",
    search: "?section=session",
    hash: `#${SESSION_STORAGE_SETTINGS_TARGET_ID}`,
    searchKeys: [
      "configView.sessionStorage.automatic",
      "configView.backups.title",
      "configView.backups.locations",
    ],
    aliases:
      "database disk size chats chat history transcripts storage cleanup archive compression retention backup offsite snapshot restore",
  },
  archiveOlderChats: {
    routeId: "ai-agents",
    labelKey: "configView.sessionStorage.enabled",
    search: "?section=session",
    hash: "#session.maintenance.coldStorage.enabled",
    searchKeys: [],
    aliases: "automatically archive old chats session.maintenance.coldStorage.enabled",
  },
  archiveAfterDays: {
    routeId: "ai-agents",
    labelKey: "configView.sessionStorage.afterDays",
    search: "?section=session",
    hash: "#session.maintenance.coldStorage.afterDays",
    searchKeys: [],
    aliases: "archive after inactive days session.maintenance.coldStorage.afterDays",
  },
  meetingCapture: {
    routeId: "communications",
    labelKey: "meetingCapture.title",
    search: "?section=transcripts",
    hash: `#${COMMUNICATION_SETTINGS_TARGET_IDS.meetingCapture}`,
    searchKeys: ["meetingCapture.description", "meetingCapture.sources"],
    aliases: "recording transcription meetings autoStart",
  },
  meetings: {
    routeId: "meetings",
    labelKey: "tabs.meetings",
    hash: "",
    searchKeys: ["subtitles.meetings"],
    aliases: "meeting notes library reader archive",
  },
  device: {
    routeId: "device",
    labelKey: "tabs.device",
    hash: "",
    searchKeys: [],
    nativeSearchKeys: {
      "configPage.deviceSettings.app": (snapshot) => snapshot.app !== undefined,
      "configPage.deviceSettings.nativeExperience": (snapshot) =>
        snapshot.app?.nativeExperienceEnabled !== undefined,
      "configPage.deviceSettings.appearance": (snapshot) => snapshot.app?.appearance !== undefined,
      "configPage.deviceSettings.notificationsEnabled": (snapshot) =>
        snapshot.app?.notificationsEnabled !== undefined,
      "configPage.deviceSettings.showDockIcon": (snapshot) =>
        snapshot.app?.showDockIcon !== undefined,
      "configPage.deviceSettings.launchAtLogin": (snapshot) =>
        snapshot.app?.launchAtLogin !== undefined,
      "configPage.deviceSettings.keepGatewayRunning": (snapshot) =>
        snapshot.app?.keepGatewayRunning !== undefined,
      "configPage.deviceSettings.keepGatewayRunningHint": (snapshot) =>
        snapshot.app?.keepGatewayRunning !== undefined,
      "configPage.deviceSettings.quickChat": (snapshot) =>
        snapshot.app?.quickChatEnabled !== undefined,
      "configPage.deviceSettings.capabilities": (snapshot) => snapshot.capabilities !== undefined,
      "configPage.deviceSettings.camera": (snapshot) =>
        snapshot.capabilities?.cameraEnabled !== undefined,
      "configPage.deviceSettings.keepAwake": (snapshot) =>
        snapshot.capabilities?.keepAwakeEnabled !== undefined,
      "configPage.deviceSettings.healthSummary": (snapshot) =>
        snapshot.capabilities?.healthSummaryAvailable === true &&
        snapshot.capabilities.healthSummaryEnabled !== undefined,
      "configPage.deviceSettings.panels.diagnostics": (snapshot) =>
        snapshot.device.platform === "ios",
      "configPage.deviceSettings.panels.licenses": (snapshot) => snapshot.device.platform === "ios",
      "configPage.deviceSettings.panels.about": (snapshot) => snapshot.device.platform === "ios",
      "configPage.deviceSettings.panels.watch": (snapshot) => snapshot.device.platform === "ios",
      "configPage.deviceSettings.computerControl": (snapshot) =>
        snapshot.capabilities?.computerControlEnabled !== undefined,
      "configPage.deviceSettings.desktopSharing": (snapshot) =>
        snapshot.capabilities?.desktopSharingEnabled !== undefined,
      "configPage.deviceSettings.browser": (snapshot) => snapshot.browser !== undefined,
      "configPage.deviceSettings.cookieSync": (snapshot) => snapshot.browser !== undefined,
      "configPage.deviceSettings.developer": (snapshot) =>
        snapshot.app?.debugPaneEnabled !== undefined,
    },
  },
  devicePermissions: {
    routeId: "device-permissions",
    labelKey: "tabs.devicePermissions",
    hash: "",
    searchKeys: [],
    nativeSearchKeys: {
      "configPage.deviceSettings.systemAccess": (snapshot) =>
        snapshot.permissions.entries.length > 0,
      "configPage.deviceSettings.location": (snapshot) =>
        snapshot.permissions.location !== undefined,
      "configPage.deviceSettings.preciseLocation": (snapshot) =>
        snapshot.permissions.location !== undefined,
      "configPage.deviceSettings.permissions.contacts.title": (snapshot) =>
        snapshot.permissions.entries.some((entry) => entry.id === "contacts"),
      "configPage.deviceSettings.permissions.calendars.title": (snapshot) =>
        snapshot.permissions.entries.some((entry) => entry.id === "calendars"),
      "configPage.deviceSettings.permissions.reminders.title": (snapshot) =>
        snapshot.permissions.entries.some((entry) => entry.id === "reminders"),
      "configPage.deviceSettings.permissions.photos.title": (snapshot) =>
        snapshot.permissions.entries.some((entry) => entry.id === "photos"),
      "configPage.deviceSettings.activePresence": (snapshot) =>
        snapshot.capabilities?.activeComputerPresenceEnabled !== undefined,
    },
  },
  deviceTalk: {
    routeId: "talk",
    labelKey: "configPage.deviceTalk.wakeEnabled",
    hash: "",
    requiresNativeDeviceSettings: true,
    searchKeys: [],
    nativeSearchKeys: {
      "configPage.deviceTalk.talkEnabled": (snapshot) => snapshot.voice.talkEnabled !== undefined,
      "configPage.deviceTalk.talkButtonEnabled": (snapshot) =>
        snapshot.voice.talkButtonEnabled !== undefined,
      "configPage.deviceTalk.talkBackgroundEnabled": (snapshot) =>
        snapshot.voice.talkBackgroundEnabled !== undefined,
      "configPage.deviceTalk.speakerphoneEnabled": (snapshot) =>
        snapshot.voice.speakerphoneEnabled !== undefined,
    },
  },
  updates: {
    routeId: "updates",
    labelKey: "tabs.updates",
    hash: "#config-section-update",
    searchKeys: ["updates.page.checkForUpdates", "updates.page.automaticUpdates"],
  },
  channels: {
    routeId: "channels",
    labelKey: "quickSettings.channels.title",
    hash: "",
    searchKeys: ["quickSettings.channels.connect"],
    aliases: "telegram discord slack whatsapp signal imessage",
  },
  security: {
    routeId: "security",
    labelKey: "quickSettings.security.title",
    hash: "",
    searchKeys: [
      "quickSettings.security.gatewayAuth",
      "quickSettings.security.execPolicy",
      "quickSettings.security.browserEnabled",
      "quickSettings.security.toolProfile",
    ],
  },
  secrets: {
    routeId: "secrets",
    labelKey: "tabs.secrets",
    hash: "",
    searchKeys: [],
    aliases: "env team store",
  },
  system: {
    routeId: "connection",
    labelKey: "quickSettings.system.gatewayHost",
    hash: `#${CONNECTION_SETTINGS_TARGET_IDS.host}`,
    searchKeys: [
      "quickSettings.system.cpu",
      "quickSettings.system.memory",
      "quickSettings.system.disk",
      "quickSettings.system.loadAverage",
      "quickSettings.system.runtime",
    ],
    aliases: "system uptime node address pid",
  },
  personal: {
    routeId: "profile",
    labelKey: "profilePage.identity.title",
    hash: `#${PROFILE_SETTINGS_TARGET_IDS.identity}`,
    searchKeys: [
      "profilePage.identity.description",
      "profilePage.identity.avatar",
      "profilePage.identity.chooseAvatar",
      "profilePage.identity.displayName",
      "profilePage.identity.linkedEmails",
    ],
    aliases: "profile avatar image email",
    requiresIdentity: true,
  },
  personalInstructions: {
    routeId: "profile",
    labelKey: "profilePage.personalInstructions.title",
    hash: `#${PROFILE_SETTINGS_TARGET_IDS.personalInstructions}`,
    searchKeys: ["profilePage.personalInstructions.description"],
    aliases: "USER.md personal instructions preferences",
    requiresIdentity: true,
    requiresMultipleProfiles: true,
  },
  githubConnections: {
    routeId: "profile",
    labelKey: "githubConnections.title",
    hash: `#${PROFILE_SETTINGS_TARGET_IDS.githubConnections}`,
    searchKeys: ["githubConnections.mine", "githubConnections.system"],
    aliases:
      "github oauth account connection publication authentication auth status dashboard actions",
  },
  attribution: {
    routeId: "profile",
    labelKey: "profilePage.identity.attribution",
    hash: `#${PROFILE_SETTINGS_TARGET_IDS.attribution}`,
    searchKeys: [
      "profilePage.identity.gitCoauthor",
      "profilePage.identity.prAttribution",
      "profilePage.identity.prAttributionDescription",
    ],
    aliases: "co-author credit pull request",
    requiresIdentity: true,
  },
  modelBehavior: {
    ...SETTINGS_ROUTE_TARGETS.modelBehavior,
    labelKey: "quickSettings.model.title",
    searchKeys: [
      "quickSettings.model.model",
      "quickSettings.model.thinking",
      "quickSettings.model.fastMode",
      "quickSettings.model.thinkingLevels.off",
      "quickSettings.model.thinkingLevels.low",
      "quickSettings.model.thinkingLevels.medium",
      "quickSettings.model.thinkingLevels.high",
      "quickSettings.model.fastModes.auto",
      "quickSettings.model.fastModes.fast",
      "quickSettings.model.fastModes.standard",
    ],
  },
  appearanceLanguage: {
    ...SETTINGS_ROUTE_TARGETS.appearanceLanguage,
    labelKey: "quickSettings.language",
    searchKeys: ["configView.syncedHint"],
    aliases: "locale translation",
  },
  appearanceTheme: {
    ...appearanceSettingsRouteTarget(APPEARANCE_SETTINGS_TARGET_IDS.theme),
    labelKey: "configView.appearance.theme",
    searchKeys: [
      "configView.appearance.chooseTheme",
      "configView.appearance.importedTheme",
      "configView.appearance.import",
      "configView.appearance.importFromTweakcn",
      "configView.appearance.browseTweakcn",
    ],
    aliases: "tweakcn light dark system",
  },
  appearanceAccent: {
    ...appearanceSettingsRouteTarget(APPEARANCE_SETTINGS_TARGET_IDS.accent),
    labelKey: "configView.appearance.accent",
    searchKeys: [
      "configView.appearance.customAccent",
      "configView.appearance.accents.default",
      "configView.appearance.accents.claw",
      "configView.appearance.accents.coral",
      "configView.appearance.accents.amber",
      "configView.appearance.accents.mint",
      "configView.appearance.accents.teal",
      "configView.appearance.accents.blue",
      "configView.appearance.accents.violet",
      "configView.appearance.accents.pink",
      "configView.appearance.accents.slate",
    ],
    aliases: "colour swatch palette highlight green purple neutral",
  },
  appearanceTypography: {
    ...appearanceSettingsRouteTarget(APPEARANCE_SETTINGS_TARGET_IDS.typography),
    labelKey: "configView.appearance.languageAndText",
    searchKeys: [
      "configView.appearance.fonts.ui",
      "configView.appearance.fonts.chat",
      "configView.appearance.fonts.terminal",
      "configView.appearance.fonts.terminalDefault",
      "configView.appearance.fonts.themeDefault",
    ],
    aliases: "font fonts typeface typography",
  },
  appearanceTabIcon: {
    ...appearanceSettingsRouteTarget(APPEARANCE_SETTINGS_TARGET_IDS.tabIcon),
    labelKey: "configView.appearance.tabIcon.title",
    searchKeys: [
      "configView.appearance.tabIcon.agent",
      "configView.appearance.tabIcon.lobsterdex",
      "configView.appearance.tabIcon.shape",
      "configView.appearance.tabIcon.homeScreenPreview",
    ],
    aliases: "favicon browser tab icon apple touch icon agent avatar image",
  },
  appearanceInstallIcon: {
    ...appearanceSettingsRouteTarget(APPEARANCE_SETTINGS_TARGET_IDS.installIcon),
    labelKey: "configView.appearance.installIcon.title",
    searchKeys: [
      "configView.appearance.installIcon.agent",
      "configView.appearance.installIcon.artwork",
      "configView.appearance.installIcon.custom",
    ],
    aliases: "pwa home screen launcher desktop shortcut mac safari add to dock",
  },
  appearanceTextSize: {
    ...appearanceSettingsRouteTarget(APPEARANCE_SETTINGS_TARGET_IDS.textSize),
    labelKey: "configView.appearance.textSize",
    searchKeys: [
      "configView.textSizes.small",
      "configView.textSizes.default",
      "configView.textSizes.large",
      "configView.textSizes.xl",
      "configView.textSizes.xxl",
    ],
    aliases: "scale",
  },
  appearanceSidebar: {
    ...SETTINGS_ROUTE_TARGETS.appearanceSidebar,
    labelKey: "configView.sidebarPrefs.title",
    searchKeys: [
      "configView.sidebarPrefs.liveActivity",
      "configView.sidebarPrefs.liveActivityHint",
      "chat.sidebar.hiddenSessionSections",
      "configView.sessionObserver.title",
      "configView.sessionObserver.toggle",
      "configView.sessionObserver.toggleHint",
      "configView.sessionObserver.resolvedModel",
      "configView.sessionObserver.modelPicker",
      "configView.sessionObserver.modelPickerHint",
    ],
  },
  sessionSources: {
    ...SETTINGS_ROUTE_TARGETS.sessionSources,
    labelKey: "configView.sessionSources.title",
    searchKeys: [
      "configView.sessionSources.hint",
      ...sessionSourcePresentations.map((source) => source.labelKey),
    ],
    aliases:
      "automatic auto discover discovery native external conversations show hide sidebar claude sessions",
  },
  appearanceChat: {
    ...appearanceSettingsRouteTarget(APPEARANCE_SETTINGS_TARGET_IDS.chat),
    labelKey: "configView.chatPrefs.title",
    searchKeys: [
      "configView.chatPrefs.githubLinks",
      "configView.chatPrefs.githubReader",
      "configView.chatPrefs.githubWebsite",
      "configView.chatPrefs.openLinksExternally",
      "configView.chatPrefs.openLinksExternallyHint",
      "configView.chatPrefs.messageWidth",
      "configView.chatPrefs.messageWidthHint",
      "configView.chatPrefs.showTaskProgress",
      "configView.chatPrefs.showTaskProgressHint",
      "configView.chatPrefs.collapseTaskProgress",
      "configView.chatPrefs.collapseTaskProgressHint",
      "chat.sendShortcut",
      "chat.sendShortcutHint",
      "chat.sendShortcutEnter",
      "chat.sendShortcutModifierEnter",
      "chat.followUpMode",
      "chat.followUpModeSteer",
      "chat.followUpModeQueue",
      "chat.followUpModeServer",
      "chat.followUpModeLoading",
      "chat.followUpModeOverriding",
      "chat.followUpModeReset",
      "chat.catalogOpenTarget",
      "chat.catalogOpenTargetViewer",
      "chat.catalogOpenTargetTerminal",
    ],
    aliases:
      "keyboard enter follow-up followup steer queue codex claude terminal viewer width task progress checklist collapse expand",
  },
  appearanceDevices: {
    ...appearanceSettingsRouteTarget(APPEARANCE_SETTINGS_TARGET_IDS.devices),
    labelKey: "configView.chatPrefs.devices",
    searchKeys: [
      "chat.composer.cameraInput",
      "chat.composer.systemDefaultCamera",
      "chat.composer.microphoneInput",
      "chat.composer.systemDefaultMicrophone",
    ],
    aliases: "voice audio input dictation dictate",
  },
  gatewayConnection: {
    routeId: "connection",
    labelKey: "configView.connection.title",
    hash: "",
    searchKeys: ["configView.connection.gateway", "configView.connection.status"],
    aliases: "version",
  },
  notifications: {
    routeId: "notifications",
    labelKey: "configView.notifications.title",
    hash: `#${COMMUNICATION_SETTINGS_TARGET_IDS.notifications}`,
    searchKeys: [
      "configView.notifications.browserSupport",
      "configView.notifications.permission",
      "configView.notifications.status",
      "configView.notifications.subscribed",
      "configView.notifications.notSubscribed",
      "configView.notifications.localSubscription",
      "configView.notifications.blocked",
      "configView.notifications.gatewayAccess",
      "configView.notifications.enable",
      "configView.notifications.nativeTitle",
      "configView.notifications.openSystemSettings",
    ],
    aliases: "vapid gateway",
  },
  usage: {
    routeId: "usage",
    labelKey: "profilePage.usageStatistics",
    hash: "",
    searchKeys: [
      "profilePage.usageStatisticsDescription",
      "usage.heatmap.title",
      "usage.heatmap.subtitle",
      "usage.overview.title",
    ],
    aliases: "stats statistics analytics tokens costs activity streaks",
  },
  sessions: {
    routeId: "sessions",
    labelKey: "sessionsView.title",
    hash: "",
    searchKeys: [
      "sessionsView.subtitle",
      "sessionsView.archived",
      "sessionsView.archivedOnlyTooltip",
    ],
    aliases: "history archive overrides",
  },
  worktrees: {
    routeId: "worktrees",
    labelKey: "worktrees.title",
    hash: "",
    searchKeys: ["worktrees.subtitle"],
    aliases: "git checkout branch cleanup",
  },
} as const satisfies Record<string, SettingsSearchTarget>;
