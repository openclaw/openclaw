import type { Element } from "solid-js";
import type { GatewaySessionRow, SessionBranch } from "../../../api/types.ts";
import type { GatewayStatusProps } from "../../../components/gateway-status.ts";
import type { PersonActivityRouting } from "../../../components/person-activity-link.ts";
import type { SessionPlacementPresentation } from "../../../components/session-placement-move-dialog.tsx";
import type { WorkspaceIconSource } from "../../../components/workspace-icon-source.ts";
import type { AgentIdentity } from "../../../lib/identity-avatar-view.ts";
import type { PresentationValue } from "../../../lib/presentation.ts";
import type { ChatHeaderSharingSnapshot } from "../chat-header-viewers-snapshot.ts";
import type { ChatMobilePeopleMentions } from "../chat-mobile-people-mentions.ts";
import type { ChatMobilePeople } from "../chat-mobile-people.ts";
import type { PaneHeaderPresence, PaneSubagentStop } from "../chat-pane-header-view.tsx";
import type { SideChatSwitcher } from "../side-chats.ts";
import type { ChatDetailsViewProps } from "./chat-details.tsx";
import type { ChatDashboardMenu, ChatPaneLayoutMenuProps } from "./chat-header-panel-actions.tsx";
import type { ChatPanePlacement } from "./chat-pane-placement.tsx";
import type {
  ChatSessionSharingProps,
  PreparedChatSessionSharing,
} from "./chat-session-sharing-shared.tsx";
import type { ChatSessionVersionsMobileProps } from "./chat-session-versions-mobile.tsx";
import type { ContinueInTerminalDialogProps } from "./continue-in-terminal-dialog.tsx";

export type ChatPaneHeaderAction = "reveal" | "copy-path" | "copy-branch";

export type ChatPaneHeaderProps = ChatPaneLayoutMenuProps & {
  onHeaderRef?: (element: HTMLElement) => void | (() => void);
  presented: PresentationValue;
  mergedChrome: boolean;
  navDrawerOpen?: boolean;
  gatewayStatus?: GatewayStatusProps | null;
  title: string;
  agent?: AgentIdentity & { name: string };
  titlePending?: boolean;
  session: GatewaySessionRow | undefined;
  incognito?: boolean;
  showOwnerChip?: boolean;
  ownerViewing?: boolean;
  personActivity?: PersonActivityRouting;
  catalog: boolean;
  catalogColor?: string;
  sessionColor?: string;
  hasVersions?: boolean;
  editing: boolean;
  renameValue: string;
  workspaceRoot: string | null;
  workspaceLabel: string | null;
  workspaceIcon: WorkspaceIconSource | null;
  parentSession: {
    key: string;
    title: string;
  } | null;
  sideChats?: SideChatSwitcher;
  branch: string | null;
  branches: SessionBranch[];
  branchSwitchDisabledReason: string | null;
  platform: string | null;
  canReveal: boolean;
  copiedAction: ChatPaneHeaderAction | null;
  renameDisabledReason?: string;
  runningSubagentCount?: number;
  dashboardWidgetMenu?: Parameters<typeof ChatDashboardMenu>[0]["widgetMenu"];
  setDashboardControls?: (action: Element | undefined) => void;
  panelActionDestinations?: { main: boolean; side: boolean };
  externalPanelsToggle?: boolean;
  detailsControl?: ChatDetailsViewProps;
  onOpenDetails?: (source: HTMLElement) => void;
  conversationVisible?: boolean;
  onToggleConversation?: () => void;
  runAction?: Parameters<typeof PaneSubagentStop>[0];
  presence?: Parameters<typeof PaneHeaderPresence>[0];
  sharingControl?: ChatSessionSharingProps;
  sharingPlaceholder?: ChatHeaderSharingSnapshot;
  mobileSharing?: PreparedChatSessionSharing;
  mobileVersions?: ChatSessionVersionsMobileProps;
  mobilePeople?: ChatMobilePeople;
  mobilePeopleMentions?: ChatMobilePeopleMentions;
  onOpenDashboard?: (source: HTMLElement) => void;
  publicAccessIndicator?: ChatSessionSharingProps;
  readMachineName?: () => Promise<string | undefined>;
  onMobilePlacementStop?: (machineName?: string) => Promise<void>;
  onMobilePlacementMove?: (presentation: SessionPlacementPresentation) => Promise<void>;
  placementControl?: Parameters<typeof ChatPanePlacement>[0];
  sessionMenuView?: Pick<
    HTMLElementTagNameMap["openclaw-chat-header-session-menu"],
    | "session"
    | "onboarding"
    | "preferencesBrowserOnly"
    | "settings"
    | "bubbleModeEnabled"
    | "mainKey"
    | "onSettingsChange"
  >;
  sessionMenuAction?: Omit<
    HTMLElementTagNameMap["openclaw-chat-header-session-menu"],
    keyof HTMLElement | "updateComplete" | "openMenu" | "readTrigger"
  >;
  onBeginRename: () => void;
  onRenameInput: (value: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onMenuOpenChange: (open: boolean) => void;
  onMenuAction: (action: ChatPaneHeaderAction) => void;
  onOpenParentSession: (sessionKey: string) => void;
  onOpenAgentSettings?: (agentId: string) => void;
  onBranchSelect: (leafEntryId: string) => void;
  onVersionsOpenChange?: (open: boolean, close?: () => void) => void;
};

export type ChatPaneHeaderPresentation = {
  header: ChatPaneHeaderProps;
  continueInTerminal?: ContinueInTerminalDialogProps;
};
