import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { BackgroundPreference } from "../../../packages/gateway-protocol/src/schema/background-preferences.ts";
import {
  normalizeUiAppearancePreference,
  UI_PREFERENCE_DEFAULTS,
  type TabIconPreference,
} from "../../../packages/gateway-protocol/src/schema/ui-appearance-preferences.ts";
import type { BoardSessionViews } from "../lib/board/settings.ts";
import type {
  SidebarSessionActivePanels,
  SidebarSessionLayouts,
} from "../pages/chat/sidebar-layout-persistence.ts";
import type { ChatSplitLayout } from "../pages/chat/split-layout-types.ts";
import type { ImportedCustomTheme } from "./custom-theme.ts";
import type { ThemeMode, ThemeName } from "./theme.ts";
import type { TypefaceId } from "./typography.ts";

export const TEXT_SCALE_STOPS = [90, 100, 110, 125, 140] as const;
export type TextScaleStop = (typeof TEXT_SCALE_STOPS)[number];

const CHAT_SEND_SHORTCUTS = ["enter", "modifier-enter"] as const;
export type ChatSendShortcut = (typeof CHAT_SEND_SHORTCUTS)[number];

function normalizeChoice<T extends string>(
  values: readonly T[],
  fallback: T,
): (value: unknown) => T {
  return (value) => values.find((candidate) => candidate === value) ?? fallback;
}

export const normalizeChatSendShortcut = normalizeChoice(
  CHAT_SEND_SHORTCUTS,
  UI_PREFERENCE_DEFAULTS.chatSendShortcut,
);

const CHAT_FOLLOW_UP_MODES = ["queue", "steer"] as const;
export type ChatFollowUpMode = (typeof CHAT_FOLLOW_UP_MODES)[number];

export const normalizeChatFollowUpMode = normalizeChoice(CHAT_FOLLOW_UP_MODES, "steer");

export function normalizeChatFollowUpModeOverride(value: unknown): ChatFollowUpMode | undefined {
  return CHAT_FOLLOW_UP_MODES.find((mode) => mode === value);
}

const CATALOG_OPEN_TARGETS = ["viewer", "terminal"] as const;
export type CatalogOpenTarget = (typeof CATALOG_OPEN_TARGETS)[number];

export const normalizeCatalogOpenTarget = normalizeChoice(CATALOG_OPEN_TARGETS, "viewer");

const DASHBOARDS_VIEWS = ["grid", "list"] as const;
const DASHBOARDS_SORTS = ["updated", "title"] as const;
const DASHBOARDS_GROUPS = ["none", "updated", "author"] as const;
export type DashboardsDisplay = {
  view: (typeof DASHBOARDS_VIEWS)[number];
  sort: (typeof DASHBOARDS_SORTS)[number];
  group: (typeof DASHBOARDS_GROUPS)[number];
};
export const DASHBOARDS_DISPLAY_DEFAULTS: DashboardsDisplay = {
  view: "grid",
  sort: "updated",
  group: "none",
};

export function normalizeDashboardsDisplay(value: unknown): DashboardsDisplay | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const display: DashboardsDisplay = {
    view: normalizeChoice(DASHBOARDS_VIEWS, "grid")(value.view),
    sort: normalizeChoice(DASHBOARDS_SORTS, "updated")(value.sort),
    group: normalizeChoice(DASHBOARDS_GROUPS, "none")(value.group),
  };
  return display.view === "grid" && display.sort === "updated" && display.group === "none"
    ? undefined
    : display;
}

const SESSION_FILES_VIEWS = ["list", "grid"] as const;
const SESSION_FILES_SORTS = ["default", "date", "name", "type"] as const;
export type SessionFilesDisplay = {
  view: (typeof SESSION_FILES_VIEWS)[number];
  sort: (typeof SESSION_FILES_SORTS)[number];
};
export const SESSION_FILES_DISPLAY_DEFAULTS: SessionFilesDisplay = {
  view: "list",
  sort: "default",
};

export function normalizeSessionFilesDisplay(value: unknown): SessionFilesDisplay | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const display: SessionFilesDisplay = {
    view: normalizeChoice(SESSION_FILES_VIEWS, SESSION_FILES_DISPLAY_DEFAULTS.view)(value.view),
    sort: normalizeChoice(SESSION_FILES_SORTS, SESSION_FILES_DISPLAY_DEFAULTS.sort)(value.sort),
  };
  return display.view === SESSION_FILES_DISPLAY_DEFAULTS.view &&
    display.sort === SESSION_FILES_DISPLAY_DEFAULTS.sort
    ? undefined
    : display;
}

const CHAT_WORKSPACE_DOCKS = ["right", "bottom"] as const;
type ChatWorkspaceDock = (typeof CHAT_WORKSPACE_DOCKS)[number];

export const normalizeChatWorkspaceDock = normalizeChoice(CHAT_WORKSPACE_DOCKS, "right");

export function normalizeAccentColor(value: unknown): string | undefined {
  return normalizeUiAppearancePreference("ui.accent", value);
}

const CSS_WIDTH_KEYWORDS = new Set(["none", "min-content", "max-content"]);
const CSS_WIDTH_FUNCTIONS = new Set(["calc", "clamp", "fit-content", "max", "min"]);
const CSS_WIDTH_UNITS = new Set(["ch", "em", "rem", "vh", "vmax", "vmin", "vw", "px"]);
const CSS_WIDTH_ALLOWED_CHARS = /^[0-9A-Za-z.%+\-*/(),\s]+$/;
const CSS_WIDTH_IDENTIFIER_RE = /[A-Za-z][A-Za-z0-9-]*/g;
const CSS_WIDTH_SIMPLE_RE = /^(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em|ch|vw|vh|vmin|vmax|%)$/i;
const CSS_WIDTH_MAX_LENGTH = 96;

function hasAllowedWidthIdentifiers(value: string): boolean {
  for (const match of value.matchAll(CSS_WIDTH_IDENTIFIER_RE)) {
    const identifier = match[0].toLowerCase();
    if (
      !CSS_WIDTH_FUNCTIONS.has(identifier) &&
      !CSS_WIDTH_KEYWORDS.has(identifier) &&
      !CSS_WIDTH_UNITS.has(identifier)
    ) {
      return false;
    }
  }
  return true;
}

export function normalizeChatMessageMaxWidth(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().replace(/\s+/g, " ");
  if (normalized.length === 0 || normalized.length > CSS_WIDTH_MAX_LENGTH) {
    return undefined;
  }
  if (CSS_WIDTH_KEYWORDS.has(normalized.toLowerCase()) || CSS_WIDTH_SIMPLE_RE.test(normalized)) {
    return normalized;
  }
  if (
    !CSS_WIDTH_ALLOWED_CHARS.test(normalized) ||
    !CSS.supports("max-width", normalized) ||
    !hasAllowedWidthIdentifiers(normalized)
  ) {
    return undefined;
  }
  return /^(?:calc|clamp|fit-content|max|min)\(.+\)$/i.test(normalized) ? normalized : undefined;
}

export function normalizeTextScale(value: unknown): TextScaleStop {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 100;
  }
  return TEXT_SCALE_STOPS.reduce((best, stop) =>
    Math.abs(value - stop) < Math.abs(value - best) ? stop : best,
  );
}

export const UI_APPEARANCE_DEFAULTS = {
  theme: UI_PREFERENCE_DEFAULTS.theme,
  themeMode: UI_PREFERENCE_DEFAULTS.themeMode,
  textScale: 100,
  sidebarLiveActivity: true,
  chatMessageMaxWidth: "48rem",
  chatShowTaskProgress: true,
  chatCollapseTaskProgress: false,
  chatSendShortcut: UI_PREFERENCE_DEFAULTS.chatSendShortcut,
  catalogOpenTarget: "viewer",
  lobsterPetVisits: true,
  lobsterPetSounds: false,
  sessionDeleteConfirm: true,
} as const;

type DictationPackConsents = Partial<Record<string, "accepted" | "declined">>;

export function normalizeDictationPacks(value: unknown): DictationPackConsents | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const packs: DictationPackConsents = {};
  for (const [pack, consent] of Object.entries(value)) {
    if (consent === "accepted" || consent === "declined") {
      packs[pack] = consent;
    }
  }
  return packs;
}

export type UiSettings = {
  gatewayUrl: string;
  token: string;
  sessionKey: string;
  lastActiveSessionKey: string;
  selectedAgentId?: string;
  theme: ThemeName;
  themeMode: ThemeMode;
  accent?: string;
  fontUi?: TypefaceId;
  fontChat?: TypefaceId;
  tabIcon?: TabIconPreference;
  terminalFontFamily?: string;
  background?: BackgroundPreference;
  chatShowThinking: boolean;
  chatShowToolCalls: boolean;
  chatInlineCommands?: boolean;
  chatPersistCommentary?: boolean;
  chatShowTaskProgress?: boolean;
  chatCollapseTaskProgress?: boolean;
  chatSendShortcut?: ChatSendShortcut;
  chatFollowUpMode?: ChatFollowUpMode;
  catalogOpenTarget?: CatalogOpenTarget;
  realtimeTalkInputDeviceId?: string;
  realtimeTalkVideoDeviceId?: string;
  dictationEngine?: "gateway";
  dictationPacks?: DictationPackConsents;
  talkCameraAutoEnable?: boolean;
  talkChimeStart?: boolean;
  talkChimeEnd?: boolean;
  talkChimeReply?: boolean;
  chatSplitLayout?: ChatSplitLayout;
  chatWorkspaceDock?: ChatWorkspaceDock;
  boardSessionViews?: BoardSessionViews;
  dashboardsDisplay?: DashboardsDisplay;
  activityProfileUsageCollapsed?: boolean; // Usage block on every Activity person profile
  sessionFilesDisplay?: SessionFilesDisplay;
  sidebarSessionLayouts?: SidebarSessionLayouts;
  sidebarSessionActivePanels?: SidebarSessionActivePanels;
  navCollapsed: boolean;
  navWidth: number;
  sidebarAgentsMode?: "chip" | "roster";
  sidebarPreTeamScope?: string | null;
  sidebarCollapsedAgentIds?: string[];
  sidebarRecentlyCreatedAgentId?: string;
  sidebarEntries: string[];
  sidebarLiveActivity?: boolean;
  chatMessageMaxWidth?: string;
  chatBubbleDisabledSessionKeys?: string[];
  chatBubbleSessionKeys?: string[];
  showAdvancedSettings?: boolean;
  pinnedAgentIds?: string[];
  textScale?: TextScaleStop;
  customTheme?: ImportedCustomTheme;
  locale?: string;
  lobsterPetVisits?: boolean;
  lobsterPetSounds?: boolean;
  sessionDeleteConfirm?: boolean;
  chatModelChangeConfirm?: boolean;
  dismissedReadOnlyConfigNotice?: string;
  openLinksInControlUiBrowser?: boolean;
  openLinksExternally?: boolean;
  openGitHubLinksExternally?: boolean;
};

export type UiPreferences = Omit<UiSettings, "token">;
