import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import {
  Container,
  Loader,
  matchesKey,
  Text,
  TuiMainScreen,
  type Component,
} from "@earendil-works/pi-tui";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { classifyGatewayConnectFailure } from "../../packages/gateway-protocol/src/connect-error-details.js";
import type { CommandEntry } from "../../packages/gateway-protocol/src/index.js";
import {
  resolveAgentIdByWorkspacePath,
  resolveDefaultAgentId,
  resolveSessionAgentId,
  tryResolveDefaultAgentId,
} from "../agents/agent-scope.js";
import { isAbortRequestText } from "../auto-reply/reply/abort-primitives.js";
import { normalizeThinkLevel } from "../auto-reply/thinking.shared.js";
import { formatCliCommand } from "../cli/command-format.js";
import { tryResolveLegacyCompatibilityAgentId } from "../config/legacy.default-agent-owner.js";
import { resolveConfigPath, resolveGatewayPort } from "../config/paths.js";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { resolveCanonicalMainSessionKey } from "../config/sessions/main-session-key.js";
import { isSameSessionOccurrence } from "../config/sessions/session-archive-undo.js";
import { resolvePersistedSessionStoreOwnerForKey } from "../config/sessions/session-store-owner.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import { throwSettledAggregate } from "../infra/error-graph-internal.js";
import { resolveCurrentOpenClawCliInvocation } from "../infra/openclaw-cli-invocation.js";
import { tryProcessCwd } from "../infra/safe-cwd.js";
import { registerUncaughtExceptionHandler } from "../infra/unhandled-rejections.js";
import { setConsoleSubsystemFilter, withConsoleSubsystemsSuppressed } from "../logging/console.js";
import { redactToolPayloadText } from "../logging/redact.js";
import { loggingState } from "../logging/state.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  normalizeAgentId,
  normalizeMainKey,
  parseAgentSessionKey,
  toAgentStoreSessionKey,
} from "../routing/session-key.js";
import { isAcpSessionKey } from "../sessions/session-key-utils.js";
import { ChatLog } from "./components/chat-log.js";
import { ComposerLayout } from "./components/composer-layout.js";
import { CustomEditor } from "./components/custom-editor.js";
import { QueuedMessages } from "./components/queued-messages.js";
import { editorTheme, tuiTheme as theme } from "./theme/theme.js";
import { createA11yStatusReporter, formatElapsed, withTuiA11y } from "./tui-a11y.js";
import {
  createTuiProgramStatusReporter,
  formatTuiActivityStatusLabel,
  isTuiBusyActivityStatus,
  type SetTuiActivityStatus,
  type TuiCompletionCue,
  type TuiRunOutcome,
} from "./tui-activity-status.js";
import { createTuiAuthChildOwner } from "./tui-auth-child.js";
import { createTuiAutocompleteProvider } from "./tui-autocomplete.js";
import type { TuiBackend } from "./tui-backend.js";
import { createBtwPresenter } from "./tui-btw-overlay.js";
import { createTuiBusyQueue } from "./tui-busy-queue.js";
import { hasLocalClipboardDisplay, readLocalClipboardImage } from "./tui-clipboard-local.js";
import {
  createOsc5522ClipboardController,
  sanitizeBracketedPasteText,
} from "./tui-clipboard-osc5522.js";
import { createCommandHandlers, loadTuiCommandsModule } from "./tui-command-handlers.js";
import {
  getBootstrapSlashCommands,
  isTuiBtwCommand,
  parseTuiCommandFast,
  resolveTuiCommandDescriptor,
  shouldSubmitExactArgumentCompletion,
} from "./tui-command-rows.js";
import { createEventHandlers } from "./tui-event-handlers.js";
import {
  formatTuiErrorMessage,
  formatTuiFooter,
  sanitizeRenderableLine,
  sanitizeRenderableText,
} from "./tui-formatters.js";
import {
  createPendingImageAttachmentFromBytes,
  formatByteSize,
  formatPendingImagesBar,
  loadPendingImageFromFile,
  parsePastedImageFilePaths,
  resolveExistingPastedImagePaths,
  TUI_MAX_PENDING_IMAGES,
  type SupportedTuiImageMimeType,
  type TuiPendingImageAttachment,
} from "./tui-image-attachments.js";
import { createTuiLastSessionRestore } from "./tui-last-session-restore.js";
import {
  buildTuiLastSessionScopeKey,
  createRememberSessionKeyWriter,
  writeTuiLastSessionKey,
} from "./tui-last-session.js";
import {
  queueScopeKey,
  type TuiQueuedEntry,
  type TuiQueuedSessionScope,
} from "./tui-message-queue.js";
import { createOverlayHandlers } from "./tui-overlays.js";
import { createTuiPluginApprovalController } from "./tui-plugin-approvals.js";
import { TuiProcessTerminal } from "./tui-process-terminal.js";
import { createTuiQuestionController } from "./tui-questions.js";
import { createSessionActions } from "./tui-session-actions.js";
import { captureTuiSessionIncarnation, matchesTuiSessionSelection } from "./tui-session-events.js";
import {
  readTuiSessionProjectionScope,
  reduceTuiSessionProjection,
  retireTuiPrivateCommandDisplay,
} from "./tui-session-projection.js";
import { createTuiRunIdTracker } from "./tui-session-run-coordinator.js";
import { beginTuiShutdown } from "./tui-shutdown.js";
import { createDeferredTuiBackend } from "./tui-startup-backend.js";
import { createTuiStartupSubmitQueue, type QueuedStartupSubmit } from "./tui-startup-queue.js";
import { clearPendingSubmit, type TuiChatSubmitSnapshot } from "./tui-submit-state.js";
import {
  createEditorSubmitHandler,
  createSubmitBurstCoalescer,
  resolveEditorSubmitAction,
  shouldEnableWindowsGitBashPasteFallback,
  type TuiSubmitAction,
} from "./tui-submit.js";
import { createTuiTaskSuggestionController } from "./tui-task-suggestions.js";
import type {
  SessionScope,
  TuiBoundGateway,
  TuiHistoryLoadResult,
  TuiOptions,
  TuiResult,
  TuiStateAccess,
} from "./tui-types.js";
import { buildWaitingStatusMessage, defaultWaitingPhrases } from "./tui-waiting.js";

const OPENAI_CODEX_PROVIDER = "openai";
const TUI_AUTH_COMMAND_MAX_CHARS = 320;
const SESSION_SUBSCRIPTION_MAX_ATTEMPTS = 5;
const SESSION_SUBSCRIPTION_RETRY_DELAY_MS = 25;
const tuiAuthLog = createSubsystemLogger("tui/auth");

type RunTuiOptions = TuiOptions & {
  agentId?: string;
  backend?: TuiBackend;
  submitBurstWindowMs?: number;
  onSubmitBurstCaptured?: (value: string) => void;
  boundGateway?: TuiBoundGateway;
  config?: OpenClawConfig;
  title?: string;
};

export function formatTuiAuthCommandArgv(command: string, args: readonly string[]): string {
  const value = sanitizeRenderableLine(redactToolPayloadText(JSON.stringify([command, ...args])));
  return value.length > TUI_AUTH_COMMAND_MAX_CHARS
    ? `${truncateUtf16Safe(value, TUI_AUTH_COMMAND_MAX_CHARS - 1)}…`
    : value;
}

export function resolveTuiSessionKey(params: {
  raw?: string;
  sessionScope: SessionScope;
  currentAgentId: string;
  sessionMainKey: string;
}) {
  const trimmed = (params.raw ?? "").trim();
  if (!trimmed || trimmed.toLowerCase() === "global") {
    return resolveCanonicalMainSessionKey({
      agentId: params.currentAgentId,
      mainKey: params.sessionMainKey,
      sessionScope: params.sessionScope,
    });
  }
  if (trimmed === "unknown") {
    return trimmed;
  }
  return toAgentStoreSessionKey({
    agentId: params.currentAgentId,
    requestKey: trimmed,
    mainKey: params.sessionMainKey,
  });
}

export function resolveTuiSessionSelection(params: {
  raw?: string;
  cfg: OpenClawConfig;
  sessionScope: SessionScope;
  currentAgentId: string;
  sessionMainKey: string;
}): { key: string; agentId: string } {
  const trimmed = (params.raw ?? "").trim();
  const parsed = parseAgentSessionKey(trimmed);
  const persistedOwner = trimmed
    ? resolvePersistedSessionStoreOwnerForKey(params.cfg, trimmed)
    : undefined;
  const agentId = parsed?.agentId
    ? normalizeAgentId(parsed.agentId)
    : persistedOwner?.kind === "configured"
      ? persistedOwner.agentId
      : trimmed
        ? resolveSessionAgentId({
            config: params.cfg,
            sessionKey: trimmed,
            fallbackAgentId: params.currentAgentId,
          })
        : params.currentAgentId;
  const mainKey = normalizeMainKey(params.sessionMainKey);
  const keepDurableBareKey =
    !parsed &&
    persistedOwner?.kind === "configured" &&
    trimmed.toLowerCase() !== "global" &&
    trimmed !== "unknown" &&
    trimmed.toLowerCase() !== "main" &&
    trimmed.toLowerCase() !== mainKey;
  return {
    key: keepDurableBareKey
      ? trimmed
      : resolveTuiSessionKey({
          raw: trimmed,
          sessionScope: params.sessionScope,
          currentAgentId: agentId,
          sessionMainKey: params.sessionMainKey,
        }),
    agentId,
  };
}

export function resolveInitialTuiAgentId(params: {
  cfg: OpenClawConfig;
  fallbackAgentId?: string;
  initialSessionInput?: string;
  agentId?: string;
}) {
  const initialSessionInput = (params.initialSessionInput ?? "").trim();
  const explicitAgentId = resolveExplicitInitialTuiAgentId(params);
  if (explicitAgentId) {
    return explicitAgentId;
  }
  const effectiveUnscopedSessionKey = initialSessionInput
    ? initialSessionInput
    : params.cfg.session?.scope === "global"
      ? "global"
      : undefined;
  // A fixed session store already has an owner; the working directory must not override it.
  if (
    resolvePersistedSessionStoreOwnerForKey(params.cfg, effectiveUnscopedSessionKey).kind !== "none"
  ) {
    return resolveSessionAgentId({
      config: params.cfg,
      sessionKey: effectiveUnscopedSessionKey,
      fallbackAgentId: params.fallbackAgentId,
    });
  }

  const cwd = tryProcessCwd();
  const inferredFromWorkspace = cwd ? resolveAgentIdByWorkspacePath(params.cfg, cwd) : null;
  if (inferredFromWorkspace) {
    return inferredFromWorkspace;
  }

  return normalizeAgentId(
    params.fallbackAgentId ??
      tryResolveLegacyCompatibilityAgentId(params.cfg) ??
      resolveDefaultAgentId(params.cfg, {
        surface: "TUI startup",
        hint: `Pass an agent-scoped --session key (e.g., '${formatCliCommand("openclaw tui --session agent:agentname:main")}').`,
      }),
  );
}

function resolveExplicitInitialTuiAgentId(params: {
  initialSessionInput?: string;
  agentId?: string;
}): string | null {
  const parsed = parseAgentSessionKey((params.initialSessionInput ?? "").trim());
  const explicitAgentId = parsed?.agentId ?? params.agentId?.trim();
  return explicitAgentId ? normalizeAgentId(explicitAgentId) : null;
}

export function resolveGatewayDisconnectState(
  input: {
    details?: unknown;
    reason?: string | null;
  } = {},
): {
  connectionStatus: string;
  activityStatus: string;
  remediation?: string;
} {
  if (input.reason === "gateway starting") {
    return {
      connectionStatus: "gateway starting",
      activityStatus: "starting up",
    };
  }
  const failure = classifyGatewayConnectFailure(input);
  const reasonLabel =
    failure.userMessage === "gateway unreachable" ? "closed" : failure.userMessage;
  return {
    connectionStatus: `gateway disconnected: ${reasonLabel}`,
    activityStatus:
      failure.kind === "pairing-required"
        ? "device approval needed: preview latest request"
        : failure.kind === "rate-limited"
          ? "gateway authentication temporarily rate-limited"
          : failure.kind === "identity-proxy"
            ? "identity-aware proxy rejected connection"
            : failure.remediation
              ? "gateway authentication needs attention"
              : "idle",
    remediation: failure.remediation,
  };
}

export function createBackspaceDeduper() {
  let previousBackspace: { data: string; at: number } | undefined;

  return (data: string): string => {
    if ((data !== "\x08" && data !== "\x7f") || !matchesKey(data, "backspace")) {
      previousBackspace = undefined;
      return data;
    }
    const at = Date.now();
    const isDuplicate =
      previousBackspace !== undefined &&
      previousBackspace.data !== data &&
      at - previousBackspace.at <= 8;
    previousBackspace = isDuplicate ? undefined : { data, at };
    return isDuplicate ? "" : data;
  };
}

export function isIgnorableTuiStopError(error: unknown): boolean {
  const err = asOptionalObjectRecord(error);
  if (err?.code === "EBADF" && err.syscall === "setRawMode") {
    return true;
  }
  const message = typeof err?.message === "string" ? err.message : "";
  return /setRawMode/i.test(message) && /EBADF/i.test(message);
}

export function stopTuiSafely(stop: () => void): void {
  try {
    stop();
  } catch (error) {
    if (!isIgnorableTuiStopError(error)) {
      throw error;
    }
  }
}

export function isTuiTerminalLossError(error: unknown): boolean {
  const err = asOptionalObjectRecord(error);
  if (err?.code === "EIO" || err?.code === "EPIPE") {
    return true;
  }
  const message = typeof err?.message === "string" ? err.message : "";
  const syscall = typeof err?.syscall === "string" ? err.syscall : "";
  return (
    /\b(EIO|EPIPE)\b/i.test(message) && /\b(read|write|TTY|stdin|stdout)\b/i.test(message + syscall)
  );
}

export function installTuiTerminalLossExitHandler(requestExit: () => void): () => void {
  const { stdin, stdout } = process;
  let requested = false;
  const requestOnce = (): void => {
    if (requested) {
      return;
    }
    requested = true;
    requestExit();
  };
  const removeUncaughtExceptionHandler = registerUncaughtExceptionHandler((error) => {
    if (!isTuiTerminalLossError(error)) {
      return false;
    }
    requestOnce();
    return true;
  });
  stdin.on("end", requestOnce);
  stdin.on("close", requestOnce);
  stdout.on("close", requestOnce);
  return () => {
    removeUncaughtExceptionHandler();
    stdin.off("end", requestOnce);
    stdin.off("close", requestOnce);
    stdout.off("close", requestOnce);
  };
}

export function createDeferredTuiFinish(): {
  requestFinish: () => void;
  setFinish: (finish: () => void) => void;
  clearFinish: () => void;
} {
  let finishTui: (() => void) | null = null;
  let finishRequested = false;
  return {
    requestFinish: () => {
      const finish = finishTui;
      if (finish) {
        finish();
        return;
      }
      finishRequested = true;
    },
    setFinish: (finish) => {
      finishTui = finish;
      if (finishRequested) {
        finish();
      }
    },
    clearFinish: () => {
      finishTui = null;
    },
  };
}

type DrainableTui = {
  stop: () => void;
  terminal?: {
    drainInput?: (maxMs?: number, idleMs?: number) => Promise<void>;
  };
};

const TUI_SHUTDOWN_DRAIN_MAX_MS = 500;
const TUI_SHUTDOWN_DRAIN_IDLE_MS = 100;

function writeUnsentQueue(entries: readonly TuiQueuedEntry[]): void {
  if (entries.length === 0) {
    return;
  }
  const lines = entries.map(({ sessionKey, raw, attachments }) =>
    [
      `[${sessionKey}]`,
      sanitizeRenderableText(raw),
      ...attachments.map((item) => `[image: ${sanitizeRenderableLine(item.fileName)}]`),
    ]
      .filter(Boolean)
      .join(" "),
  );
  process.stdout.write(`Queued but not sent (${entries.length}):\n${lines.join("\n")}\n`);
}

export async function drainAndStopTuiSafely(tui: DrainableTui): Promise<void> {
  if (typeof tui.terminal?.drainInput === "function") {
    try {
      await tui.terminal.drainInput(TUI_SHUTDOWN_DRAIN_MAX_MS, TUI_SHUTDOWN_DRAIN_IDLE_MS);
    } catch {}
  }
  stopTuiSafely(() => tui.stop());
}

export function resolveTuiToolsToggleActivityStatus(params: {
  currentStatus: string;
  toolsExpanded: boolean;
}): string {
  const toolsStatus = params.toolsExpanded ? "tools expanded" : "tools collapsed";
  if (isTuiBusyActivityStatus(params.currentStatus)) {
    return params.currentStatus;
  }
  return toolsStatus;
}

type CtrlCAction = "clear" | "warn" | "exit";
type TuiCtrlCAction = CtrlCAction | "closing";

export function resolveCtrlCAction(params: {
  hasInput: boolean;
  now: number;
  lastCtrlCAt: number;
}): { action: CtrlCAction; nextLastCtrlCAt: number } {
  if (!params.hasInput && params.now - params.lastCtrlCAt <= 1000) {
    return {
      action: "exit",
      nextLastCtrlCAt: params.lastCtrlCAt,
    };
  }
  return {
    action: params.hasInput ? "clear" : "warn",
    nextLastCtrlCAt: params.now,
  };
}

export function resolveTuiCtrlCAction(params: {
  hasInput: boolean;
  now: number;
  lastCtrlCAt: number;
  exitRequested?: boolean;
  wasDisconnected?: boolean;
}): { action: TuiCtrlCAction; nextLastCtrlCAt: number } {
  if (params.exitRequested === true) {
    return { action: "closing", nextLastCtrlCAt: params.lastCtrlCAt };
  }
  if (!params.hasInput && params.wasDisconnected === true) {
    return { action: "exit", nextLastCtrlCAt: params.lastCtrlCAt };
  }
  return resolveCtrlCAction(params);
}

export function createTuiConnectionLineage() {
  let phase: "initial" | "connected" | "disconnected" = "initial";
  return {
    connect: () => {
      const reconnected = phase === "disconnected";
      phase = "connected";
      return reconnected;
    },
    disconnect: () => {
      if (phase !== "initial") {
        phase = "disconnected";
      }
    },
    wasDisconnected: () => phase === "disconnected",
  };
}

export async function runTui(opts: RunTuiOptions): Promise<TuiResult> {
  const previousConsoleSubsystemFilter = loggingState.consoleSubsystemFilter;
  return await withConsoleSubsystemsSuppressed(async () => {
    if (opts.local === true && opts.backend === undefined) {
      const { runWithLocalStateOwner } = await import("../cli/local-state-owner.js");
      return await runWithLocalStateOwner({
        method: "tui --local",
        params: {},
        target: "agent state",
        onForeignOwner: "refuse",
        onlineAlternative: "Omit --local to connect to the Gateway.",
        runLocal: () => runTuiUnlocked(opts, previousConsoleSubsystemFilter),
      });
    }
    return await runTuiUnlocked(opts, previousConsoleSubsystemFilter);
  });
}

async function runTuiUnlocked(
  opts: RunTuiOptions,
  previousConsoleSubsystemFilter: string[] | null,
): Promise<TuiResult> {
  const isLocalMode = opts.local === true || opts.backend !== undefined;
  const loadFallbackConfig = async (): Promise<OpenClawConfig> => {
    const { captureRuntimeConfigAsyncReader } = await import("../config/config.js");
    const readOptions = { skipPluginValidation: !isLocalMode, observe: isLocalMode };
    let currentPath = resolveConfigPath(process.env);
    const seenPaths = new Set([currentPath]);
    let loaded = await captureRuntimeConfigAsyncReader(readOptions)();
    for (;;) {
      const redirectedPath = resolveConfigPath(process.env);
      if (redirectedPath === currentPath || seenPaths.has(redirectedPath)) {
        return loaded;
      }
      seenPaths.add(redirectedPath);
      currentPath = redirectedPath;
      clearRuntimeConfigSnapshot();
      loaded = await captureRuntimeConfigAsyncReader(readOptions)();
    }
  };
  const config = opts.config ?? getRuntimeConfigSnapshot() ?? (await loadFallbackConfig());
  return await withTuiA11y({ flag: opts.screenReader, config }, (screenReader) =>
    runConfiguredTui(opts, previousConsoleSubsystemFilter, config, isLocalMode, screenReader),
  );
}

async function runConfiguredTui(
  opts: RunTuiOptions,
  previousConsoleSubsystemFilter: string[] | null,
  config: OpenClawConfig,
  isLocalMode: boolean,
  screenReader: boolean,
): Promise<TuiResult> {
  const cliInvocation = resolveCurrentOpenClawCliInvocation([]);
  const resolveUsableCwd = () => tryProcessCwd() ?? cliInvocation.cwd;
  const initialSessionInput = (opts.session ?? "").trim();
  const sessionScope = config.session?.scope ?? "per-sender";
  const sessionMainKey = normalizeMainKey(config.session?.mainKey);
  const configuredDefaultAgentId = tryResolveDefaultAgentId(config);
  const initialAgentId = resolveInitialTuiAgentId({
    cfg: config,
    fallbackAgentId: configuredDefaultAgentId,
    initialSessionInput,
    agentId: opts.agentId,
  });
  const agentDefaultId = configuredDefaultAgentId ?? initialAgentId;
  const agentNames = new Map<string, string>();
  const initialConnectionStatus = isLocalMode ? "starting local runtime" : "connecting";
  const readyStatus = isLocalMode ? "local ready" : "connected";
  const stoppedStatus = isLocalMode ? "local stopped" : "disconnected";
  let connectionGeneration = 0;
  let hasEverConnected = false;
  let startupFailed = false;
  const connectionLineage = createTuiConnectionLineage();
  const startupSubmitQueue = createTuiStartupSubmitQueue();
  let remediationShown = false;
  const localRunIds = createTuiRunIdTracker();

  const deliverDefault = opts.deliver ?? false;
  const thinkingLevelOverride = normalizeThinkLevel(opts.thinking);
  let dynamicSlashCommands: CommandEntry[] = [];
  let dynamicSlashCommandsKey: string | null = null;
  let dynamicSlashCommandsInFlightKey: string | null = null;
  let dynamicSlashCommandsRequestId = 0;
  let dynamicSlashCommandsRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let backgroundStartupTimer: ReturnType<typeof setTimeout> | null = null;
  let backgroundHydrationTimer: ReturnType<typeof setTimeout> | null = null;
  let exitRequested = false;
  const isCurrentConnection = (generation: number) =>
    generation === connectionGeneration && !exitRequested;
  let exitResult: TuiResult = { exitReason: "exit" };
  const authChild = createTuiAuthChildOwner();
  const authAbort = new AbortController();
  const toolInstallAbort = new AbortController();
  let authCompletion: Promise<void> | undefined;

  let currentAgentId = initialAgentId;
  let currentSessionKey = "";
  let currentSessionId: string | null = null;
  let resetReloadConnection: number | undefined;
  const editorKey = (agentId: string, sessionKey: string) => queueScopeKey({ agentId, sessionKey });
  const generationKey = () => editorKey(currentAgentId, currentSessionKey);
  type SessionGeneration = {
    value: number;
    lifetime: AbortController;
    identity?: { sessionId: string; lifecycleRevision?: string; fromSnapshot: boolean };
    replacement?: "observed" | "reset";
  };
  const sessionGenerations = new Map<string, SessionGeneration>();
  function generationForSession(key = generationKey()): SessionGeneration {
    let current = sessionGenerations.get(key);
    if (!current) {
      current = { value: 0, lifetime: new AbortController() };
      sessionGenerations.set(key, current);
    }
    return current;
  }
  function observeSession(value: string, snapshot?: { lifecycleRevision?: string }) {
    const key = generationKey();
    const previous = generationForSession(key).identity;
    const sameId = previous?.sessionId === value;
    if (sameId && (!snapshot || (previous.fromSnapshot && !snapshot.lifecycleRevision))) {
      return;
    }
    const next = {
      sessionId: value,
      lifecycleRevision: snapshot?.lifecycleRevision,
      fromSnapshot: Boolean(snapshot),
    };
    if (
      previous &&
      (!sameId || (previous.fromSnapshot && !isSameSessionOccurrence(previous, next)))
    ) {
      busyQueue.pause();
      state.sessionGeneration += 1;
      invalidateSessionRunOwnership();
      const current = generationForSession(key);
      current.replacement = "observed";
      const replacement = current.lifetime.signal;
      queueMicrotask(() => {
        if (
          !exitRequested &&
          state.isConnected &&
          !replacement.aborted &&
          key === generationKey() &&
          !state.historyLoaded &&
          !sessionActions.hasPendingHistory()
        ) {
          void loadHistory("reset");
        }
      });
      reduceTuiSessionProjection(state, {
        type: "sessionReset",
        scope: readTuiSessionProjectionScope(state),
      });
    }
    generationForSession(key).identity = next;
  }
  const state: TuiStateAccess & { sessionGeneration: number } = {
    agentDefaultId,
    sessionMainKey,
    sessionScope,
    agents: [],
    get currentAgentId() {
      return currentAgentId;
    },
    set currentAgentId(value: string) {
      if (currentAgentId === value) {
        return;
      }
      clearSessionBtw();
      currentAgentId = value;
      invalidateSessionRunOwnership();
      notifySessionChanged();
    },
    get currentSessionKey() {
      return currentSessionKey;
    },
    set currentSessionKey(value: string) {
      if (!matchesTuiSessionSelection(this, { agentId: currentAgentId, sessionKey: value })) {
        clearSessionBtw();
      }
      currentSessionKey = value;
      notifySessionChanged();
    },
    get currentSessionId() {
      return currentSessionId;
    },
    set currentSessionId(value: string | null) {
      if (value) {
        observeSession(value);
      }
      currentSessionId = value;
    },
    get sessionOccurrence() {
      const identity = generationForSession().identity;
      return identity?.fromSnapshot ? identity : undefined;
    },
    get sessionGenerationSignal() {
      return generationForSession().lifetime.signal;
    },
    get sessionGeneration() {
      return generationForSession().value;
    },
    set sessionGeneration(value: number) {
      if (value > this.sessionGeneration) {
        const current = generationForSession();
        const previous = current.lifetime;
        current.lifetime = new AbortController();
        current.value = value;
        delete current.identity;
        delete current.replacement;
        if (this.historyLoaded) {
          resetReloadConnection = connectionGeneration;
        }
        this.historyLoaded = false;
        chatLog.clearAll();
        syncLaunchRetryNotice();
        clearPendingSubmit(this);
        previous.abort();
        submitBurst.flush();
        clearSessionBtw();
        tui.requestRender();
      }
    },
    activeChatRunId: null,
    pendingSubmit: null,
    historyLoaded: false,
    sessionInfo: { verboseLevel: config.agents?.defaults?.verboseDefault },
    initialSessionApplied: false,
    isConnected: false,
    autoMessageSent: false,
    toolsExpanded: false,
    showThinking: false,
    emojiShortcodesEnabled: true,
    busyEnterMode: "auto",
    connectionStatus: initialConnectionStatus,
    activityStatus: "idle",
    statusTimeout: null,
    lastCtrlCAt: 0,
  };

  const hasInjectedBackend = opts.backend !== undefined;
  const deferredBackendHooks: {
    onLoaded?: () => void | Promise<void>;
    onLoadError?: (error: unknown) => void;
  } = {};
  const boundUrl = opts.boundGateway?.url?.trim();
  const explicitUrl = opts.url?.trim();
  const envUrl = !boundUrl ? process.env.OPENCLAW_GATEWAY_URL?.trim() : undefined;
  const remoteUrl =
    config.gateway?.mode === "remote" ? config.gateway?.remote?.url?.trim() : undefined;
  const scheme = config.gateway?.tls?.enabled === true ? "wss" : "ws";
  const initialGatewayUrl =
    boundUrl ||
    explicitUrl ||
    envUrl ||
    remoteUrl ||
    `${scheme}://127.0.0.1:${resolveGatewayPort(config, process.env)}`;
  const client: TuiBackend =
    opts.backend ??
    createDeferredTuiBackend({
      mode: opts.local ? "local" : "gateway",
      initialUrl: opts.local ? "local embedded" : initialGatewayUrl,
      load: async () => {
        if (opts.local) {
          const { EmbeddedTuiBackend } = await import("./embedded-backend.js");
          return new EmbeddedTuiBackend();
        }
        const { GatewayChatClient } = await import("./gateway-chat.js");
        return opts.boundGateway
          ? await GatewayChatClient.connectBound({ config, ...opts.boundGateway })
          : await GatewayChatClient.connect({
              config,
              url: opts.url,
              token: opts.token,
              password: opts.password,
              tlsFingerprint: opts.tlsFingerprint,
            });
      },
      onLoaded: async () => {
        await deferredBackendHooks.onLoaded?.();
      },
      onLoadError: (error) => {
        deferredBackendHooks.onLoadError?.(error);
      },
    });
  const tui = new TuiMainScreen(new TuiProcessTerminal());
  const programStatus = createTuiProgramStatusReporter(tui.terminal);
  const dedupeBackspace = createBackspaceDeduper();
  tui.addInputListener((data) => {
    const next = dedupeBackspace(data);
    if (next.length === 0) {
      return { consume: true };
    }
    return { data: next };
  });
  const header = new Text("", 1, 0);
  const statusContainer = new Container();
  const footer = new Text("", 1, 0);
  const questionStatus = new Text("", 1, 0);
  const sideAnswerStatus = screenReader ? new Text("", 1, 0) : undefined;
  const queuedMessages = new QueuedMessages();
  const loadImage = client.loadImage?.bind(client);
  const chatLog = new ChatLog(
    180,
    loadImage
      ? {
          loadImage,
          getScope: () => ({ sessionKey: state.currentSessionKey, agentId: state.currentAgentId }),
          requestRender: () => tui.requestRender(),
        }
      : undefined,
    screenReader,
  );
  const connectionNotices: string[] = [];
  const addConnectionNotice = (text: string) => {
    connectionNotices.push(text);
    if (connectionNotices.length > 12) {
      connectionNotices.shift();
    }
    chatLog.addSystem(text, { coalesceConsecutive: true });
  };
  const restoreConnectionNotices = () => {
    for (const notice of connectionNotices) {
      chatLog.addSystem(notice, { coalesceConsecutive: true });
    }
  };
  const newEditor = () => new CustomEditor(tui, editorTheme, screenReader);
  let editor = newEditor();
  const a11yBell = screenReader ? () => tui.terminal.write("\x07") : undefined;
  const { openOverlay, closeOverlay } = createOverlayHandlers(tui, () => editor, a11yBell);
  const btw = createBtwPresenter({
    screenReader,
    onUnreadHint: (hint) => sideAnswerStatus?.setText(hint),
    chatLog,
    tui,
    openOverlay,
    closeOverlay,
  });

  function clearSessionBtw() {
    if (screenReader) {
      btw.clearRunIds();
    }
    btw.clear();
  }

  const sessionEditors = new Map<string, CustomEditor>();
  const pendingImagesByEditor = new WeakMap<CustomEditor, TuiPendingImageAttachment[]>();
  type RecoverableDraft = {
    action: TuiSubmitAction;
    text: string;
    images: readonly TuiPendingImageAttachment[];
    status: "Delivery unconfirmed" | "Message not sent";
  };
  const recoverableDrafts = new WeakMap<CustomEditor, RecoverableDraft[]>();
  type EditorDraft = {
    submittedText?: string;
    withheldLaunchNotice?: string;
    recalledMessage?: string;
  };
  const editorDrafts = new WeakMap<CustomEditor, EditorDraft>();
  const getEditorDraft = (target: CustomEditor): EditorDraft => {
    let draft = editorDrafts.get(target);
    if (!draft) {
      draft = {};
      editorDrafts.set(target, draft);
    }
    return draft;
  };
  type PendingSubmission = { draft: EditorDraft; order: number };
  let submitOrder = 0;
  type PendingDraftWork = {
    tail: Promise<void>;
    submissions: PendingSubmission[];
    recoveryTarget?: CustomEditor;
    sources: CustomEditor[];
  };
  const pendingDraftWork = new WeakMap<CustomEditor, PendingDraftWork>();
  const editorClearGeneration = new WeakMap<CustomEditor, number>();
  const getEditorClearGeneration = (target: CustomEditor): number =>
    editorClearGeneration.get(target) ?? 0;
  const cancelDraftWork = (target: CustomEditor, restore = false): PendingSubmission[] => {
    const pending = pendingDraftWork.get(target);
    editorClearGeneration.set(target, getEditorClearGeneration(target) + 1);
    pendingDraftWork.delete(target);
    editorDrafts.delete(target);
    // A rolled-back editor still owns its pending reads. Cancel those too, or
    // they can publish a recovered message after Esc or Ctrl+C cleared it.
    const submissions = pending?.submissions ?? [];
    for (const source of pending?.sources ?? []) {
      if (pendingDraftWork.get(source)?.recoveryTarget === target) {
        const returned = cancelDraftWork(source, restore);
        // Esc cancels the deferred transfer too. Keep completed images with
        // their submissions when the restored editor has a different set.
        if (restore && getPendingImages(source).length) {
          if (getPendingImages(target).length) {
            for (const { draft } of returned) {
              rememberSubmission(source, target, draft.submittedText ?? "", draft.recalledMessage);
            }
            if (getPendingImages(source).length) {
              rememberSubmission(source, target, "");
            }
            continue;
          }
          appendPendingImages(target, getPendingImages(source));
          setPendingImages(source, []);
        }
        submissions.push(...returned);
      }
    }
    return submissions;
  };
  const enqueueDraftWork = (
    target: CustomEditor,
    work: (clearGeneration: number) => void | Promise<void>,
    source?: CustomEditor,
  ) => {
    const clearGeneration = getEditorClearGeneration(target);
    const pending: PendingDraftWork = pendingDraftWork.get(target) ?? {
      tail: Promise.resolve(),
      submissions: [],
      sources: [],
    };
    if (source) {
      pending.sources.push(source);
    }
    const run = () => {
      if (exitRequested || getEditorClearGeneration(target) !== clearGeneration) {
        return;
      }
      return work(clearGeneration);
    };
    const task = pending.tail.then(run, run).finally(() => {
      if (pendingDraftWork.get(target)?.tail === task) {
        pendingDraftWork.delete(target);
      }
    });
    pending.tail = task;
    pendingDraftWork.set(target, pending);
    return task;
  };
  const attachmentsBar = new Container();
  const attachmentsText = new Text("", 1, 0);
  const getPendingImages = (target: CustomEditor): TuiPendingImageAttachment[] =>
    pendingImagesByEditor.get(target) ?? [];
  const hasEditorDraft = (target = editor) =>
    target.getText().length > 0 ||
    getPendingImages(target).length > 0 ||
    pendingDraftWork.has(target);
  const setPendingImages = (target: CustomEditor, items: readonly TuiPendingImageAttachment[]) => {
    if (items.length === 0) {
      pendingImagesByEditor.delete(target);
    } else {
      pendingImagesByEditor.set(target, [...items]);
    }
  };
  const renderPendingAttachments = () => {
    const items = getPendingImages(editor);
    attachmentsBar.clear();
    const next = recoverableDrafts.get(editor)?.[0];
    if (next) {
      attachmentsBar.addChild(
        new Text(
          theme.dim(`${next.status}. Press ↑ in an empty draft to restore the message.`),
          1,
          0,
        ),
      );
    }
    if (items.length > 0) {
      attachmentsText.setText(theme.accentSoft(formatPendingImagesBar(items)));
      attachmentsBar.addChild(attachmentsText);
    }
  };
  const rememberDraft = (target: CustomEditor, draft: RecoverableDraft) => {
    const drafts = recoverableDrafts.get(target) ?? [];
    drafts.push(draft);
    recoverableDrafts.set(target, drafts);
    if (target === editor) {
      renderPendingAttachments();
      tui.requestRender();
    }
  };
  const takePendingImages = (): TuiPendingImageAttachment[] => {
    const items = getPendingImages(editor);
    if (items.length > 0) {
      setPendingImages(editor, []);
      renderPendingAttachments();
    }
    return items;
  };
  const appendPendingImages = (
    target: CustomEditor,
    items: readonly TuiPendingImageAttachment[],
    prepend = false,
  ) => {
    if (items.length === 0) {
      return;
    }
    const existing = getPendingImages(target);
    const merged = prepend ? [...items, ...existing] : [...existing, ...items];
    setPendingImages(target, merged.slice(0, TUI_MAX_PENDING_IMAGES));
    if (target === editor) {
      renderPendingAttachments();
    }
  };
  const transferEditorDraft = (from: CustomEditor, to: CustomEditor, separate = false) => {
    if (from === to) {
      return;
    }
    const text = from.getExpandedText();
    if (text) {
      to.insertTextAtCursor((separate && to.getExpandedText() ? "\n" : "") + text);
      restoreDraftMetadata(to, editorDrafts.get(from));
    }
    const transferRecoverable = () => {
      for (const draft of recoverableDrafts.get(from) ?? []) {
        rememberDraft(to, draft);
      }
      recoverableDrafts.delete(from);
    };
    transferRecoverable();
    const transferImages = () => {
      appendPendingImages(to, getPendingImages(from), separate);
      setPendingImages(from, []);
    };
    const pending = pendingDraftWork.get(from);
    if (!pending?.submissions.length) {
      transferImages();
    }
    if (pending) {
      pending.recoveryTarget = to;
      const settled = pending.tail;
      void enqueueDraftWork(
        to,
        async (generation) => {
          await settled;
          if (!exitRequested && getEditorClearGeneration(to) === generation) {
            // A rolled-back editor may have saved a submission here while its image was loading.
            transferRecoverable();
            transferImages();
            tui.requestRender();
          }
        },
        from,
      );
    }
  };
  const root = new ComposerLayout({
    composerStart: queuedMessages,
    suggestionRowsAbove: () => editor.renderedEmojiSuggestionRows(),
    terminalRows: () => tui.terminal.rows,
  });
  for (const component of [
    header,
    chatLog,
    statusContainer,
    footer,
    questionStatus,
    queuedMessages,
    ...(sideAnswerStatus ? [sideAnswerStatus] : []),
    attachmentsBar,
    editor,
  ]) {
    root.addChild(component);
  }

  let autocompleteFdPath: string | undefined;
  let loadedCommandsModule: Awaited<ReturnType<typeof loadTuiCommandsModule>> | undefined;
  const applyAutocompleteProvider = () => {
    const commandOptions = {
      cfg: config,
      local: isLocalMode,
      provider: state.sessionInfo.modelProvider,
      model: state.sessionInfo.model,
      agentRuntime: state.sessionInfo.agentRuntime?.id,
      thinkingLevels: state.sessionInfo.thinkingLevels,
      dynamicCommands: dynamicSlashCommandsKey === state.currentAgentId ? dynamicSlashCommands : [],
    };
    const slashCommands = loadedCommandsModule
      ? loadedCommandsModule.getSlashCommands(commandOptions)
      : getBootstrapSlashCommands(commandOptions);
    const emojiShortcodesEnabled = state.emojiShortcodesEnabled !== false;
    editor.emojiShortcodesEnabled = emojiShortcodesEnabled;
    for (const cachedEditor of sessionEditors.values()) {
      cachedEditor.emojiShortcodesEnabled = emojiShortcodesEnabled;
    }
    editor.shouldSubmitAutocomplete = (text) =>
      shouldSubmitExactArgumentCompletion(text, slashCommands);
    editor.setAutocompleteProvider(
      createTuiAutocompleteProvider(slashCommands, resolveUsableCwd(), autocompleteFdPath, {
        emojiShortcodesEnabled,
      }),
    );
  };

  let autocompleteReady: Promise<void> = Promise.resolve();
  let commandsReady: Promise<void> = Promise.resolve();
  const startBackgroundAutocompleteHydration = () => {
    void import("../infra/path-env.js")
      .then(({ ensureOpenClawCliOnPath }) => ensureOpenClawCliOnPath())
      .catch(() => undefined);
    commandsReady = loadTuiCommandsModule()
      .then((mod) => {
        loadedCommandsModule = mod;
        if (!exitRequested) {
          applyAutocompleteProvider();
        }
      })
      .catch(() => undefined);
    autocompleteReady = import("../agents/utils/tools-manager.js")
      .then(({ ensureTool }) => ensureTool("fd", toolInstallAbort.signal))
      .then((fdPath) => {
        if (fdPath && !exitRequested) {
          autocompleteFdPath = fdPath;
          applyAutocompleteProvider();
        }
      })
      .catch(() => undefined);
  };

  const clearDynamicSlashCommandsRefreshTimer = () => {
    clearTimeout(dynamicSlashCommandsRefreshTimer ?? undefined);
    dynamicSlashCommandsRefreshTimer = null;
  };

  const refreshDynamicSlashCommands = () => {
    clearDynamicSlashCommandsRefreshTimer();
    const key = state.currentAgentId;
    if (
      exitRequested ||
      !state.isConnected ||
      !client.listCommands ||
      dynamicSlashCommandsKey === key ||
      dynamicSlashCommandsInFlightKey === key
    ) {
      return;
    }
    dynamicSlashCommandsInFlightKey = key;
    const requestId = ++dynamicSlashCommandsRequestId;
    void client
      .listCommands({
        agentId: key,
        scope: "text",
        includeArgs: false,
      })
      .then((commands) => {
        if (requestId !== dynamicSlashCommandsRequestId || key !== state.currentAgentId) {
          return;
        }
        dynamicSlashCommands = commands;
        dynamicSlashCommandsKey = key;
        applyAutocompleteProvider();
      })
      .catch(() => undefined)
      .finally(() => {
        if (dynamicSlashCommandsInFlightKey === key) {
          dynamicSlashCommandsInFlightKey = null;
        }
      });
  };

  const scheduleDynamicSlashCommandsRefresh = () => {
    if (
      !state.isConnected ||
      dynamicSlashCommandsRefreshTimer ||
      dynamicSlashCommandsKey === state.currentAgentId
    ) {
      return;
    }
    dynamicSlashCommandsRefreshTimer = setTimeout(refreshDynamicSlashCommands, 0);
    dynamicSlashCommandsRefreshTimer.unref?.();
  };

  const updateAutocompleteProvider = () => {
    applyAutocompleteProvider();
    scheduleDynamicSlashCommandsRefresh();
  };

  tui.addChild(root);
  tui.setFocus(editor);

  const formatSessionKey = (key: string) => {
    return parseAgentSessionKey(key)?.rest ?? key;
  };

  const formatAgentLabel = (id: string) => {
    const name = agentNames.get(id);
    return name ? `${id} (${name})` : id;
  };

  const resolveSessionSelection = (raw?: string, agentId = state.currentAgentId) => {
    return resolveTuiSessionSelection({
      raw,
      cfg: config,
      sessionScope: state.sessionScope,
      currentAgentId: agentId,
      sessionMainKey: state.sessionMainKey,
    });
  };

  currentSessionKey = resolveSessionSelection(initialSessionInput).key;

  const buildLastSessionScopeKeyFor = (sessionKey = state.currentSessionKey) => {
    const parsed = parseAgentSessionKey(sessionKey);
    return buildTuiLastSessionScopeKey({
      connectionUrl: client.connection.url,
      agentId: parsed?.agentId ?? state.currentAgentId,
      sessionScope: state.sessionScope,
    });
  };

  let databaseEngineSelectionReady: Promise<void> | undefined;
  const ensureTuiDatabaseEngineSelection = (): Promise<void> => {
    if (!Object.values(resolveDatabaseFamilyEngines(config)).includes("postgres")) {
      return Promise.resolve();
    }
    databaseEngineSelectionReady ??= Promise.all([
      import("../infra/database-engine/config.js"),
      import("../infra/database-engine/context.js"),
    ])
      .then(
        async ([
          { resolveDatabaseEngineSelection },
          { getDatabaseEngineSelection, installDatabaseEngineSelection },
        ]) => {
          if (!getDatabaseEngineSelection()) {
            installDatabaseEngineSelection(
              await resolveDatabaseEngineSelection(config, process.env),
            );
          }
        },
      )
      .catch((error: unknown) => {
        databaseEngineSelectionReady = undefined;
        throw error;
      });
    return databaseEngineSelectionReady;
  };

  const sessionMemory = createRememberSessionKeyWriter({
    buildScopeKey: buildLastSessionScopeKeyFor,
    reportFailure: (message) => {
      if (exitRequested) {
        process.stderr.write(`session memory write failed: ${message}\n`);
      } else {
        chatLog.addSystem(`session memory write failed: ${message}`);
        tui.requestRender();
      }
    },
    write: async (params) => {
      await ensureTuiDatabaseEngineSelection();
      await writeTuiLastSessionKey(params);
    },
  });

  const sessionRestore = createTuiLastSessionRestore({
    explicitSession: Boolean(initialSessionInput),
    state,
    buildScopeKey: buildLastSessionScopeKeyFor,
    resolveSelection: resolveSessionSelection,
    describeSession: (params) => client.describeSession(params),
    ownsConnection: isCurrentConnection,
  });

  const commandTakesImages = (command: string) => {
    const { name } = loadedCommandsModule?.parseCommand(command) ?? parseTuiCommandFast(command);
    return Boolean(name) && (name === "followup" || !resolveTuiCommandDescriptor(name));
  };

  const busyQueue = createTuiBusyQueue({
    state,
    canDispatch: () =>
      !exitRequested &&
      state.isConnected &&
      state.historyLoaded &&
      captureMessageAdmission().sessionTransition === null,
    awaitsAnswer: () => questions.awaitsAnswer(),
    shouldQueueCommand: (command) => {
      const name = /^\/([^\s:]+)/u.exec(command)?.[1]?.toLowerCase();
      return (
        loadedCommandsModule?.isTuiCommandImmediateWhileBusy(command, isLocalMode) === false &&
        !dynamicSlashCommands.some(
          (entry) =>
            entry.source === "plugin" &&
            (entry.textAliases ?? [`/${entry.name}`]).some(
              (alias) => alias.replace(/^\//u, "").toLowerCase() === name,
            ),
        )
      );
    },
    allowLocalShell: async () => (await localShell.load())?.ensureLocalExecAllowed() ?? false,
    takeAttachments: (command) =>
      command === undefined || commandTakesImages(command) ? takePendingImages() : [],
    sendMessage: (text, input) => sendMessage(text, opts.timeoutMs, input),
    runCommand: (text, input) => handleCommand(text, input),
    runLocalShell: (line) => localShell.runLocalShellLine(line),
    abortTurn: () => abortActive(),
    onChange: (entries, paused) => {
      if (queuedMessages.setEntries(entries, paused)) {
        tui.requestRender();
      }
    },
    onError: (action, error) => notifySubmitError(action, error),
  });

  let visibleQueueScope: TuiQueuedSessionScope | undefined;
  const updateHeaderAndEditor = (resolvedAlias = false) => {
    const displayedSession = sessionRestore.provisionalSessionKey ?? state.currentSessionKey;
    const nextQueueScope = { agentId: state.currentAgentId, sessionKey: displayedSession };
    const previousScope = visibleQueueScope ?? nextQueueScope;
    const previousKey = queueScopeKey(previousScope);
    const nextKey = queueScopeKey(nextQueueScope);
    if (previousKey !== nextKey) {
      const nextEditor = sessionEditors.get(nextKey);
      if (!resolvedAlias || nextEditor) {
        submitBurst.flush();
      }
      if (resolvedAlias) {
        busyQueue.migrateSession(previousScope, nextQueueScope);
        if (nextEditor) {
          transferEditorDraft(editor, nextEditor, true);
          showEditor(nextEditor);
          applyAutocompleteProvider();
        }
      } else {
        if (!sessionEditors.has(previousKey)) {
          sessionEditors.set(previousKey, editor);
        }
        showEditor(nextEditor ?? newEditor());
        applyAutocompleteProvider();
      }
      sessionEditors.delete(nextKey);
      syncLaunchRetryNotice(resolvedAlias ? previousScope : undefined);
    }
    visibleQueueScope = nextQueueScope;
    busyQueue.refresh();
    const sessionLabel = formatSessionKey(displayedSession);
    const agentLabel = formatAgentLabel(state.currentAgentId);
    const title = opts.title ?? "openclaw tui";
    const text = `${title} - ${client.connection.url} - agent ${agentLabel} - session ${sessionLabel}`;
    header.setText(theme.header(sanitizeRenderableLine(text)));
  };

  const statusText = new Text("", 1, 0);
  statusContainer.addChild(statusText);
  let statusLoader: Loader | undefined;
  let statusTimer: NodeJS.Timeout | undefined;
  let statusStartedAt = 0;
  let lastActivityStatus = state.activityStatus;

  let waitingTick = 0;
  let waitingPhrases: string[] | undefined;

  const updateBusyStatusMessage = () => {
    const elapsed = formatElapsed(statusStartedAt);
    statusLoader?.setMessage(
      waitingPhrases
        ? buildWaitingStatusMessage({
            theme,
            tick: ++waitingTick,
            elapsed,
            connectionStatus: state.connectionStatus,
            phrases: waitingPhrases,
          })
        : `${formatTuiActivityStatusLabel(state.activityStatus)} • ${elapsed} | ${state.connectionStatus}`,
    );
  };

  const stopStatusLoader = () => {
    clearInterval(statusTimer);
    statusTimer = undefined;
    statusLoader?.stop();
    statusLoader = undefined;
  };

  const a11yStatus = a11yBell
    ? createA11yStatusReporter({ addLine: (t) => chatLog.addSystem(t), bell: a11yBell })
    : undefined;

  const stopStatusTimeout = () => {
    clearTimeout(state.statusTimeout ?? undefined);
    state.statusTimeout = null;
  };

  const disposeStatus = () => {
    stopStatusLoader();
    stopStatusTimeout();
    clearDynamicSlashCommandsRefreshTimer();
    clearTimeout(backgroundStartupTimer ?? undefined);
    backgroundStartupTimer = null;
    clearTimeout(backgroundHydrationTimer ?? undefined);
    backgroundHydrationTimer = null;
    dynamicSlashCommandsRequestId += 1;
  };

  const renderStatus = (runOutcome?: TuiRunOutcome, cue?: TuiCompletionCue) => {
    if (exitRequested) {
      return;
    }
    programStatus.update({
      activityStatus: state.activityStatus,
      isConnected: state.isConnected,
      runOutcome,
    });
    a11yStatus?.update(state.activityStatus, runOutcome, cue);
    if (!screenReader && isTuiBusyActivityStatus(state.activityStatus)) {
      if (lastActivityStatus !== state.activityStatus) {
        statusStartedAt = Date.now();
      }
      if (!statusLoader) {
        statusContainer.clear();
        statusLoader = new Loader(
          tui,
          (spinner) => theme.accent(spinner),
          (text) => theme.bold(theme.accentSoft(text)),
          "",
        );
        statusContainer.addChild(statusLoader);
      }
      const waiting = state.activityStatus === "waiting";
      if (!statusTimer || waiting !== Boolean(waitingPhrases)) {
        clearInterval(statusTimer);
        waitingPhrases = undefined;
        if (waiting) {
          const index = Math.floor(Math.random() * defaultWaitingPhrases.length);
          waitingPhrases = defaultWaitingPhrases.slice(index, index + 1);
          waitingTick = 0;
        }
        statusTimer = setInterval(updateBusyStatusMessage, waiting ? 120 : 1000);
      }
      updateBusyStatusMessage();
    } else {
      if (statusLoader) {
        stopStatusLoader();
        statusContainer.clear();
        statusContainer.addChild(statusText);
      }
      const activityLabel = formatTuiActivityStatusLabel(state.activityStatus);
      const text = activityLabel
        ? `${state.connectionStatus} | ${activityLabel}`
        : state.connectionStatus;
      statusText.setText(theme.dim(text));
    }
    lastActivityStatus = state.activityStatus;
  };

  const historyLabels = {
    loading: "loading session history",
    retrying: "session history unavailable — retrying",
    unavailable: "session history unavailable",
  };
  let historyPhase: keyof typeof historyLabels | undefined;
  const connectedStatus = () => (historyPhase ? historyLabels[historyPhase] : readyStatus);
  const setConnectionStatus = (text: string, ttlMs?: number) => {
    state.connectionStatus = sanitizeRenderableLine(text);
    renderStatus();
    stopStatusTimeout();
    if (!exitRequested && ttlMs) {
      state.statusTimeout = setTimeout(() => {
        state.connectionStatus = state.isConnected ? connectedStatus() : stoppedStatus;
        renderStatus();
      }, ttlMs);
    }
  };

  const setActivityStatus: SetTuiActivityStatus = (text, runOutcome, cue) => {
    state.activityStatus = text;
    renderStatus(runOutcome, cue);
    busyQueue.schedule();
  };

  const withTuiSuspended = async <T>(work: () => Promise<T>): Promise<T> => {
    await drainAndStopTuiSafely(tui);
    setConsoleSubsystemFilter(previousConsoleSubsystemFilter);
    try {
      return await work();
    } finally {
      if (!exitRequested) {
        setConsoleSubsystemFilter(["__openclaw_tui_quiet__"]);
        tui.start();
        tui.setFocus(editor);
        updateHeaderAndEditor();
        updateFooter();
        tui.requestRender(true);
      }
    }
  };

  const runAuthFlow = isLocalMode
    ? (params: { provider?: string }) => {
        authAbort.signal.throwIfAborted();
        if (authCompletion) {
          throw new Error("TUI auth flow is already running");
        }
        const run = withTuiSuspended(async () => {
          const provider = params.provider?.trim() || undefined;
          const { resolveCodexCliBin, resolveLocalAuthSpawnInvocation, runLocalProviderLogin } =
            await import("./tui-auth-invocation.js");

          const codexBin = provider === OPENAI_CODEX_PROVIDER ? await resolveCodexCliBin() : null;

          if (!codexBin) {
            return await runLocalProviderLogin(provider, authAbort.signal);
          }

          const command = codexBin;
          const args = ["login"];
          const invocation = resolveLocalAuthSpawnInvocation({ command, args });
          const commandArgv = formatTuiAuthCommandArgv(command, args);
          tuiAuthLog.info(`auth child spawn: argv=${commandArgv}`);
          try {
            const result = await authChild.spawnAndWait(() =>
              spawn(invocation.command, invocation.args, {
                cwd: resolveUsableCwd(),
                env: process.env,
                stdio: "inherit",
                ...invocation.options,
              }),
            );
            const outcome = `argv=${commandArgv} exitCode=${String(result.exitCode)} signal=${String(result.signal)}`;
            if (result.exitCode === 0 && !result.signal) {
              tuiAuthLog.info(`auth child finished: ${outcome}`);
            } else {
              tuiAuthLog.error(`auth child failed: ${outcome}`);
            }
            return { ...result, commandArgv };
          } catch (error) {
            tuiAuthLog.error(
              `auth child failed to start: argv=${commandArgv} error=${formatTuiErrorMessage(error)}`,
            );
            throw error;
          }
        });
        authCompletion = run.then(
          () => undefined,
          () => undefined,
        );
        return run.finally(() => {
          authCompletion = undefined;
        });
      }
    : undefined;

  const updateFooter = () => {
    const sessionKeyLabel = formatSessionKey(
      sessionRestore.provisionalSessionKey ?? state.currentSessionKey,
    );
    const sessionLabel = state.sessionInfo.displayName
      ? `${sessionKeyLabel} (${state.sessionInfo.displayName})`
      : sessionKeyLabel;
    const agentLabel = formatAgentLabel(state.currentAgentId);
    footer.setText(
      theme.dim(
        formatTuiFooter({
          agentLabel,
          sessionLabel,
          sessionInfo: state.sessionInfo,
          thinkingLevel: thinkingLevelOverride ?? state.sessionInfo.thinkingLevel,
          deliver: deliverDefault,
          literalModel:
            isAcpSessionKey(state.currentSessionKey) && !state.sessionInfo.modelProvider,
        }),
      ),
    );
  };

  const promptContext = {
    client,
    chatLog,
    getAgentId: () => state.currentAgentId,
    getSessionKey: () => state.currentSessionKey,
    openOverlay,
    closeOverlay,
    requestRender: () => tui.requestRender(),
  };
  const questions = createTuiQuestionController({
    ...promptContext,
    onPendingChange: (text) => questionStatus.setText(theme.accent(text)),
    screenReaderRows: screenReader ? () => tui.terminal.rows : undefined,
  });
  const reportQuestionRefreshError = () => {
    if (exitRequested) {
      return;
    }
    chatLog.addSystem("question refresh failed; reconnect or use /question to retry");
    tui.requestRender();
  };
  const refreshQuestions = (ownsConnection: () => boolean = () => !exitRequested) =>
    questions.refresh().catch(() => {
      if (ownsConnection()) {
        reportQuestionRefreshError();
      }
    });
  const pluginApprovals = createTuiPluginApprovalController(promptContext);
  function showEditor(next: CustomEditor) {
    if (editor === next) {
      return;
    }
    root.removeChild(editor);
    editor = next;
    bindEditor();
    renderPendingAttachments();
    root.addChild(editor);
    if (!tui.hasOverlay()) {
      tui.setFocus(editor);
    }
  }

  const initialSessionAgentId = initialSessionInput ? state.currentAgentId : null;
  let startupHistory: Promise<TuiHistoryLoadResult> | undefined;
  const reportSnapshotReset = () => {
    const current = generationForSession();
    if (current.replacement === "reset") {
      delete current.replacement;
      chatLog.addSystem(`session ${state.currentSessionKey} reset`);
      tui.requestRender();
    }
  };
  const sessionActions = createSessionActions({
    client,
    chatLog,
    btw,
    tui,
    opts,
    localMode: isLocalMode,
    state,
    agentNames,
    initialSessionInput,
    initialSessionAgentId,
    resolveSessionSelection,
    updateHeader: updateHeaderAndEditor,
    updateFooter,
    updateAutocompleteProvider,
    setActivityStatus,
    invalidateRunOwnership: invalidateSessionRunOwnership,
    isReloadingReset: () => resetReloadConnection === connectionGeneration,
    isLocalRunId: localRunIds.has,
    clearLocalRunIds: localRunIds.clear,
    rememberSessionKey: (sessionKey) =>
      sessionRestore.pending ? undefined : sessionMemory.remember(sessionKey),
    flushEditorSubmit: () => submitBurst.flush(),
    onSessionSelection: (history) => {
      sessionRestore.supersede();
      restoreQueuedStartupSubmit("session changed — queued message restored to editor");
      updateHeaderAndEditor();
      updateFooter();
      tui.requestRender();
      if (!state.isConnected) {
        if (initialSessionInput && opts.message) {
          const { key, agentId } = resolveSessionSelection(initialSessionInput, initialAgentId);
          prepareInitialMessage({ target: { sessionKey: key, agentId } });
        }
        if (startupHistory && history && opts.message && !state.autoMessageSent) {
          startupHistory = history;
        }
        return;
      }
      return sendInitialMessage({ history });
    },
    onSessionSnapshot: observeSession,
    onHistoryStateChange: (phase) => {
      const wasBlocked = historyPhase !== undefined;
      if (phase === "ready") {
        resetReloadConnection = undefined;
        historyPhase = undefined;
        restoreConnectionNotices();
        syncLaunchRetryNotice();
        const draft = editorDrafts.get(editor);
        if (draft?.withheldLaunchNotice) {
          if (opts.message && editor.getExpandedText().includes(opts.message.trim())) {
            chatLog.addSystem(draft.withheldLaunchNotice);
          } else {
            delete draft.withheldLaunchNotice;
          }
        }
        busyQueue.schedule();
      } else {
        historyPhase = phase;
      }
      if (phase === "ready" || phase === "unavailable") {
        reportSnapshotReset();
      }
      if (state.isConnected && (wasBlocked || historyPhase)) {
        setConnectionStatus(connectedStatus());
      }
    },
  });
  const {
    refreshAgents,
    refreshSessionInfo,
    applySessionEventRow,
    applySessionInfoFromPatch,
    applySessionMutationResult,
    loadHistory: loadHistorySnapshot,
    cancelHistoryLoad,
    setSession,
    abortActive,
  } = sessionActions;
  const loadHistory = async (
    reason?: "reset" | "reconnect" | "toggle-thinking",
    recovery = false,
  ): Promise<TuiHistoryLoadResult> => {
    if (
      reason === "toggle-thinking" &&
      !state.historyLoaded &&
      !(isLocalMode && historyPhase === "unavailable")
    ) {
      return { loaded: false };
    }
    const activeRunAtStart = state.activeChatRunId;
    const reconcileMembership = captureHistoryRunMembership();
    const snapshot = loadHistorySnapshot({
      preserveBtw: reason !== "reset" && (screenReader || reason !== undefined),
      recovery,
      retry: (recovering) => loadHistory(reason, recovering),
    });
    if (startupHistory && !recovery) {
      startupHistory = snapshot;
    }
    const result = await snapshot;
    if (result.loaded) {
      reconcileMembership(result.activeRunIds);
      const recoveredRunId =
        result.runOutcome.state === "active" ? result.runOutcome.runId : activeRunAtStart;
      if (reason === "reconnect" && recoveredRunId && recoveredRunId === state.activeChatRunId) {
        reconnectStreamingWatchdog(result.runOutcome);
      }
      tui.requestRender();
    } else if (!result.superseded && state.historyLoaded && !sessionActions.hasPendingHistory()) {
      // A failed refresh keeps the rendered transcript and skips the ready callback.
      reportSnapshotReset();
    }
    return result;
  };
  const taskSuggestions = createTuiTaskSuggestionController({
    ...promptContext,
    onAccepted: setSession,
  });
  const promptControllers = [pluginApprovals, questions, taskSuggestions];
  const refreshPendingPrompts = async (ownsConnection: () => boolean = () => true) => {
    const tasks = [
      ["plugin approval", pluginApprovals],
      ["task suggestion", taskSuggestions],
    ] as const;
    await Promise.all(
      tasks.map(async ([label, controller]) => {
        try {
          await controller.refresh();
        } catch (err) {
          if (!ownsConnection()) {
            return;
          }
          chatLog.addSystem(`${label} refresh failed: ${formatTuiErrorMessage(err)}`);
          tui.requestRender();
        }
      }),
    );
  };
  function notifySessionChanged() {
    resetReloadConnection = undefined;
    pluginApprovals.sessionChanged();
    void questions.sessionChanged().catch(reportQuestionRefreshError);
    taskSuggestions.sessionChanged();
  }

  const {
    handleChatEvent,
    handleAgentEvent,
    handleBtwEvent,
    handleSessionsChangedEvent,
    handleSessionMessageEvent,
    pauseStreamingWatchdog,
    reconnectStreamingWatchdog,
    consumeCompletedRunForPendingSend,
    isRunObserved,
    captureHistoryRunMembership,
    reconcileHistoryAfterGap,
    flushPendingHistoryRefreshIfIdle,
    dispose: disposeEventHandlers,
  } = createEventHandlers({
    chatLog,
    btw,
    tui: screenReader ? { requestRender: () => tui.requestRender() } : tui,
    state,
    localMode: isLocalMode,
    setActivityStatus,
    updateFooter,
    refreshSessionInfo,
    applySessionEventRow,
    loadHistory,
    hasPendingHistory: sessionActions.hasPendingHistory,
    pendingHistoryRecovery: sessionActions.pendingHistoryRecovery,
    invalidateOpeningHistory: sessionActions.invalidateOpeningHistory,
    onSessionSnapshot: observeSession,
    confirmSnapshotReset: () => {
      const current = generationForSession();
      if (current.replacement !== "observed") {
        return false;
      }
      current.replacement = "reset";
      // A pending refresh clears the transcript. Confirm after it settles,
      // or immediately if the replacement is already visible and idle.
      if (!state.historyLoaded || sessionActions.hasPendingHistory()) {
        return false;
      }
      reportSnapshotReset();
      return true;
    },
    noteLocalRunId: localRunIds.note,
    isLocalRunId: localRunIds.has,
    forgetLocalRunId: localRunIds.forget,
    clearLocalRunIds: localRunIds.clear,
    isLocalBtwRunId: btw.isRunId,
    forgetLocalBtwRunId: btw.forgetRunId,
    clearLocalBtwRunIds: btw.clearRunIds,
    pauseMessageQueue: (scope) => {
      busyQueue.pause(scope);
      if (scope) {
        retireParkedLaunch(scope);
      }
    },
  });
  let localCliInstance:
    | ReturnType<typeof import("./tui-local-cli.js").createTuiLocalCliRunner>
    | undefined;
  let localCliLoading:
    | Promise<ReturnType<typeof import("./tui-local-cli.js").createTuiLocalCliRunner>>
    | undefined;
  let localCliClosed = false;
  let localCliCancelGeneration = 0;
  const localCli = {
    runJson: async (args: readonly string[]) => {
      if (localCliClosed) {
        return { ok: false as const, reason: "closed" as const };
      }
      const runCancelGeneration = localCliCancelGeneration;
      localCliLoading ??= import("./tui-local-cli.js")
        .then(({ createTuiLocalCliRunner }) => {
          const runner = createTuiLocalCliRunner();
          localCliInstance = runner;
          return runner;
        })
        .catch((error: unknown) => {
          localCliLoading = undefined;
          throw error;
        });
      const runner = await localCliLoading;
      if (localCliClosed) {
        return { ok: false as const, reason: "closed" as const };
      }
      if (runCancelGeneration !== localCliCancelGeneration) {
        return { ok: false as const, reason: "cancelled" as const };
      }
      return await runner.runJson(args);
    },
    cancel: () => {
      localCliCancelGeneration += 1;
      return localCliInstance?.cancel() ?? Boolean(localCliLoading);
    },
    shutdown: async () => {
      localCliClosed = true;
      const runner =
        localCliInstance ??
        (localCliLoading ? await localCliLoading.catch(() => undefined) : undefined);
      await runner?.shutdown();
    },
  };
  let localShellInstance:
    | ReturnType<typeof import("./tui-local-shell.js").createLocalShellRunner>
    | undefined;
  let localShellLoading:
    | Promise<ReturnType<typeof import("./tui-local-shell.js").createLocalShellRunner>>
    | undefined;
  let localShellClosed = false;
  const localShell = {
    load: async () => {
      if (localShellClosed) {
        return undefined;
      }
      localShellLoading ??= import("./tui-local-shell.js")
        .then(({ createLocalShellRunner }) => {
          const runner = createLocalShellRunner({
            chatLog,
            tui,
            openOverlay,
            closeOverlay,
          });
          localShellInstance = runner;
          return runner;
        })
        .catch((error: unknown) => {
          localShellLoading = undefined;
          throw error;
        });
      const runner = await localShellLoading;
      return localShellClosed ? undefined : runner;
    },
    runLocalShellLine: async (line: string) => {
      await (await localShell.load())?.runLocalShellLine(line);
    },
    shutdown: async () => {
      localShellClosed = true;
      const runner =
        localShellInstance ??
        (localShellLoading ? await localShellLoading.catch(() => undefined) : undefined);
      await runner?.shutdown();
    },
  };
  function invalidateSessionRunOwnership() {
    disposeEventHandlers();
    state.activeChatRunId = null;
    setActivityStatus("idle");
  }

  const draftEditorFor = (entry: { agentId: string; sessionKey: string }) => {
    const targetKey = queueScopeKey(entry);
    const parked = sessionEditors.get(targetKey);
    if (parked) {
      return parked;
    }
    const activeKey = visibleQueueScope ? queueScopeKey(visibleQueueScope) : generationKey();
    if (targetKey === activeKey) {
      return editor;
    }
    const target = newEditor();
    sessionEditors.set(targetKey, target);
    return target;
  };

  const restoreQueuedEntryToEditor = (entry: QueuedStartupSubmit, notice?: string) => {
    const targetEditor = draftEditorFor(entry);
    // Pending submissions take the editor's images when their read settles.
    // Never give a second draft ownership of the queued attachments.
    if (entry.attachments?.length && hasEditorDraft(targetEditor)) {
      rememberDraft(targetEditor, {
        action: "message",
        text: entry.text,
        images: entry.attachments,
        status: "Message not sent",
      });
      return targetEditor;
    }
    const newerDraft = targetEditor.getExpandedText();
    if (entry.text) {
      targetEditor.setText(newerDraft ? `${entry.text}\n${newerDraft}` : entry.text);
      if (!newerDraft) {
        getEditorDraft(targetEditor).recalledMessage = entry.text;
      }
    }
    if (entry.attachments?.length) {
      appendPendingImages(targetEditor, entry.attachments, true);
    }
    if (notice) {
      chatLog.addSystem(notice);
    }
    return targetEditor;
  };

  const restoreQueuedStartupSubmit = (notice?: string): boolean => {
    const cancelled = startupSubmitQueue.cancel();
    if (!cancelled) {
      return false;
    }
    restoreQueuedEntryToEditor(cancelled, notice);
    return true;
  };

  const canQueueStartupSubmit = (): boolean => {
    if (
      exitRequested ||
      hasEverConnected ||
      startupFailed ||
      connectionLineage.wasDisconnected() ||
      Boolean(opts.message?.trim()) ||
      sessionRestore.hasRememberedCandidate ||
      sessionRestore.restoredDifferentSession ||
      state.sessionScope === "global" ||
      state.currentSessionKey === "global"
    ) {
      return false;
    }
    const parsedSession = parseAgentSessionKey(state.currentSessionKey);
    if (parsedSession?.rest === "global") {
      return false;
    }
    return true;
  };

  let clipboardPasteInFlight = false;
  const attachImageBytes = (
    target: CustomEditor,
    bytes: Buffer,
    mimeType: SupportedTuiImageMimeType | undefined,
    origin: "paste" | "file",
    fileName?: string,
  ) => {
    const isVisibleTarget = target === editor;
    const existing = getPendingImages(target);
    if (existing.length >= TUI_MAX_PENDING_IMAGES) {
      if (isVisibleTarget) {
        chatLog.addSystem(`image limit reached (${TUI_MAX_PENDING_IMAGES} max per message)`);
        tui.requestRender();
      }
      return;
    }
    const created = createPendingImageAttachmentFromBytes({
      bytes,
      mimeType,
      fileName,
      origin,
      index: existing.length + 1,
    });
    if (!created.ok) {
      if (isVisibleTarget) {
        chatLog.addSystem(`image not attached: ${created.error}`);
        tui.requestRender();
      }
      return;
    }
    appendPendingImages(target, [created.attachment]);
    if (isVisibleTarget) {
      chatLog.addSystem(
        `attached ${created.attachment.fileName} (${created.attachment.width}x${created.attachment.height}, ${formatByteSize(created.attachment.sizeBytes)})`,
      );
      tui.requestRender();
    }
  };

  const attachImagePaths = async (
    target: CustomEditor,
    filePaths: readonly string[],
    clearGeneration = getEditorClearGeneration(target),
  ) => {
    const added: TuiPendingImageAttachment[] = [];
    const errors: string[] = [];
    let count = getPendingImages(target).length;
    for (const filePath of filePaths) {
      if (count >= TUI_MAX_PENDING_IMAGES) {
        errors.push(`image limit reached (${TUI_MAX_PENDING_IMAGES} max per message)`);
        break;
      }
      const loaded = await loadPendingImageFromFile(filePath, { index: count + 1 });
      if (exitRequested || getEditorClearGeneration(target) !== clearGeneration) {
        return;
      }
      if (!loaded.ok) {
        errors.push(loaded.error);
        continue;
      }
      added.push(loaded.attachment);
      count += 1;
    }
    if (exitRequested || getEditorClearGeneration(target) !== clearGeneration) {
      return;
    }
    const isVisibleTarget = target === editor;
    if (added.length > 0) {
      appendPendingImages(target, added);
      if (isVisibleTarget) {
        const summary =
          added.length === 1 && added[0]
            ? `attached ${added[0].fileName} (${added[0].width}x${added[0].height}, ${formatByteSize(added[0].sizeBytes)})`
            : `attached ${added.length} images`;
        chatLog.addSystem(summary);
      }
    }
    if (isVisibleTarget) {
      for (const error of errors) {
        chatLog.addSystem(`image not attached: ${error}`);
      }
      if (added.length > 0 || errors.length > 0) {
        tui.requestRender();
      }
    }
  };

  const attachImageFromPath = async (rawPath: string) => {
    const parsed = parsePastedImageFilePaths(rawPath);
    if (!parsed || parsed.length === 0) {
      chatLog.addSystem("usage: /attach <path-to-png|jpg|webp|gif>");
      tui.requestRender();
      return;
    }
    submitBurst.flush();
    const target = editor;
    await enqueueDraftWork(target, (clearGeneration) =>
      attachImagePaths(target, parsed, clearGeneration),
    );
  };

  type Osc5522PasteTarget = {
    editor: CustomEditor;
    focused: Component | null;
    clearGeneration: number;
    draft: EditorDraft;
    attach?: () => void | Promise<void>;
  };

  const osc5522Clipboard = createOsc5522ClipboardController<Osc5522PasteTarget>({
    write: (data) => tui.terminal.write(data),
    capturePasteTarget: () => {
      // OSC 5522 announces the paste before the transfer starts. Only Enter
      // pressed before that announcement belongs to the previous draft.
      submitBurst.flush();
      return {
        editor,
        focused: tui.getFocusedComponent(),
        clearGeneration: getEditorClearGeneration(editor),
        draft: getEditorDraft(editor),
      };
    },
    onPasteTransfer: (done, target) => {
      if (!target || getEditorClearGeneration(target.editor) !== target.clearGeneration) {
        return;
      }
      void enqueueDraftWork(target.editor, async () => {
        await done;
        if (!exitRequested && getEditorClearGeneration(target.editor) === target.clearGeneration) {
          await target.attach?.();
        }
      });
      if (target.editor === editor) {
        submitBurst.flush();
      }
    },
    onPasteImage: ({ bytes, mimeType, target }) => {
      if (target) {
        target.attach = () => attachImageBytes(target.editor, bytes, mimeType, "paste");
      }
    },
    onPasteText: (text, target) => {
      if (exitRequested || !text) {
        return;
      }
      const safeText = sanitizeBracketedPasteText(text);
      if (!safeText) {
        return;
      }
      const focused = tui.getFocusedComponent();
      if (target && focused !== target.focused) {
        return;
      }
      const recipient = focused ?? (!tui.hasOverlay() ? editor : null);
      if (
        target &&
        ((focused === null && recipient !== target.editor) ||
          (recipient === target.editor &&
            getEditorClearGeneration(target.editor) !== target.clearGeneration))
      ) {
        return;
      }
      if (target && recipient === target.editor && target.draft.submittedText !== undefined) {
        const paths = resolveExistingPastedImagePaths(safeText);
        if (paths) {
          target.attach = () => attachImagePaths(target.editor, paths, target.clearGeneration);
        } else {
          target.draft.submittedText += safeText.replace(/\r\n?/gu, "\n");
        }
        return;
      }
      if (recipient?.handleInput) {
        recipient.handleInput(`\u001b[200~${safeText}\u001b[201~`);
        tui.requestRender();
      }
    },
    onPasteError: (message, target) => {
      if (
        exitRequested ||
        (target &&
          (target.editor !== editor ||
            getEditorClearGeneration(target.editor) !== target.clearGeneration))
      ) {
        return;
      }
      chatLog.addSystem(message);
      tui.requestRender();
    },
  });

  const pasteClipboardImage = async () => {
    if (clipboardPasteInFlight || exitRequested) {
      return;
    }
    clipboardPasteInFlight = true;
    submitBurst.flush();
    const target = editor;
    try {
      await enqueueDraftWork(target, async (clearGeneration) => {
        const isCancelled = () =>
          exitRequested || getEditorClearGeneration(target) !== clearGeneration;
        const reportClipboardNotice = (message: string) => {
          if (target === editor && !isCancelled()) {
            chatLog.addSystem(message);
            tui.requestRender();
          }
        };
        const preferOsc5522 = osc5522Clipboard.isSupported() || !hasLocalClipboardDisplay();
        if (preferOsc5522) {
          const oscResult = await osc5522Clipboard.readClipboardImage();
          if (isCancelled()) {
            return;
          }
          if (oscResult.ok) {
            attachImageBytes(target, oscResult.bytes, oscResult.mimeType, "paste");
            return;
          }
          if (oscResult.reason === "too-large") {
            reportClipboardNotice("clipboard image exceeds size limit");
            return;
          }
          if (oscResult.reason === "denied") {
            reportClipboardNotice("clipboard read denied by terminal");
            return;
          }
          if (oscResult.reason === "no-image") {
            reportClipboardNotice("no image found in clipboard");
            return;
          }
          if (hasLocalClipboardDisplay()) {
            const localResult = await readLocalClipboardImage();
            if (isCancelled()) {
              return;
            }
            if (localResult.ok) {
              attachImageBytes(target, localResult.bytes, localResult.mimeType, "paste");
              return;
            }
            if (localResult.reason === "too-large") {
              reportClipboardNotice("clipboard image exceeds size limit");
              return;
            }
          }
          reportClipboardNotice(
            "no clipboard image available (paste an image file path or use /attach <path>)",
          );
          return;
        }

        const localResult = await readLocalClipboardImage();
        if (isCancelled()) {
          return;
        }
        if (localResult.ok) {
          attachImageBytes(target, localResult.bytes, localResult.mimeType, "paste");
          return;
        }
        if (localResult.reason === "too-large") {
          reportClipboardNotice("clipboard image exceeds size limit");
          return;
        }
        const oscFallback = await osc5522Clipboard.readClipboardImage({ okTimeoutMs: 400 });
        if (isCancelled()) {
          return;
        }
        if (oscFallback.ok) {
          attachImageBytes(target, oscFallback.bytes, oscFallback.mimeType, "paste");
          return;
        }
        if (oscFallback.reason === "too-large") {
          reportClipboardNotice("clipboard image exceeds size limit");
          return;
        }
        if (oscFallback.reason === "denied") {
          reportClipboardNotice("clipboard read denied by terminal");
          return;
        }
        reportClipboardNotice(
          localResult.reason === "unavailable"
            ? "no clipboard image tool available (paste an image file path or use /attach <path>)"
            : "no image found in clipboard",
        );
      });
    } finally {
      clipboardPasteInFlight = false;
    }
  };

  const deferredFinish = createDeferredTuiFinish();
  let shutdownError: Error | undefined;
  const requestExit = (result?: Partial<TuiResult>) => {
    if (exitRequested) {
      return;
    }
    exitRequested = true;
    cancelHistoryLoad();
    osc5522Clipboard.dispose();
    startupSubmitQueue.cancel();
    btw.clearRunIds();
    authAbort.abort();
    toolInstallAbort.abort();
    const sessionMemoryClosed = sessionMemory.close();
    const authChildClosed = authChild.close();
    submitBurst.dispose();
    connectionGeneration += 1;
    exitResult = {
      exitReason: result?.exitReason ?? "exit",
      ...(result?.systemAgentMessage ? { systemAgentMessage: result.systemAgentMessage } : {}),
    };
    disposeEventHandlers();
    promptControllers.forEach((controller) => controller.dispose());
    chatLog.dispose();
    void beginTuiShutdown({
      stopCommandScopes: async () => {
        const results = await Promise.allSettled([
          localShell.shutdown(),
          localCli.shutdown(),
          sessionMemoryClosed,
          authChildClosed,
          authCompletion,
          autocompleteReady,
          commandsReady,
        ]);
        throwSettledAggregate(results, "TUI command cleanup failed");
      },
      stopClient: () => client.stop(),
      stopTui: async () => {
        await drainAndStopTuiSafely(tui);
        writeUnsentQueue(busyQueue.takeAll());
      },
      disposeStatus,
      requestFinish: deferredFinish.requestFinish,
      onError: (err) => {
        if (!isTuiTerminalLossError(err)) {
          shutdownError = toErrorObject(err, "TUI shutdown failed");
          try {
            process.stderr.write(`openclaw tui shutdown failed: ${formatTuiErrorMessage(err)}\n`);
          } catch {}
        }
      },
    });
  };

  const {
    handleCommand,
    sendMessage,
    prepareInitialMessage,
    sendInitialMessage,
    syncLaunchRetryNotice,
    retireParkedLaunch,
    recallInitialMessage,
    captureMessageAdmission,
    resolveMessageAdmission,
    reportBlockedMessageSubmit,
    openModelSelector,
    openAgentSelector,
    openSessionSelector,
  } = createCommandHandlers({
    client,
    chatLog,
    tui,
    opts: { ...opts, local: isLocalMode },
    state,
    deliverDefault,
    openOverlay,
    closeOverlay,
    refreshSessionInfo,
    applySessionInfoFromPatch,
    applySessionMutationResult,
    loadHistory,
    setSession,
    beginNewSessionDraft: () => {
      const agent = currentAgentId;
      const source = editorKey(agent, currentSessionKey);
      const previous = editor;
      const draft = newEditor();
      sessionEditors.set(source, previous);
      showEditor(draft);
      applyAutocompleteProvider();
      return (createdKey) => {
        if (createdKey) {
          sessionEditors.set(editorKey(agent, createdKey), draft);
          return;
        }
        if (editor === draft) {
          submitBurst.flush();
          sessionEditors.delete(source);
          showEditor(previous);
        }
        transferEditorDraft(draft, previous);
      };
    },
    refreshAgents,
    abortActive: async (params) => {
      if (restoreQueuedStartupSubmit("canceled queued message")) {
        tui.requestRender();
        return;
      }
      await abortActive(params);
    },
    cancelQueuedStartupSubmit: () => restoreQueuedStartupSubmit("canceled queued message"),
    returnTextToEditor: (text, notice) => {
      const target = restoreQueuedEntryToEditor(
        { text, agentId: state.currentAgentId, sessionKey: state.currentSessionKey },
        notice,
      );
      getEditorDraft(target).withheldLaunchNotice = notice;
    },
    clearMessageQueue: () => busyQueue.clear(),
    pauseMessageQueue: (scope) => busyQueue.pause(scope),
    setActivityStatus,
    onEmojiShortcodesChanged: applyAutocompleteProvider,
    noteLocalRunId: localRunIds.note,
    noteLocalBtwRunId: btw.noteRunId,
    forgetLocalRunId: localRunIds.forget,
    forgetLocalBtwRunId: btw.forgetRunId,
    consumeCompletedRunForPendingSend,
    isRunObserved,
    flushPendingHistoryRefreshIfIdle,
    runAuthFlow,
    localCli,
    attachImageFromPath,
    takePendingAttachments: takePendingImages,
    rememberFailedDraft: (images, text, selection) =>
      rememberDraft(draftEditorFor(selection), {
        action: "message",
        text,
        images,
        status: "Delivery unconfirmed",
      }),
    reopenQuestion: () => questions.reopen().catch(reportQuestionRefreshError),
    requestExit,
  });

  updateAutocompleteProvider();
  const notifySubmitError = (action: TuiSubmitAction, error: unknown) => {
    const message = formatTuiErrorMessage(error);
    chatLog.addSystem(`${action} submit failed: ${message}`);
    tui.requestRender();
  };
  const submitHandler = createEditorSubmitHandler({
    get editor() {
      return editor;
    },
    handleCommand: (value, input) => handleCommand(value, input).finally(busyQueue.schedule),
    sendMessage: (value) =>
      sendMessage(value, opts.timeoutMs, { queueMode: busyQueue.directQueueMode() }),
    onBusyQueueSubmit: (entry) => busyQueue.submit(entry),
    handleBangLine: localShell.runLocalShellLine,
    onSubmitError: notifySubmitError,
    hasPendingAttachments: () => getPendingImages(editor).length > 0,
    admitMessage: resolveMessageAdmission,
    onBlockedMessageSubmit: reportBlockedMessageSubmit,
    onStartupQueueSubmit: (value) => {
      if (isAbortRequestText(value)) {
        if (restoreQueuedStartupSubmit("canceled queued message")) {
          tui.requestRender();
          return "handled";
        }
        return "decline";
      }
      if (!canQueueStartupSubmit()) {
        return "decline";
      }
      const queuedAttachments = getPendingImages(editor);
      const queued = startupSubmitQueue.enqueue({
        text: value,
        sessionKey: state.currentSessionKey,
        agentId: state.currentAgentId,
        sessionGenerationSignal: state.sessionGenerationSignal,
        attachments: queuedAttachments,
      });
      if (!queued) {
        chatLog.addSystem("message already queued — wait or press Esc to cancel", {
          coalesceConsecutive: true,
        });
        tui.requestRender();
        return "already-queued";
      }
      if (queuedAttachments.length > 0) {
        setPendingImages(editor, []);
        renderPendingAttachments();
      }
      chatLog.addSystem("queued — will send once connected (Esc to cancel)");
      tui.requestRender();
      return "queued";
    },
  });
  const takesDraftImages = (text: string, action: TuiSubmitAction) =>
    action === "command"
      ? commandTakesImages(text.trim())
      : action === "message" && !isAbortRequestText(text) && !isTuiBtwCommand(text);
  const rememberSubmission = (
    source: CustomEditor,
    target: CustomEditor,
    text: string,
    recalledMessage?: string,
  ) => {
    const action = resolveEditorSubmitAction(text, recalledMessage);
    const images = takesDraftImages(text, action) ? getPendingImages(source) : [];
    if (images.length) {
      setPendingImages(source, []);
    }
    rememberDraft(target, { action, text, images, status: "Message not sent" });
  };
  const shouldAwaitPendingDraftIngestion = (value: string, recalledMessage?: string) =>
    value.includes("\n") ||
    resolveEditorSubmitAction(value, recalledMessage) === "message" ||
    /^\/followup(?:\s|$)/iu.test(value.trimStart());
  const restoreDraftText = (target: CustomEditor, text: string) => {
    if (text) {
      const newerDraft = target.getExpandedText();
      target.setText(newerDraft ? `${text}\n${newerDraft}` : text);
    }
  };
  const restoreDraftMetadata = (target: CustomEditor, draft?: EditorDraft) => {
    if (draft?.recalledMessage && draft.recalledMessage === target.getExpandedText()) {
      getEditorDraft(target).recalledMessage = draft.recalledMessage;
    }
    if (draft?.withheldLaunchNotice && target.getExpandedText()) {
      getEditorDraft(target).withheldLaunchNotice = draft.withheldLaunchNotice;
    }
  };
  const submitAfterPendingIngestions = (
    value: string,
    snapshot?: TuiChatSubmitSnapshot,
    submit: typeof submitHandler = submitHandler,
  ) => {
    const target = editor;
    const pending = pendingDraftWork.get(target);
    const draft = editorDrafts.get(target);
    editorDrafts.delete(target);
    const finish = (text: string) => {
      // Resolving an alias can keep this editor while changing which lifetime a reset aborts.
      const lifetime = snapshot?.sessionGenerationSignal;
      if (editor === target && (!lifetime || lifetime === state.sessionGenerationSignal)) {
        submit(text, snapshot, draft?.recalledMessage);
      } else {
        if (
          !pending ||
          pending.recoveryTarget ||
          pending.submissions.length ||
          target.getExpandedText() ||
          (editor === target && submitBurst.hasPending())
        ) {
          rememberSubmission(
            target,
            pending?.recoveryTarget ?? target,
            text,
            draft?.recalledMessage,
          );
          return;
        }
        restoreDraftText(target, text);
        if (editor === target) {
          chatLog.addSystem("session changed — review the draft before resending");
          tui.requestRender();
        }
      }
      restoreDraftMetadata(target, draft);
    };
    if (!pending || !shouldAwaitPendingDraftIngestion(value, draft?.recalledMessage)) {
      finish(value);
      return;
    }
    const submitted: EditorDraft = draft ?? {};
    submitted.submittedText = value;
    submitOrder += 1;
    pending.submissions.push({ draft: submitted, order: submitOrder });
    void enqueueDraftWork(target, () => {
      finish(pending.submissions.shift()?.draft.submittedText ?? value);
    });
  };
  const submitBurst = createSubmitBurstCoalescer({
    submit: submitAfterPendingIngestions,
    captureSnapshot: captureMessageAdmission,
    enabled: opts.submitBurstWindowMs !== undefined || shouldEnableWindowsGitBashPasteFallback(),
    burstWindowMs: opts.submitBurstWindowMs,
    onCapture: opts.onSubmitBurstCaptured,
  });
  const sendNow = (): boolean => {
    submitBurst.flush();
    const draft = editor.getExpandedText();
    if (!draft.trim() && getPendingImages(editor).length === 0 && !pendingDraftWork.has(editor)) {
      return busyQueue.sendNow();
    }
    editor.setText("");
    submitAfterPendingIngestions(
      draft,
      captureMessageAdmission(),
      (text, snapshot, recalledMessage) => {
        if (busyQueue.submitForSendNow(() => submitHandler(text, snapshot, recalledMessage))) {
          busyQueue.sendNow();
        }
      },
    );
    return true;
  };
  const exitAwareClient = client as TuiBackend & {
    setRequestExitHandler?: (handler: () => void) => void;
  };
  exitAwareClient.setRequestExitHandler?.(() => requestExit());

  const handleCtrlC = () => {
    const now = Date.now();
    const decision = resolveTuiCtrlCAction({
      hasInput: hasEditorDraft() || clipboardPasteInFlight,
      now,
      lastCtrlCAt: state.lastCtrlCAt,
      exitRequested,
      wasDisconnected: connectionLineage.wasDisconnected(),
    });
    if (decision.action === "closing") {
      return;
    }
    state.lastCtrlCAt = decision.nextLastCtrlCAt;
    if (decision.action === "exit") {
      requestExit();
      return;
    }
    if (decision.action === "clear") {
      cancelDraftWork(editor);
      editor.setText("");
      if (getPendingImages(editor).length > 0) {
        setPendingImages(editor, []);
        renderPendingAttachments();
      }
      chatLog.addSystem("cleared input; press ctrl+c again to exit");
    } else {
      const unsent = busyQueue.count();
      chatLog.addSystem(
        unsent > 0
          ? `press ctrl+c again to exit; ${unsent} queued item${unsent === 1 ? "" : "s"} will not be sent`
          : "press ctrl+c again to exit",
      );
    }
    tui.requestRender();
  };

  function bindEditor() {
    const boundEditor = editor;
    boundEditor.onChange = (text) => {
      const draft = editorDrafts.get(boundEditor);
      if (text && draft?.recalledMessage) {
        delete draft.recalledMessage;
      }
    };
    boundEditor.onSubmit = (value) => {
      const recalled = editorDrafts.get(boundEditor)?.recalledMessage;
      submitBurst(value);
      if (recalled) {
        submitBurst.flush();
      }
    };
    boundEditor.onPasteImage = () => {
      void pasteClipboardImage();
    };
    boundEditor.onBracketedPaste = (content) => {
      const paths = resolveExistingPastedImagePaths(content);
      if (!paths) {
        return false;
      }
      submitBurst.flush();
      void enqueueDraftWork(boundEditor, (clearGeneration) =>
        attachImagePaths(boundEditor, paths, clearGeneration),
      );
      return true;
    };
    boundEditor.onBackspaceEmpty = () => {
      const items = getPendingImages(boundEditor);
      if (items.length === 0) {
        return false;
      }
      setPendingImages(boundEditor, items.slice(0, -1));
      renderPendingAttachments();
      tui.requestRender();
      return true;
    };

    boundEditor.onSendNow = sendNow;
    boundEditor.onOpenSideAnswer = screenReader ? () => btw.openNext() : undefined;
    boundEditor.onRecallQueued = () => {
      const recalled =
        busyQueue.recall(
          boundEditor.getExpandedText(),
          TUI_MAX_PENDING_IMAGES - getPendingImages(boundEditor).length,
        ) ??
        (!hasEditorDraft() && !submitBurst.hasPending() && recallInitialMessage());
      if (!recalled) {
        return false;
      }
      boundEditor.setText(recalled.raw);
      getEditorDraft(boundEditor).recalledMessage =
        recalled.action === "message" ? recalled.raw : undefined;
      appendPendingImages(boundEditor, recalled.attachments, true);
      tui.requestRender();
      return true;
    };

    boundEditor.onEscape = () => {
      if (chatLog.hasVisibleBtw()) {
        chatLog.dismissBtw();
        tui.requestRender();
        return;
      }
      if (pendingDraftWork.has(boundEditor)) {
        const currentDraft = editorDrafts.get(boundEditor);
        // Submissions may straddle a failed /new. Restore them in Enter order.
        const submissions = cancelDraftWork(boundEditor, true)
          .toSorted((a, b) => a.order - b.order)
          .map(({ draft }) => draft);
        const text = submissions
          .map((draft) => draft.submittedText)
          .filter(Boolean)
          .join("\n");
        restoreDraftText(boundEditor, text);
        for (const draft of submissions) {
          restoreDraftMetadata(boundEditor, draft);
        }
        restoreDraftMetadata(boundEditor, currentDraft);
        chatLog.addSystem("canceled pending image attachment");
        tui.requestRender();
        return;
      }
      if (restoreQueuedStartupSubmit("canceled queued message")) {
        tui.requestRender();
        return;
      }
      localCli.cancel();
      void abortActive();
    };
    editor.onCtrlC = handleCtrlC;
    editor.onCtrlD = requestExit;
    editor.onCtrlO = () => {
      state.toolsExpanded = !state.toolsExpanded;
      chatLog.setToolsExpanded(state.toolsExpanded);
      setActivityStatus(
        resolveTuiToolsToggleActivityStatus({
          currentStatus: state.activityStatus,
          toolsExpanded: state.toolsExpanded,
        }),
      );
      tui.requestRender();
    };
    editor.onCtrlL = openModelSelector;
    editor.onCtrlG = () => {
      void openAgentSelector();
    };
    editor.onCtrlP = () => {
      void openSessionSelector();
    };
    editor.onCtrlT = () => {
      state.showThinking = !state.showThinking;
      void loadHistory("toggle-thinking");
    };
  }
  bindEditor();

  tui.addInputListener((data) => osc5522Clipboard.handleInput(data));

  tui.addInputListener((data) => {
    if (tui.hasOverlay()) {
      return undefined;
    }
    const drafts = recoverableDrafts.get(editor);
    if (
      drafts?.length &&
      matchesKey(data, "up") &&
      !hasEditorDraft() &&
      !submitBurst.hasPending()
    ) {
      const failed = drafts.shift();
      if (failed) {
        editor.setText(failed.text);
        getEditorDraft(editor).recalledMessage =
          failed.action === "message" ? failed.text : undefined;
        if (failed.images.length) {
          appendPendingImages(editor, failed.images);
        } else {
          renderPendingAttachments();
        }
        tui.requestRender();
        return { consume: true };
      }
    }
    if (chatLog.hasVisibleBtw() && editor.getText().length === 0 && matchesKey(data, "enter")) {
      chatLog.dismissBtw();
      tui.requestRender();
      return { consume: true };
    }
    return undefined;
  });

  const handleConfigChanged = (payload: unknown) => {
    const paths = asOptionalObjectRecord(payload)?.changedPaths;
    if (
      !Array.isArray(paths) ||
      !paths.some(
        (key) =>
          typeof key === "string" &&
          /^agents(?:\.entries(?:\.[^.]+(?:\.(?:name|identity(?:\.name)?))?)?)?$/.test(key),
      )
    ) {
      return;
    }
    const generation = connectionGeneration;
    const current = () => isCurrentConnection(generation);
    void refreshAgents(current, { event: "config.changed" }).then(() => {
      if (current()) {
        tui.requestRender();
      }
    });
  };

  const eventHandlers = new Map([
    ["config.changed", handleConfigChanged],
    ["chat", handleChatEvent],
    ["chat.side_result", handleBtwEvent],
    ["agent", handleAgentEvent],
    ["sessions.changed", handleSessionsChangedEvent],
    ["session.message", handleSessionMessageEvent],
  ]);
  client.onEvent = (evt) => {
    if (exitRequested) {
      return;
    }
    promptControllers.forEach((controller) => controller.handleEvent(evt.event, evt.payload));
    eventHandlers.get(evt.event)?.(evt.payload);
  };

  client.onConnected = () => {
    if (exitRequested) {
      return;
    }
    const connectedGeneration = ++connectionGeneration;
    cancelHistoryLoad();
    historyPhase = undefined;
    const isCurrent = () => isCurrentConnection(connectedGeneration);
    const clearStartupActivity = () => {
      if (state.activityStatus === "starting up") {
        setActivityStatus("idle");
      }
    };
    state.isConnected = false;
    remediationShown = false;
    setConnectionStatus("subscribing to session events");
    if (!isTuiBusyActivityStatus(state.activityStatus)) {
      setActivityStatus("starting up");
    }
    void (async () => {
      const prefetched = sessionActions.prefetchAgents();
      void prefetched.result.catch(() => undefined);

      const subscribeTask = (async (): Promise<boolean> => {
        for (let attempt = 0; attempt < SESSION_SUBSCRIPTION_MAX_ATTEMPTS; attempt += 1) {
          try {
            await client.subscribeSessionEvents?.();
            return true;
          } catch (err) {
            if (!isCurrent()) {
              return false;
            }
            if (attempt + 1 === SESSION_SUBSCRIPTION_MAX_ATTEMPTS) {
              startupFailed = true;
              chatLog.addSystem(`session event subscribe failed: ${formatTuiErrorMessage(err)}`);
              clearStartupActivity();
              setConnectionStatus("session event subscription failed");
              restoreQueuedStartupSubmit();
              tui.requestRender();
              return false;
            }
            await delay(SESSION_SUBSCRIPTION_RETRY_DELAY_MS * (attempt + 1));
            if (!isCurrent()) {
              return false;
            }
          }
        }
        return isCurrent();
      })();

      const subscribed = await subscribeTask;
      if (!subscribed || !isCurrent()) {
        return;
      }

      const reconnected = connectionLineage.connect();
      if (reconnected) {
        reconnectStreamingWatchdog();
      }

      await refreshAgents(isCurrent, { prefetched });
      if (!isCurrent()) {
        return;
      }
      await ensureTuiDatabaseEngineSelection();
      if (!isCurrent()) {
        return;
      }
      await sessionRestore.restore(connectedGeneration, sessionActions.applySessionSelection);
      if (!isCurrent()) {
        return;
      }

      updateHeaderAndEditor();
      updateFooter();
      updateAutocompleteProvider();

      void refreshQuestions(isCurrent);
      void refreshPendingPrompts(isCurrent);

      if (!sessionRestore.pending) {
        prepareInitialMessage({ withheldReason: sessionRestore.withheldReason });
      }
      const opening = captureTuiSessionIncarnation(state);
      setConnectionStatus(historyLabels.loading);
      tui.requestRender();
      let read = loadHistory(reconnected ? "reconnect" : undefined);
      startupHistory = read;
      let historyResult = await read;
      while (
        isCurrent() &&
        !historyResult.loaded &&
        historyResult.superseded &&
        opening.isCurrent() &&
        startupHistory !== read
      ) {
        read = startupHistory;
        historyResult = await read;
      }
      if (!isCurrent()) {
        return;
      }
      startupHistory = undefined;
      hasEverConnected = true;
      state.isConnected = true;
      clearStartupActivity();
      if (reconnected) {
        addConnectionNotice("gateway reconnected after transport loss");
      }
      if (historyPhase) {
        setConnectionStatus(connectedStatus());
      } else {
        setConnectionStatus(
          isLocalMode ? "local ready" : reconnected ? "gateway reconnected" : "gateway connected",
          4000,
        );
      }
      tui.requestRender();
      busyQueue.schedule();
      scheduleDynamicSlashCommandsRefresh();
      if (!sessionRestore.pending) {
        await sendInitialMessage({ history: read });
        if (!isCurrent()) {
          return;
        }
      }
      if (startupSubmitQueue.hasPending()) {
        if (!historyResult.loaded || sessionRestore.pending) {
          restoreQueuedStartupSubmit(
            sessionRestore.pending
              ? "session changed during startup — queued message restored to editor"
              : "session history not ready — queued message restored to editor",
          );
        } else {
          const pending = startupSubmitQueue.takeForDispatch({
            sessionKey: state.currentSessionKey,
            agentId: state.currentAgentId,
          });
          if (pending.kind === "dispatch") {
            await sendMessage(
              pending.entry.text,
              opts.timeoutMs,
              {
                restoreDraft: () => restoreQueuedEntryToEditor(pending.entry),
              },
              pending.entry.attachments ?? [],
            );
            if (!isCurrent()) {
              return;
            }
          } else if (pending.kind === "mismatch") {
            restoreQueuedEntryToEditor(
              pending.entry,
              "session changed during startup — queued message restored to editor",
            );
          }
        }
      }
      updateFooter();
      tui.requestRender();
    })().catch((err: unknown) => {
      if (isCurrent()) {
        startupFailed = true;
        chatLog.addSystem(`startup failed: ${formatTuiErrorMessage(err)}`);
        restoreQueuedStartupSubmit();
        clearStartupActivity();
        setConnectionStatus("startup failed", 5000);
        tui.requestRender();
      }
    });
  };

  const handleBackendDisconnected = (reason: string, details?: unknown) => {
    if (exitRequested) {
      return;
    }
    connectionGeneration += 1;
    state.isConnected = false;
    if (reason !== "gateway starting") {
      startupFailed = true;
    }
    connectionLineage.disconnect();
    restoreQueuedStartupSubmit("connection interrupted — queued message restored to editor");
    for (const [runId, text] of retireTuiPrivateCommandDisplay(state)) {
      chatLog.retireAssistantDisplay(runId, text);
    }
    state.historyLoaded = false;
    cancelHistoryLoad();
    historyPhase = undefined;
    dynamicSlashCommands = [];
    dynamicSlashCommandsKey = null;
    dynamicSlashCommandsInFlightKey = null;
    clearDynamicSlashCommandsRefreshTimer();
    dynamicSlashCommandsRequestId += 1;
    updateAutocompleteProvider();
    pauseStreamingWatchdog();
    const disconnectState =
      isLocalMode && reason !== "gateway starting"
        ? {
            connectionStatus: `local runtime stopped${reason ? `: ${reason}` : ""}`,
            activityStatus: "idle",
            remediation: undefined,
          }
        : resolveGatewayDisconnectState({ reason, details });
    setConnectionStatus(disconnectState.connectionStatus, 5000);
    setActivityStatus(disconnectState.activityStatus);
    if (disconnectState.remediation && !remediationShown) {
      remediationShown = true;
      chatLog.addSystem(disconnectState.remediation);
    }
    updateFooter();
    tui.requestRender();
  };
  client.onConnectError = (error) => {
    const details = "details" in error ? (error as { details?: unknown }).details : undefined;
    handleBackendDisconnected(formatTuiErrorMessage(error), details);
  };
  client.onDisconnected = handleBackendDisconnected;

  client.onGap = (info) => {
    if (exitRequested || !state.isConnected) {
      return;
    }
    setConnectionStatus(`event gap: expected ${info.expected}, got ${info.received}`, 5000);
    addConnectionNotice(`gateway event gap: expected ${info.expected}, got ${info.received}`);
    reconcileHistoryAfterGap();
    void refreshQuestions();
    void refreshPendingPrompts();
    tui.requestRender();
  };

  process.on("SIGINT", handleCtrlC);
  process.on("SIGTERM", requestExit);
  process.on("SIGHUP", requestExit);
  const cleanupTerminalLossHandler = installTuiTerminalLossExitHandler(() => requestExit());
  const finished = new Promise<void>((resolve) => {
    deferredFinish.setFinish(() => {
      disposeEventHandlers();
      cleanupTerminalLossHandler();
      process.off("SIGINT", handleCtrlC);
      process.off("SIGTERM", requestExit);
      process.off("SIGHUP", requestExit);
      deferredFinish.clearFinish();
      resolve();
    });
  });
  const runSessionRestorePreview = async () => {
    if (exitRequested || !sessionRestore.pending) {
      return;
    }
    try {
      await ensureTuiDatabaseEngineSelection();
    } catch {
      return;
    }
    if (exitRequested || !sessionRestore.pending) {
      return;
    }
    await sessionRestore.preview();
    if (exitRequested || !sessionRestore.pending) {
      return;
    }
    if (sessionRestore.hasRememberedCandidate) {
      restoreQueuedStartupSubmit("restoring previous session — queued message restored to editor");
    }
    if (sessionRestore.provisionalSessionKey !== null || sessionRestore.hasRememberedCandidate) {
      updateHeaderAndEditor(sessionRestore.provisionalSessionKey === null);
      updateFooter();
      tui.requestRender();
    }
  };
  deferredBackendHooks.onLoaded = () => {
    if (exitRequested) {
      return;
    }
    updateHeaderAndEditor(true);
    updateFooter();
    tui.requestRender();
    void runSessionRestorePreview();
  };
  deferredBackendHooks.onLoadError = (error) => {
    if (exitRequested) {
      return;
    }
    shutdownError = toErrorObject(error, "TUI startup failed");
    requestExit();
  };

  try {
    if (hasInjectedBackend && !exitRequested) {
      try {
        await ensureTuiDatabaseEngineSelection();
      } catch {}
      await sessionRestore.preview();
    }
    if (!exitRequested) {
      updateHeaderAndEditor();
      setConnectionStatus(initialConnectionStatus);
      updateFooter();
      tui.start();
      osc5522Clipboard.probeSupport();
      if (hasInjectedBackend) {
        startBackgroundAutocompleteHydration();
        client.start();
      } else {
        tui.renderNow(true);
        backgroundStartupTimer = setTimeout(() => {
          backgroundStartupTimer = null;
          if (exitRequested) {
            return;
          }
          client.start();
          if (sessionRestore.pending) {
            void ensureTuiDatabaseEngineSelection()
              .then(() => {
                if (!exitRequested) {
                  sessionRestore.warm();
                }
              })
              .catch(() => undefined);
          }
          backgroundHydrationTimer = setTimeout(() => {
            backgroundHydrationTimer = null;
            if (!exitRequested) {
              startBackgroundAutocompleteHydration();
            }
          }, 0);
          backgroundHydrationTimer.unref?.();
        }, 0);
        backgroundStartupTimer.unref?.();
      }
    }
  } catch (error) {
    shutdownError = toErrorObject(error, "TUI startup failed");
    requestExit();
  }
  await finished;
  if (shutdownError) {
    throw shutdownError;
  }
  return exitResult;
}
