import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import type {
  SidebarSessionMutationResult,
  SidebarSessionMutationScope,
} from "../../components/app-sidebar-session-types.ts";
import type { SessionManagementAction } from "../../components/session-menu-actions.ts";
import type { ChatPaneConnectionScope } from "./chat-pane-shared.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import type { buildContinueInTerminalCommand } from "./continue-in-terminal-command.ts";

export type ReadContinueInTerminalCommand = (
  row: GatewaySessionRow,
  client: GatewayBrowserClient,
) => ReturnType<typeof buildContinueInTerminalCommand>;

export type ContinueInTerminalDialogState = {
  readCommand: ReadContinueInTerminalCommand;
  qualifiedSessionKey: string;
  selectedGatewayUrl: string;
  clientGatewayUrl: string;
  scope: ChatPaneConnectionScope;
};

export type HeaderMenuAction =
  | Exclude<SessionManagementAction, { kind: "fork" }>
  | { kind: "fork"; title?: string }
  | { kind: "continue-in-terminal" }
  | { kind: "move-to-project" }
  | { kind: "stop-cloud-worker" }
  | { kind: "plugin"; id: string };
export type HeaderMenuActionKind = HeaderMenuAction["kind"];

export type HeaderSessionOperation = Exclude<
  HeaderMenuAction,
  {
    kind:
      | "move-session"
      | "stop-cloud-worker"
      | "open-in"
      | "copy-session-id"
      | "copy-session-link"
      | "copy-session-preview-link"
      | "copy-markdown"
      | "open-new-tab"
      | "open-new-window"
      | "split-right"
      | "split-below"
      | "continue-in-terminal"
      | "move-to-project"
      | "toggle-pin"
      | "new-group"
      | "plugin";
  }
>;

type ChatHeaderSessionActionOwner = {
  context: ApplicationContext;
  state: ChatPageHost | undefined;
  mergedChrome: boolean;
  headerOutcomeOwner: string;
  changeHeaderPlacement(row: GatewaySessionRow, mode: "move" | "reclaim"): Promise<void>;
  canArchiveHeaderSession(row: GatewaySessionRow): boolean;
  beginHeaderRename(row: GatewaySessionRow): void;
  ownsHeaderOutcome(owner: string): boolean;
  openContinueInTerminalDialog(
    row: GatewaySessionRow,
    readCommand: ReadContinueInTerminalCommand,
  ): void;
  openHeaderSessionGroup(
    moveToGroup: (name: string) => Promise<SidebarSessionMutationResult | void>,
  ): Promise<void>;
  publishHeaderError(error: unknown, owner?: string): void;
  presented: boolean;
  paneId: string;
  onPaneSessionChange?: (paneId: string, nextSessionKey: string) => boolean | void;
  headerSessionDraftAbortController: AbortController;
  resolveHeaderSessionTitle(row: GatewaySessionRow | undefined): string;
  isHeaderSessionActionCurrent(scope: SidebarSessionMutationScope, owner: string): boolean;
  captureHeaderSessionActionScope(
    allowDeferred?: boolean,
  ): (SidebarSessionMutationScope & { signal: AbortSignal }) | null;
};

export type ChatHeaderSessionActionSource = {
  /** Keep mutation authority outside the menu's deep presentation projection. */
  readOwner: () => ChatHeaderSessionActionOwner;
  readRow: () => GatewaySessionRow | undefined;
  stopDisabledReason: string | undefined;
  workspaceRoot: string | null;
};

export type ChatHeaderWorkspaceDataOwner = Pick<
  ChatHeaderSessionActionOwner,
  "context" | "ownsHeaderOutcome"
> & {
  headerPresentation: {
    platform: string | null;
    worktreePaths: Map<string, { loading?: boolean; path?: string | null }>;
    branches: Map<string, { loading?: boolean; value?: string | null }>;
  };
};
