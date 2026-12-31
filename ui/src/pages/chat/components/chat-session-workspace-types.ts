import type { ArtifactsListResult } from "../../../../../packages/gateway-protocol/src/schema/artifacts.js";
import type { GatewayBrowserClient, GatewayHelloOk } from "../../../api/gateway.ts";
import type { SessionWorkspaceListResult } from "../../../api/types.ts";
import type { PanelUnavailableReason } from "../../../app/panel-availability.ts";
import type { UiSettings } from "../../../app/settings.ts";
import type { SessionCapability, SessionScopeHost } from "../../../lib/sessions/index.ts";
import type {
  SessionWorkspaceFilter,
  SessionWorkspaceTreeState,
  SessionWorkspaceNavigation,
  SessionWorkspaceDirectory,
  SessionWorkspaceMobileNavigation,
  SessionWorkspacePreview,
  SidebarContent,
  SidebarSelection,
} from "./chat-sidebar-content-types.ts";

export type SessionWorkspaceArtifacts = {
  attachments?: NonNullable<ArtifactsListResult["attachments"]> & { atRequest: WeakSet<object> };
  readResult?: Promise<void>;
  items: NonNullable<SessionWorkspaceListResult["artifacts"]>;
  resolved: boolean;
  loaded: boolean;
  loading: boolean;
  error: string | null;
};

export type SessionWorkspaceState = {
  fileLinksRevision?: number;
  fileLinksRetired?: boolean;
  retireFileLinks?: () => void;
  readResult?: Promise<void>;
  catalogNavigation?: SessionWorkspaceNavigation;
  pendingPreview?: { id: string; disposition: "pinned" | "preview" };
  mobileNavigation?: SessionWorkspaceMobileNavigation;
  tree?: SessionWorkspaceTreeState;
  directories?: Record<string, SessionWorkspaceDirectory>;
  artifacts?: SessionWorkspaceArtifacts;
  assistantArtifacts?: SessionWorkspaceArtifacts;

  navigationOrder?: number;
  previews: SessionWorkspacePreview[];
  activePreviewId: string | null;
  filter: SessionWorkspaceFilter;
  activeId: string | null;
  agentId: string;
  browserPath: string;
  browserSearch: string;
  contentSearch?: { search: string; request: Promise<unknown> };
  searchContents?: boolean;
  browserSearchTimer: ReturnType<typeof globalThis.setTimeout> | null;
  connectionEpoch: number;
  diffContent?: Extract<SidebarContent, { kind: "session-diff" }>;
  error: string | null;
  errorOwner?: object;
  pendingReveal?: string;
  list: (SessionWorkspaceListResult & { revealPath?: string }) | null;
  loading: boolean;
  pendingReload: boolean;
  sessionKey: string;
};

export type SessionWorkspaceHost = {
  chatMessages?: readonly unknown[];
  sessionKey: string;
  readonly sessionWorkspaceReadDisabledReason?: string | null;
  readonly sessionWorktreeRemoved?: boolean;
  sessions: SessionCapability;
  client: GatewayBrowserClient | null;
  connected: boolean;
  connectionEpoch: number;
  hello: GatewayHelloOk | null;
  resourceBasePath?: string;
  terminalAvailable?: boolean;
  browserPanelAvailable?: boolean;
  browserPanelUnavailableReason?: PanelUnavailableReason | null;
  assistantAgentId?: string | null;
  agentsList?: SessionScopeHost["agentsList"];
  settings?: UiSettings;
  sessionWorkspaceState?: SessionWorkspaceState;
  sessionWorkspaceDraftScope?: string;
  sessionWorkspaceDraftContext?: { sessionTitle?: string; paneLabel?: string };
  sidebarContent: SidebarSelection | null;
  handleOpenSidebar: (content: SidebarSelection | null) => void;
};
