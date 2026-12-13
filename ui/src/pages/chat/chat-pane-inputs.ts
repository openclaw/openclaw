import type { ChatPaneRuntime } from "./chat-pane-render.ts";

/** The native host registration and retained view share one input contract. */
export const chatPaneProperties = {
  mcpAppLaunch: { default: undefined },
  paneId: { default: "single" },
  paneLabel: { default: undefined },
  presentationId: { default: "single" },
  chatMessagesBySession: { default: undefined },
  sessionSnapshotStore: { default: undefined },
  sessionKey: { default: "" },
  catalogProfileRelation: { default: undefined },
  routeLoadingSkeleton: { default: false },
  routeResolutionPending: { default: false },
  agentId: { default: undefined },
  inputRegion: { default: "page" as const },
  compact: { default: false },
  subagentReader: { default: undefined },
  workContext: { default: undefined },
  workContextAttachment: { default: undefined, attribute: false },
  visuallyPresented: { default: true },
  presented: { default: true },
  active: { default: false },
  draft: { default: undefined },
  routeMessageId: { default: undefined },
  focusComposer: { default: false },
  wakeInvitation: { default: false },
  ownsRouteComposer: { default: false },
  dashboardExpanded: { default: false },
  routeFace: { default: undefined },
  onFaceChange: { default: undefined },
  onFocusPane: { default: undefined },
  onPaneSessionChange: { default: undefined },
  onSessionDeleted: { default: undefined },
  viewport: { default: undefined, attribute: false },
  onboarding: { default: false },
  onSplitDown: { default: undefined },
  onSplitRight: { default: undefined },
  onClosePane: { default: undefined },
  boardProvider: { default: undefined },
} satisfies {
  [Key in keyof ChatPaneRuntime]?: { default: ChatPaneRuntime[Key]; attribute?: false };
};

export type ChatPaneProps = Pick<ChatPaneRuntime, keyof typeof chatPaneProperties>;

// SAFETY: This checked literal owns every enumerable input key.
export const chatPanePropertyKeys = Object.keys(chatPaneProperties) as (keyof ChatPaneProps)[];
