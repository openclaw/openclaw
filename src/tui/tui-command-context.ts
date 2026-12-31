import type { Component, OverlayHandle, TUI } from "@earendil-works/pi-tui";
import type { SessionsPatchResult } from "../../packages/gateway-protocol/src/index.js";
import type { ChatLog } from "./components/chat-log.js";
import type { SetTuiActivityStatus } from "./tui-activity-status.js";
import type { TuiBackend, TuiSessionMutationResult } from "./tui-backend.js";
import type { TuiPendingImageAttachment } from "./tui-image-attachments.js";
import type { createTuiLocalCliRunner } from "./tui-local-cli.js";
import type { TuiOptions, TuiResult, TuiStateAccess } from "./tui-types.js";

export type CommandHandlerContext = {
  client: TuiBackend;
  chatLog: ChatLog;
  addConnectionNotice?: (text: string) => void;
  addLaunchRetryNotice?: (
    text: string,
    message: string,
    selection: { sessionKey: string; agentId: string },
  ) => void;
  retireLaunchRetryNotice?: (
    selection: { sessionKey: string; agentId: string },
    message: string,
  ) => void;
  tui: TUI;
  opts: TuiOptions;
  state: TuiStateAccess;
  deliverDefault: boolean;
  openOverlay: (component: Component) => OverlayHandle;
  closeOverlay: (handle: OverlayHandle) => void;
  refreshSessionInfo: () => Promise<void>;
  loadHistory: (reason?: "reset" | "toggle-thinking") => Promise<unknown>;
  setSession: (key: string, agentId?: string) => Promise<void>;
  beginNewSessionDraft?: () => (createdKey?: string) => void;
  refreshAgents: (ownsRefresh?: () => boolean) => Promise<boolean>;
  abortActive: (params?: { wholeSession?: boolean }) => Promise<void>;
  cancelQueuedStartupSubmit?: () => boolean;
  returnTextToEditor: (text: string, notice: string) => void;
  clearMessageQueue?: () => void;
  pauseMessageQueue?: (scope?: { sessionKey: string; agentId: string }) => void;
  setActivityStatus: SetTuiActivityStatus;
  onEmojiShortcodesChanged?: () => void;
  applySessionInfoFromPatch: (result: SessionsPatchResult) => void;
  applySessionMutationResult: (
    result?: TuiSessionMutationResult | null,
    requestSelection?: { sessionKey: string; agentId: string },
  ) => boolean;
  noteLocalRunId?: (runId: string) => void;
  noteLocalBtwRunId?: (runId: string, previousRunId?: string) => void;
  forgetLocalRunId?: (runId: string) => void;
  forgetLocalBtwRunId?: (runId: string, outcome?: "empty") => void;
  consumeCompletedRunForPendingSend?: (runId: string) => boolean;
  isRunObserved?: (runId: string) => boolean;
  flushPendingHistoryRefreshIfIdle?: () => void;
  reopenQuestion?: () => void | Promise<void>;
  runAuthFlow?: (params: { provider?: string }) => Promise<void | {
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    commandArgv: string;
  }>;
  localCli?: ReturnType<typeof createTuiLocalCliRunner>;
  attachImageFromPath?: (rawPath: string) => Promise<void>;
  takePendingAttachments?: () => TuiPendingImageAttachment[];
  restorePendingAttachments?: (
    attachments: readonly TuiPendingImageAttachment[],
    text: string,
    selection: { sessionKey: string; agentId: string },
  ) => void;
  requestExit: (result?: Partial<TuiResult>) => void;
};
