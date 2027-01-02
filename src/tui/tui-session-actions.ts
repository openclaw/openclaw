import { randomUUID } from "node:crypto";
import { getCapabilities, type TUI } from "@earendil-works/pi-tui";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString, type FastMode } from "@openclaw/normalization-core/string-coerce";
import { sleepWithAbort } from "@openclaw/retry";
import type { SessionsPatchResult } from "../../packages/gateway-protocol/src/index.js";
import type { ChatInputReceipts } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { resolveSessionInfoModelSelection } from "../agents/model-selection-display.js";
import { isSameSessionOccurrence } from "../config/sessions/session-archive-undo.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { isAbortError, racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import type { AgentHistoryActivity } from "../infra/agent-activity-events.js";
import {
  normalizeAgentId,
  normalizeMainKey,
  parseAgentSessionKey,
} from "../routing/session-key.js";
import { isAcpSessionKey } from "../sessions/session-key-utils.js";
import { readPrivateCommandDisplay } from "../shared/private-command-display.js";
import { readRunFailureNotice } from "../shared/run-failure-notice.js";
import { resolveSafeTimeoutDelayMs } from "../utils/timer-delay.js";
import { createTuiRefreshCoalescer } from "./coalesced-refresh.js";
import type { ChatLog } from "./components/chat-log.js";
import { MAX_MESSAGE_IMAGE_PREVIEWS } from "./components/message-images.js";
import { historyRetryAfterMs } from "./gateway-chat-requests.js";
import type { TuiAgentsList, TuiBackend, TuiSessionMutationResult } from "./tui-backend.js";
import {
  formatPrimitiveString,
  extractTextFromMessage,
  formatTuiErrorMessage,
  isCommandMarkedMessage,
} from "./tui-formatters.js";
import { extractTuiImageSources } from "./tui-images.js";
import {
  captureTuiSessionIncarnation,
  captureTuiSessionSelection,
  matchesTuiSessionMetadata,
  matchesTuiSessionSelection,
  readTuiSessionUserMessage,
} from "./tui-session-events.js";
import { readTuiSessionHistory } from "./tui-session-history.js";
import {
  copyDefinedSessionInfo,
  sessionInfoUiEquals,
  type SessionInfoDefaults,
  type SessionInfoEntry,
} from "./tui-session-info.js";
import { isListedTuiSession } from "./tui-session-list-policy.js";
import {
  getTuiSessionProjection,
  readTuiSessionProjectionScope,
  reduceTuiSessionProjection,
} from "./tui-session-projection.js";
import { describeTuiStop, sendTuiStop, TUI_TURN_ONLY_STOP } from "./tui-session-stop.js";
import * as submit from "./tui-submit-state.js";
import { includeTuiHistoryMessage, renderTuiHistoryToolResult } from "./tui-tool-activity.js";
import type {
  TuiHistoryLoadResult,
  TuiHistoryRecovery,
  TuiOptions,
  TuiSessionRow,
  TuiStateAccess,
} from "./tui-types.js";

type SessionActionContext = {
  client: TuiBackend;
  chatLog: ChatLog;
  btw: { clear: () => void };
  tui: TUI;
  opts: TuiOptions;
  localMode: boolean;
  state: TuiStateAccess;
  agentNames: Map<string, string>;
  initialSessionInput: string;
  initialSessionAgentId: string | null;
  resolveSessionSelection: (raw?: string, agentId?: string) => { key: string; agentId: string };
  updateHeader: (resolvedAlias?: boolean) => void;
  updateFooter: () => void;
  updateAutocompleteProvider: () => void;
  setActivityStatus: (text: string) => void;
  invalidateRunOwnership?: () => void;
  isReloadingReset?: () => boolean;
  isLocalRunId?: (runId: string) => boolean;
  clearLocalRunIds?: () => void;
  rememberSessionKey?: (sessionKey: string) => void | Promise<void>;
  onSessionSelection?: (history?: Promise<TuiHistoryLoadResult>) => void | Promise<void>;
  onSessionSnapshot?: (sessionId: string, row: SessionInfoEntry) => void;
  onHistoryStateChange?: (
    phase: "loading" | "retrying" | "unavailable" | "ready",
    rendered?: TuiStateAccess["sessionOccurrence"],
  ) => void;
  flushEditorSubmit?: () => void;
};

export function createSessionActions(context: SessionActionContext) {
  const {
    client,
    chatLog,
    btw,
    tui,
    opts,
    state,
    agentNames,
    initialSessionInput,
    initialSessionAgentId,
    resolveSessionSelection,
    updateHeader,
    updateFooter,
    updateAutocompleteProvider,
    setActivityStatus,
    invalidateRunOwnership,
    clearLocalRunIds,
    rememberSessionKey,
    onSessionSelection,
    onHistoryStateChange,
  } = context;
  const historyRetryNoticeId = randomUUID();
  const initialHistoryRetryMs = 2_000;
  const maxHistoryRetryMs = 30_000;
  let historyLoad = new AbortController();
  let activeHistoryRead: AbortSignal | undefined;
  let retryOpeningHistory: ((recovery: boolean) => Promise<TuiHistoryLoadResult>) | undefined;
  let historyRecovery: TuiHistoryRecovery | undefined;
  let openingSnapshot = new AbortController();
  let historyRetryDelayMs = initialHistoryRetryMs;
  let lastSessionDefaults: SessionInfoDefaults | null = null;

  const historyReadSignal = () => {
    const generation = state.sessionGenerationSignal;
    return generation ? AbortSignal.any([historyLoad.signal, generation]) : historyLoad.signal;
  };

  const snapshotReadSignal = () => AbortSignal.any([historyReadSignal(), openingSnapshot.signal]);

  const cancelHistoryLoad = (recovering = false) => {
    retryOpeningHistory = undefined;
    historyLoad.abort();
    historyLoad = new AbortController();
    if (!recovering) {
      chatLog.dismissPendingSystem(historyRetryNoticeId);
      historyRecovery = undefined;
      historyRetryDelayMs = initialHistoryRetryMs;
    }
  };

  const historyReady = (rendered?: TuiStateAccess["sessionOccurrence"]) => {
    retryOpeningHistory = undefined;
    state.historyLoaded = true;
    historyRetryDelayMs = initialHistoryRetryMs;
    onHistoryStateChange?.("ready", rendered);
  };

  const applySessionSelection = (nextSelection: { key: string; agentId: string }) => {
    if (
      matchesTuiSessionSelection(state, {
        sessionKey: nextSelection.key,
        agentId: nextSelection.agentId,
      })
    ) {
      return false;
    }

    cancelHistoryLoad();
    context.flushEditorSubmit?.();
    client.cancelPendingRequests?.(captureTuiSessionSelection(state));
    invalidateRunOwnership?.();
    reduceTuiSessionProjection(state, {
      type: "sessionReset",
      scope: readTuiSessionProjectionScope(state),
    });
    state.currentAgentId = nextSelection.agentId;
    state.currentSessionKey = nextSelection.key;
    state.activeChatRunId = null;
    submit.clearPendingSubmit(state);
    setActivityStatus("idle");
    state.currentSessionId = null;
    state.sessionInfo = {};
    lastSessionDefaults = null;
    state.historyLoaded = false;
    chatLog.clearAll();
    clearLocalRunIds?.();
    btw.clear();
    updateHeader();
    updateFooter();
    updateAutocompleteProvider();
    return true;
  };

  const applyAgentsResult = (result: TuiAgentsList) => {
    state.agentDefaultId = normalizeAgentId(result.defaultId);
    state.sessionMainKey = normalizeMainKey(result.mainKey);
    state.sessionScope = result.scope ?? state.sessionScope;
    state.agents = result.agents.map((agent) => ({
      id: normalizeAgentId(agent.id),
      kind: agent.kind,
      name: normalizeOptionalString(agent.name),
    }));
    agentNames.clear();
    for (const agent of state.agents) {
      if (agent.name) {
        agentNames.set(agent.id, agent.name);
      }
    }
    if (!state.initialSessionApplied) {
      if (initialSessionAgentId) {
        if (state.agents.some((agent) => agent.id === initialSessionAgentId)) {
          state.currentAgentId = initialSessionAgentId;
        }
      } else if (!state.agents.some((agent) => agent.id === state.currentAgentId)) {
        state.currentAgentId =
          state.agents[0]?.id ?? normalizeAgentId(result.defaultId ?? state.currentAgentId);
      }
      const nextSelection = resolveSessionSelection(initialSessionInput);
      state.currentAgentId = nextSelection.agentId;
      if (nextSelection.key !== state.currentSessionKey) {
        state.currentSessionKey = nextSelection.key;
      }
      state.initialSessionApplied = true;
    } else if (!state.agents.some((agent) => agent.id === state.currentAgentId)) {
      const nextAgentId =
        state.agents[0]?.id ?? normalizeAgentId(result.defaultId ?? state.currentAgentId);
      if (nextAgentId !== state.currentAgentId) {
        return nextAgentId;
      }
    }
    updateHeader();
    updateFooter();
    return undefined;
  };

  let rosterRequest = 0;
  let appliedRoster = 0;
  let configRevision = 0;
  const prefetchAgents = () => ({ revision: ++rosterRequest, result: client.listAgents() });

  const refreshAgents = async (
    ownsRefresh: () => boolean = () => true,
    options?: { prefetched?: ReturnType<typeof prefetchAgents>; event?: "config.changed" },
  ): Promise<boolean> => {
    try {
      const request = options?.prefetched ?? prefetchAgents();
      if (options?.event === "config.changed") {
        configRevision = request.revision;
      }
      const result = await request.result;
      if (!ownsRefresh() || request.revision < appliedRoster) {
        return true;
      }
      const configChanged = configRevision > appliedRoster;
      appliedRoster = request.revision;
      const replacement = applyAgentsResult(result);
      if (replacement) {
        if (configChanged && !options?.prefetched) {
          await setSession("", replacement);
        } else {
          applySessionSelection(resolveSessionSelection(undefined, replacement));
        }
      }
      return true;
    } catch (error) {
      const message = formatTuiErrorMessage(error);
      if (ownsRefresh()) {
        chatLog.addSystem(`agents list failed: ${message}`);
      }
      return false;
    }
  };

  const adoptSessionKey = (key: string | undefined, resolvedAlias = false) => {
    if (!key || key === state.currentSessionKey) {
      return false;
    }
    const parsed = parseAgentSessionKey(key);
    if (parsed) {
      const agentId = normalizeAgentId(parsed.agentId);
      if (agentId !== state.currentAgentId) {
        state.currentAgentId = agentId;
      }
    }
    state.currentSessionKey = key;
    updateHeader(resolvedAlias);
    return true;
  };

  const resolveModelSelection = (entry?: SessionInfoEntry) => {
    return resolveSessionInfoModelSelection({
      currentProvider: state.sessionInfo.modelProvider,
      currentModel: state.sessionInfo.model,
      defaultProvider: lastSessionDefaults?.modelProvider,
      defaultModel: lastSessionDefaults?.model,
      entryProvider: entry?.modelProvider,
      entryModel: entry?.model,
      overrideProvider: entry?.providerOverride,
      overrideModel: entry?.modelOverride,
    });
  };

  const applySessionInfo = (params: {
    entry?: SessionInfoEntry | null;
    defaults?: SessionInfoDefaults | null;
    force?: boolean;
    clearMissingUsage?: boolean;
    snapshot?: boolean;
  }) => {
    const hasEntryUpdate = "entry" in params;
    const entry = params.entry ?? undefined;
    const defaults = params.defaults ?? lastSessionDefaults ?? undefined;
    const previousDefaults = lastSessionDefaults;
    const defaultsChanged = params.defaults
      ? previousDefaults?.model !== params.defaults.model ||
        previousDefaults?.modelProvider !== params.defaults.modelProvider ||
        previousDefaults?.contextTokens !== params.defaults.contextTokens
      : false;
    if (params.defaults) {
      lastSessionDefaults = params.defaults;
    }

    const entryUpdatedAt = entry?.updatedAt ?? null;
    const currentUpdatedAt = state.sessionInfo.updatedAt ?? null;
    if (
      !params.force &&
      entryUpdatedAt !== null &&
      currentUpdatedAt !== null &&
      entryUpdatedAt < currentUpdatedAt &&
      !defaultsChanged
    ) {
      return;
    }

    if (entry?.sessionId && (params.snapshot || entry.lifecycleRevision)) {
      context.onSessionSnapshot?.(entry.sessionId, entry);
    }
    const next = { ...state.sessionInfo };
    copyDefinedSessionInfo(next, entry, [
      "thinkingLevel",
      "agentRuntime",
      "fastMode",
      "verboseLevel",
      "traceLevel",
      "reasoningLevel",
      "effectiveQueueMode",
      "responseUsage",
      "effectiveResponseUsage",
      "inputTokens",
      "outputTokens",
      "displayName",
      "updatedAt",
    ]);
    const acpSession = isAcpSessionKey(entry?.key ?? state.currentSessionKey);
    if (entry?.thinkingLevels !== undefined || defaults?.thinkingLevels !== undefined) {
      next.thinkingLevels = entry?.thinkingLevels ?? defaults?.thinkingLevels;
    }
    if (entry?.totalTokens !== undefined) {
      next.totalTokens = entry.totalTokens;
      next.totalTokensFresh = entry.totalTokensFresh === true;
    } else if (entry?.totalTokensFresh === true) {
      next.totalTokens = 0;
      next.totalTokensFresh = true;
    }
    if (params.clearMissingUsage) {
      if (entry?.inputTokens === undefined) {
        next.inputTokens = null;
      }
      if (entry?.outputTokens === undefined) {
        next.outputTokens = null;
      }
      if (entry?.totalTokens === undefined && entry?.totalTokensFresh !== true) {
        next.totalTokens = null;
        next.totalTokensFresh = undefined;
      }
    }
    if (hasEntryUpdate) {
      next.goal = entry?.goal;
    }
    if (acpSession) {
      if (entry && (params.snapshot === true || entry.contextTokens !== undefined)) {
        next.contextTokens = entry.contextTokens;
      }
      if (
        entry &&
        (params.snapshot === true || entry.modelProvider !== undefined || entry.model !== undefined)
      ) {
        next.modelProvider = entry.modelProvider;
        next.model = entry.model;
      }
    } else {
      if (entry?.contextTokens !== undefined || defaults?.contextTokens !== undefined) {
        next.contextTokens =
          entry?.contextTokens ?? defaults?.contextTokens ?? state.sessionInfo.contextTokens;
      }
      copyDefinedSessionInfo(next, resolveModelSelection(entry), ["modelProvider", "model"]);
    }

    const previous = state.sessionInfo;
    const uiChanged = !sessionInfoUiEquals(previous, next);
    if (!uiChanged && previous.updatedAt === next.updatedAt) {
      return;
    }
    state.sessionInfo = next;
    if (uiChanged) {
      updateAutocompleteProvider();
      updateFooter();
      tui.requestRender();
    }
  };

  const runRefreshSessionInfo = async () => {
    const selection = captureTuiSessionSelection(state);
    const signal = snapshotReadSignal();
    const sessionGeneration = state.sessionGeneration ?? 0;
    const isCurrentRefresh = () =>
      !signal.aborted &&
      sessionGeneration === (state.sessionGeneration ?? 0) &&
      matchesTuiSessionSelection(state, selection);
    try {
      const description = client.describeSession({
        signal,
        sessionKey: selection.sessionKey,
        ...(!parseAgentSessionKey(selection.sessionKey) && selection.sessionKey !== "unknown"
          ? { agentId: selection.agentId }
          : {}),
      });
      const result = await racePromiseWithAbortSignal(description, signal);
      if (!isCurrentRefresh()) {
        return;
      }
      const entry = result.session;
      if (entry && (!entry.key || !matchesTuiSessionMetadata(state, entry))) {
        return;
      }
      adoptSessionKey(entry?.key);
      state.currentSessionId = typeof entry?.sessionId === "string" ? entry.sessionId : null;
      applySessionInfo({
        entry,
        defaults: result.defaults,
        snapshot: true,
      });
    } catch (err) {
      if (!isCurrentRefresh()) {
        return;
      }
      chatLog.addSystem(`session description failed: ${formatTuiErrorMessage(err)}`);
    }
  };

  const refreshSessionInfoRunner = createTuiRefreshCoalescer(runRefreshSessionInfo);
  const refreshSessionInfo = () => refreshSessionInfoRunner.run();

  const applySessionEventRow = (row: TuiSessionRow) => {
    if (!isListedTuiSession(row)) {
      return false;
    }
    adoptSessionKey(row.key);
    applySessionInfo({ entry: row, snapshot: true });
    return true;
  };

  const applySessionInfoFromPatch = (
    result?: SessionsPatchResult | TuiSessionMutationResult | null,
  ) => {
    if (!result?.entry || !matchesTuiSessionMetadata(state, result)) {
      return;
    }
    adoptSessionKey(result.key);
    const resolved = result.resolved;
    const pinned = "modelOverride" in result.entry && Boolean(result.entry.modelOverride);
    const keepShownModel = isAcpSessionKey(state.currentSessionKey) && !pinned;
    const patched = keepShownModel
      ? { ...result.entry, modelProvider: undefined, model: undefined, contextTokens: undefined }
      : result.entry;
    const entry = resolved
      ? {
          ...patched,
          modelProvider: resolved.modelProvider ?? result.entry.modelProvider,
          model: resolved.model ?? result.entry.model,
          ...(keepShownModel ? { modelProvider: undefined, model: undefined } : {}),
          ...(resolved.agentRuntime ? { agentRuntime: resolved.agentRuntime } : {}),
          ...(resolved.thinkingLevel ? { thinkingLevel: resolved.thinkingLevel } : {}),
          ...(resolved.thinkingLevels ? { thinkingLevels: resolved.thinkingLevels } : {}),
        }
      : patched;
    applySessionInfo({ entry, force: true });
  };

  const applySessionMutationResult = (
    result?: TuiSessionMutationResult | null,
    requestSelection = captureTuiSessionSelection(state),
  ): boolean => {
    if (!matchesTuiSessionSelection(state, requestSelection)) {
      return false;
    }
    void onSessionSelection?.();
    if (!result?.entry) {
      return false;
    }
    cancelHistoryLoad();
    invalidateRunOwnership?.();
    state.sessionGeneration = (state.sessionGeneration ?? 0) + 1;
    reduceTuiSessionProjection(state, {
      type: "sessionReset",
      scope: readTuiSessionProjectionScope(state),
    });
    adoptSessionKey(result.key);
    const sessionId = result.entry.sessionId;
    state.currentSessionId = typeof sessionId === "string" ? sessionId : null;
    applySessionInfoFromPatch(result);
    chatLog.clearAll();
    btw.clear();
    chatLog.addSystem(`session ${state.currentSessionKey}`);
    historyReady();
    void rememberSessionKey?.(state.currentSessionKey);
    tui.requestRender(true);
    return true;
  };

  const dropPendingRun = (runId: string) => {
    reduceTuiSessionProjection(state, {
      type: "sendFailed",
      runId,
      scope: readTuiSessionProjectionScope(state),
    });
    chatLog.dropPendingUser(runId);
  };

  const loadHistory = async ({
    preserveBtw = false,
    retry,
    recovery = false,
  }: {
    preserveBtw?: boolean;
    retry?: (recovery: boolean) => Promise<TuiHistoryLoadResult>;
    recovery?: boolean;
  } = {}): Promise<TuiHistoryLoadResult> => {
    cancelHistoryLoad(recovery);
    const { signal } = historyLoad;
    const snapshot = openingSnapshot.signal;
    if (recovery && historyRecovery) {
      historyRecovery = { ...historyRecovery, readSignal: signal };
    }
    if (!state.historyLoaded) {
      retryOpeningHistory = retry;
      if (!recovery) {
        onHistoryStateChange?.("loading");
      }
    }
    const incarnation = preserveBtw ? captureTuiSessionIncarnation(state) : undefined;
    const selection = captureTuiSessionSelection(state);
    const openingOccurrence = state.sessionOccurrence;
    let sessionGeneration = state.sessionGeneration ?? 0;
    const ownsSelection = () => !signal.aborted && matchesTuiSessionSelection(state, selection);
    const isCurrentLoad = () =>
      ownsSelection() && (state.sessionGeneration ?? 0) === sessionGeneration;
    const canApplySnapshot = () => isCurrentLoad() && !snapshot.aborted;
    const canRecover = () => !context.localMode && !state.historyLoaded && ownsSelection();
    const scheduleRecovery = (retryAfterMs: number) => {
      const delayMs = resolveSafeTimeoutDelayMs(retryAfterMs, {
        minMs: isCurrentLoad() ? historyRetryDelayMs : initialHistoryRetryMs,
      });
      const gatewayRetryAt = performance.now() + Math.min(retryAfterMs, delayMs);
      const backoffSignal = historyReadSignal();
      const cancelled = { loaded: false, superseded: true } as const;
      const attempt: Promise<TuiHistoryLoadResult> = sleepWithAbort(delayMs, backoffSignal, {
        ref: false,
      })
        .catch((err: unknown) => {
          if (signal.aborted || !backoffSignal.aborted) {
            throw err;
          }
          return sleepWithAbort(Math.ceil(gatewayRetryAt - performance.now()), signal, {
            ref: false,
          });
        })
        .then(
          () => {
            if (!canRecover()) {
              return cancelled;
            }
            historyRetryDelayMs = isCurrentLoad()
              ? Math.min(historyRetryDelayMs * 2, maxHistoryRetryMs)
              : initialHistoryRetryMs;
            return retry ? retry(true) : loadHistory({ preserveBtw, recovery: true });
          },
          () => cancelled,
        )
        .finally(() => {
          if (historyRecovery?.result === attempt) {
            historyRecovery = undefined;
          }
        });
      historyRecovery = { result: attempt };
      onHistoryStateChange?.("retrying");
    };
    const superseded = (): TuiHistoryLoadResult => {
      if (canRecover()) {
        scheduleRecovery(0);
      }
      return { loaded: false, superseded: true };
    };
    activeHistoryRead = signal;
    try {
      const readSignal = snapshotReadSignal();
      const read = await racePromiseWithAbortSignal(
        readTuiSessionHistory({
          client,
          signal: readSignal,
          recovery,
          sessionKey: selection.sessionKey,
          agentId: selection.agentId,
          homeSessionKey: resolveSessionSelection(undefined, selection.agentId).key,
          limit: opts.historyLimit ?? 200,
          pendingRunId: state.pendingSubmit?.runId,
          isCurrent: canApplySnapshot,
        }),
        readSignal,
      );
      if (!read || !canApplySnapshot()) {
        return superseded();
      }
      const record = read.history as {
        messages?: unknown[];
        inputReceipts?: ChatInputReceipts;
        activity?: AgentHistoryActivity[];
        sessionId?: string;
        sessionInfo?: SessionInfoEntry &
          Partial<Pick<SessionEntry, "abortedLastRun" | "lastRunError" | "status">> & {
            activeRunIds?: unknown;
          };
        defaults?: SessionInfoDefaults;
        thinkingLevel?: string;
        fastMode?: FastMode;
        verboseLevel?: string;
        traceLevel?: string;
        inFlightRun?: { runId?: unknown; text?: unknown };
        runtimePluginsPrewarm?: { status?: string; error?: string };
      };
      const sessionInfo = record.sessionInfo;
      const sessionId =
        typeof sessionInfo?.sessionId === "string"
          ? sessionInfo.sessionId
          : typeof record.sessionId === "string"
            ? record.sessionId
            : null;
      const occurrence = sessionId
        ? { sessionId, lifecycleRevision: sessionInfo?.lifecycleRevision }
        : undefined;
      const observed = state.sessionOccurrence;
      if (
        !openingOccurrence &&
        observed &&
        (!occurrence || !isSameSessionOccurrence(observed, occurrence))
      ) {
        return superseded();
      }
      const historyKey = sessionInfo?.key ?? read.legacyHistoryKey;
      if (adoptSessionKey(historyKey, Boolean(read.legacyHistoryKey))) {
        selection.sessionKey = state.currentSessionKey;
        selection.agentId = state.currentAgentId;
      }
      const historySessionInfo =
        sessionInfo && sessionInfo.thinkingLevel === undefined && record.thinkingLevel !== undefined
          ? { ...sessionInfo, thinkingLevel: record.thinkingLevel }
          : sessionInfo;
      state.currentSessionId = sessionId;
      applySessionInfo({
        entry: historySessionInfo ?? {
          sessionId: record.sessionId,
          thinkingLevel: record.thinkingLevel,
          fastMode: record.fastMode,
          verboseLevel: record.verboseLevel,
          traceLevel: record.traceLevel,
        },
        defaults: record.defaults,
        clearMissingUsage: Boolean(historySessionInfo),
        snapshot: Boolean(historySessionInfo),
      });
      if (!sessionInfo) {
        sessionGeneration = state.sessionGeneration ?? 0;
        const metadataSignal = snapshotReadSignal();
        await racePromiseWithAbortSignal(refreshSessionInfo(), metadataSignal);
        if (!canApplySnapshot()) {
          return superseded();
        }
      }
      for (const receipt of record.inputReceipts ?? []) {
        if (
          (receipt.state === "consumed" || receipt.cancelled) &&
          submit.clearPendingSubmit(state, receipt.runId)
        ) {
          dropPendingRun(receipt.runId);
        }
      }
      const pendingRunIds = new Set(
        getTuiSessionProjection(state).entries.flatMap((entry) =>
          entry.pending && entry.pendingRunId ? [entry.pendingRunId] : [],
        ),
      );
      const projection = reduceTuiSessionProjection(state, {
        type: "snapshotLoaded",
        messages: record.messages ?? [],
        scope: readTuiSessionProjectionScope(state),
        options: {
          shouldIncludeMessage: (message) =>
            includeTuiHistoryMessage(message, state.sessionInfo.verboseLevel),
        },
      });
      const keepBtw = incarnation?.isCurrent() === true;
      const restoreBtw = keepBtw ? chatLog.captureBtw() : undefined;
      chatLog.clearAll();
      if (!keepBtw) {
        btw.clear();
      }
      chatLog.addSystem(`session ${state.currentSessionKey}`);
      const activityByMessageId = new Map(
        record.activity?.map((entry) => [entry.messageId, entry.items]),
      );
      for (const entry of projection.entries) {
        const message = entry.message as Record<string, unknown>;
        if (
          message.role === "custom" &&
          message.customType === "run-failed-before-reply" &&
          message.display === true
        ) {
          const notice = readRunFailureNotice(message);
          const text = notice?.summary ?? extractTextFromMessage(message);
          if (text) {
            const runId = notice?.runId ?? entry.identity?.runId ?? undefined;
            chatLog.addFailure(`run error: ${text}`, runId);
            if (runId) {
              chatLog.showFailureHint(runId, state.liveTerminalErrors?.get(runId));
            }
          }
          continue;
        }
        if (isCommandMarkedMessage(message)) {
          const text = extractTextFromMessage(message);
          if (text) {
            chatLog.addSystem(text);
          }
          continue;
        }
        if (message.role === "user") {
          const limit =
            getCapabilities().images && client.loadImage ? MAX_MESSAGE_IMAGE_PREVIEWS : 0;
          const text = extractTextFromMessage(message, {
            imagePreviewLimit: entry.pending || entry.live ? undefined : limit,
          });
          if (text) {
            const liveUserMessage = readTuiSessionUserMessage({ message });
            if (entry.pending && entry.pendingRunId) {
              chatLog.addPendingUser(entry.pendingRunId, text);
            } else if (entry.live && liveUserMessage) {
              chatLog.addLiveUser(text, liveUserMessage);
            } else if (liveUserMessage) {
              chatLog.addUser(text, {
                messageId: liveUserMessage.messageId,
                ...(liveUserMessage.images ? { images: liveUserMessage.images } : {}),
              });
            } else {
              chatLog.addUser(text, { images: extractTuiImageSources(message) });
            }
          }
          continue;
        }
        if (message.role === "assistant") {
          const text = extractTextFromMessage(message, {
            includeThinking: state.showThinking,
          });
          if (text) {
            const privateRunId = readPrivateCommandDisplay(message)
              ? (entry.identity?.runId ?? entry.identity?.id ?? undefined)
              : undefined;
            chatLog.finalizeAssistant(text, privateRunId, extractTuiImageSources(message));
          }
          continue;
        }
        if (message.role === "toolResult") {
          const messageId = entry.identity?.id;
          renderTuiHistoryToolResult({
            chatLog,
            message,
            items: messageId ? activityByMessageId.get(messageId) : undefined,
            verboseLevel: state.sessionInfo.verboseLevel,
          });
        }
      }
      submit.reconcilePendingSubmitHistory(
        state,
        projection.entries.flatMap((entry) => {
          const sendId = entry.identity?.sendId;
          return !entry.pending && sendId && pendingRunIds.has(sendId) ? [sendId] : [];
        }),
      );
      const inFlightRunId = formatPrimitiveString(record.inFlightRun?.runId, "");
      const inFlightText = formatPrimitiveString(record.inFlightRun?.text, "");
      if (inFlightRunId) {
        if (inFlightText) {
          chatLog.updateAssistant(inFlightText, inFlightRunId);
        }
        state.activeChatRunId = inFlightRunId;
        setActivityStatus("streaming");
      }
      const openingSession = !state.historyLoaded;
      historyReady(occurrence);
      if (record.runtimePluginsPrewarm?.status === "failed") {
        chatLog.addSystem(
          `runtime prewarm failed: ${record.runtimePluginsPrewarm.error ?? "unknown"}`,
        );
      }
      restoreBtw?.();
      void rememberSessionKey?.(state.currentSessionKey);
      if (
        openingSession &&
        client.startFirstRunWelcome &&
        state.currentSessionId &&
        record.messages?.length === 0 &&
        parseAgentSessionKey(state.currentSessionKey)?.rest === "dashboard:welcome"
      ) {
        const welcome = captureTuiSessionIncarnation(state);
        tui.renderNow(true);
        void client.startFirstRunWelcome(state.currentSessionKey).then(
          ({ started }) => {
            if (started && state.historyLoaded && welcome.isCurrent()) {
              void loadHistory({ preserveBtw: true });
            }
          },
          (error: unknown) => {
            if (welcome.isCurrent() && !isAbortError(error)) {
              chatLog.addSystem(`welcome failed: ${formatTuiErrorMessage(error)}`);
              tui.requestRender();
            }
          },
        );
      } else {
        tui.requestRender(true);
      }
      const status = sessionInfo?.status;
      const runOutcome = inFlightRunId
        ? ({ state: "active", runId: inFlightRunId } as const)
        : status === "failed" || status === "timeout"
          ? ({
              state: "failed",
              errorMessage: sessionInfo?.lastRunError ?? `session run ${status}`,
            } as const)
          : status === "killed" || sessionInfo?.abortedLastRun === true
            ? ({ state: "interrupted" } as const)
            : ({ state: "completed" } as const);
      const activeRunIds = sessionInfo?.activeRunIds;
      return {
        loaded: true,
        runOutcome,
        ...(Array.isArray(activeRunIds) && activeRunIds.every((id) => typeof id === "string")
          ? { activeRunIds }
          : {}),
      };
    } catch (err) {
      if (!canApplySnapshot()) {
        return superseded();
      }
      if (isAbortError(err)) {
        chatLog.dismissPendingSystem(historyRetryNoticeId);
        return { loaded: false };
      }
      const retryAfterMs = canRecover() ? historyRetryAfterMs(err) : undefined;
      const message = `history failed: ${formatTuiErrorMessage(err)}`;
      if (retryAfterMs !== undefined) {
        scheduleRecovery(retryAfterMs);
        chatLog.addPendingSystem(historyRetryNoticeId, `${message} — retrying automatically`);
      } else {
        chatLog.dismissPendingSystem(historyRetryNoticeId);
        if (!state.historyLoaded) {
          onHistoryStateChange?.("unavailable");
        }
        chatLog.addSystem(message);
      }
      tui.requestRender(true);
      return retryAfterMs !== undefined ? { loaded: false, retrying: true } : { loaded: false };
    } finally {
      if (activeHistoryRead === signal) {
        activeHistoryRead = undefined;
      }
    }
  };

  const reopenHistory = () => retryOpeningHistory?.(false) ?? loadHistory();

  const setSession = async (rawKey: string, agentId?: string) => {
    const changed = applySessionSelection(resolveSessionSelection(rawKey, agentId));
    state.initialSessionApplied = true;
    const history = changed || !state.historyLoaded ? reopenHistory() : undefined;
    const selection = onSessionSelection?.(history);
    if (!history) {
      void rememberSessionKey?.(state.currentSessionKey);
    }
    await history;
    await selection;
  };

  const abortActive = async (params?: { wholeSession?: boolean }) => {
    const admission = submit.resolveTuiSessionActionAdmission(state);
    const liveAfterReset =
      !context.localMode && state.activeChatRunId && context.isReloadingReset?.();
    if (
      admission.status === "blocked" &&
      !(admission.reason === "session-loading" && liveAfterReset)
    ) {
      chatLog.addSystem(
        submit.tuiSessionActionBlockedMessage(
          admission,
          opts.local === true,
          state.currentSessionKey,
        ),
      );
      tui.requestRender();
      return;
    }
    if (
      opts.local === true &&
      state.activityStatus === "finishing context" &&
      !params?.wholeSession &&
      !submit.getPendingSubmitAcceptedRunId(state)
    ) {
      chatLog.addSystem("agent is finishing context; wait for it to finish before aborting");
      tui.requestRender();
      return;
    }
    const { selection, isCurrent: isCurrentAbort } = captureTuiSessionIncarnation(state);
    const pendingRunId = submit.getPendingSubmitAcceptedRunId(state);
    const pendingSubmissionId = state.pendingSubmit?.runId;
    const activeRunId = state.activeChatRunId;
    try {
      const target = {
        sessionKey: selection.sessionKey,
        ...(!parseAgentSessionKey(selection.sessionKey) ? { agentId: selection.agentId } : {}),
      };
      const turnRunId =
        !params?.wholeSession && !opts.local && activeRunId && context.isLocalRunId?.(activeRunId)
          ? activeRunId
          : null;
      const stopTarget = turnRunId ? { ...target, runId: turnRunId } : target;
      const result = await sendTuiStop(client, stopTarget, params?.wholeSession, pendingRunId);
      const history = result.aborted
        ? undefined
        : await client.loadHistory({ ...target, limit: 1 });
      const sessionInfo = asOptionalRecord(asOptionalRecord(history)?.sessionInfo);
      if (!isCurrentAbort()) {
        return;
      }
      if (!result.aborted && sessionInfo?.hasActiveRun !== false) {
        chatLog.addSystem(
          result.turnOnly ? TUI_TURN_ONLY_STOP : "run is still active; waiting for completion",
          { coalesceConsecutive: true },
        );
        tui.requestRender();
        return;
      }
      const clearIdleRun =
        !result.aborted &&
        state.activeChatRunId === activeRunId &&
        submit.getPendingSubmitAcceptedRunId(state) === pendingRunId &&
        state.pendingSubmit?.phase !== "sending";
      if (!result.aborted) {
        chatLog.addSystem("no active run", { coalesceConsecutive: true });
      }
      for (const runId of result.runIds ?? []) {
        const stillTracked =
          state.activeChatRunId === runId || submit.getPendingSubmitAcceptedRunId(state) === runId;
        if (runId !== activeRunId && !stillTracked) {
          dropPendingRun(runId);
        }
      }
      if (pendingRunId && (!turnRunId || turnRunId === pendingRunId || clearIdleRun)) {
        const pendingDraft = submit.getPendingSubmitDraft(state);
        if (submit.clearPendingSubmit(state, pendingRunId) && pendingDraft) {
          dropPendingRun(pendingRunId);
        }
      }
      if (clearIdleRun) {
        invalidateRunOwnership?.();
        state.activeChatRunId = null;
      }
      const hasNewerRun = state.activeChatRunId && state.activeChatRunId !== activeRunId;
      const hasNewerSubmission =
        state.pendingSubmit && state.pendingSubmit.runId !== pendingSubmissionId;
      const hasTerminalProjection = [activeRunId, pendingRunId, ...(result.runIds ?? [])].some(
        (runId) => {
          const run = runId ? state.sessionProjection?.runs[runId] : undefined;
          return run && run.status !== "streaming";
        },
      );
      if (
        !hasNewerRun &&
        !hasNewerSubmission &&
        !hasTerminalProjection &&
        (result.aborted || (!state.activeChatRunId && !submit.hasPendingSubmit(state)))
      ) {
        setActivityStatus(result.aborted ? "aborted" : "idle");
      }
      const note = await describeTuiStop(client, target, result, { ...params, local: opts.local });
      if (note && isCurrentAbort()) {
        chatLog.addSystem(note);
      }
    } catch (err) {
      if (!isCurrentAbort()) {
        return;
      }
      chatLog.addSystem(`abort failed: ${formatTuiErrorMessage(err)}`);
      setActivityStatus("abort failed");
    }
    tui.requestRender();
  };

  return {
    prefetchAgents,
    refreshAgents,
    applySessionSelection,
    refreshSessionInfo,
    applySessionEventRow,
    applySessionInfoFromPatch,
    applySessionMutationResult,
    loadHistory,
    reopenHistory,
    hasPendingHistory: () => activeHistoryRead === historyLoad.signal || Boolean(historyRecovery),
    pendingHistoryRecovery: () => historyRecovery,
    invalidateOpeningHistory: () => {
      if (!context.localMode && !state.historyLoaded) {
        const stale = openingSnapshot;
        openingSnapshot = new AbortController();
        stale.abort();
      }
    },
    cancelHistoryLoad,
    setSession,
    abortActive,
  };
}
