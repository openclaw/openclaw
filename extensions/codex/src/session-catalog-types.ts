import type { CodexAppServerRuntimeOptions, CodexPluginConfig } from "./app-server/config.js";
import type {
  CodexThread,
  CodexThreadForkParams,
  CodexThreadForkResponse,
  CodexThreadListParams,
  CodexThreadListResponse,
  CodexThreadTurnsListParams,
  CodexThreadTurnsListResponse,
  CodexThreadItemsListParams,
  CodexThreadItemsListResponse,
} from "./app-server/protocol.js";

export type CodexCatalogNativeThread = Pick<
  CodexThread,
  | "id"
  | "projectId"
  | "sessionId"
  | "ephemeral"
  | "name"
  | "cwd"
  | "modelProvider"
  | "cliVersion"
  | "path"
  | "originator"
  | "createdAt"
  | "updatedAt"
  | "recencyAt"
  | "preview"
  | "source"
  | "gitInfo"
  | "status"
> & { catalogError?: "oversized-thread" };

export type CodexCatalogNativePage = Omit<CodexThreadListResponse, "data"> & {
  data: CodexCatalogNativeThread[];
};

export type CodexCatalogHome = {
  assertCurrent(): void;
  sourceHomeId: string;
  hostId: string;
  label: string;
  agentDir: string;
  appServer: CodexAppServerRuntimeOptions;
  localSessionsRoot?: string;
  usesProcessHomeFallback: boolean;
};

export type CodexSessionCatalogSession = {
  threadId: string;
  sourceHomeId?: string;
  sessionId?: string;
  name?: string | null;
  fallbackName?: string;
  cwd?: string;
  status: string;
  catalogError?: "oversized-thread";
  activeFlags?: string[];
  createdAt?: number;
  updatedAt?: number;
  recencyAt?: number | null;
  source?: string;
  modelProvider?: string;
  cliVersion?: string;
  gitBranch?: string;
  sessionKey?: string;
  archived: boolean;
};

export type CodexSessionCatalogPage = {
  sessions: CodexSessionCatalogSession[];
  sourceHomeId?: string;
  canContinueCodex?: boolean;
  managedThreads?: Array<{ threadId: string; rolloutPath?: string }>;
  nextCursor?: string;
  backwardsCursor?: string;
};

export type CodexSessionCatalogPageParams = {
  cursor?: string;
  limit?: number;
  searchTerm?: string;
  cwd?: string;
};

export type CodexSessionCatalogControl = {
  forkContext?: {
    client: import("./app-server/client.js").CodexAppServerClient;
    appServer: CodexAppServerRuntimeOptions;
    pluginConfig: CodexPluginConfig;
    agentDir: string;
    localSessionsRoot?: string;
  };
  retireConnection?: () => void;
  clientId?: string;
  connectionFingerprint?: string;
  withPinnedConnection<T>(
    run: (control: CodexSessionCatalogControl) => Promise<T>,
    options?: { shareRequestTimeout: true },
  ): Promise<T>;
  initialize(): Promise<void>;
  listPage(params: CodexSessionCatalogPageParams): Promise<CodexSessionCatalogPage>;
  requireEligibleThread(threadId: string): Promise<CodexThread>;
  listDescendantPage(params: CodexThreadListParams): Promise<CodexThreadListResponse>;
  listTurnPage(params: CodexThreadTurnsListParams): Promise<CodexThreadTurnsListResponse>;
  listItemPage(params: CodexThreadItemsListParams): Promise<CodexThreadItemsListResponse>;
  forkThread(
    params: CodexThreadForkParams,
    assertCurrent?: () => void,
  ): Promise<CodexThreadForkResponse>;
  readThread(threadId: string, includeTurns?: boolean): Promise<CodexThread>;
  archiveThread(threadId: string, assertCurrent?: () => void): Promise<void>;
};

export type CodexSessionCatalogControlFactory = {
  hasActiveWork(this: void): boolean;
  disconnect(this: void): Promise<void>;
  forRequest(agentId: string, source?: CodexCatalogHome): CodexSessionCatalogControl;
  forNode(agentId?: string): Promise<{
    assertCurrent(): void;
    control: CodexSessionCatalogControl;
    sourceHomeId: string;
    codexHome: string;
    transport: CodexAppServerRuntimeOptions["start"]["transport"];
  }>;
  homesForAgent(agentId: string): Promise<readonly CodexCatalogHome[]>;
  forUpstream(
    agentId: string,
    connectionFingerprint: string,
  ): Promise<CodexSessionCatalogControl | undefined>;
};

export type CodexSessionCatalogError = {
  code: string;
  message: string;
};

export type CodexSessionCatalogHost = {
  pending?: boolean;
  hostId: string;
  label: string;
  kind: "gateway" | "node";
  connected: boolean;
  nodeId?: string;
  canContinueCodex?: boolean;
  canOpenTerminalCodex?: boolean;
  canStartTerminal?: boolean;
  sessions: CodexSessionCatalogSession[];
  nextCursor?: string;
  backwardsCursor?: string;
  error?: CodexSessionCatalogError;
};

export type CodexSessionTranscriptPage = {
  hostId: string;
  label: string;
  threadId: string;
  items: import("openclaw/plugin-sdk/session-catalog").SessionCatalogTranscriptItem[];
  nextCursor?: string;
};

export type CodexSessionCatalogParams = {
  agentId?: string;
  search?: string;
  limitPerHost?: number;
  hostIds?: string[];
  cursors?: Record<string, string>;
};
