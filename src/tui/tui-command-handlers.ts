import { randomUUID } from "node:crypto";
import type { Component, OverlayHandle, SelectItem } from "@earendil-works/pi-tui";
import { GatewayClientRequestTimeoutError } from "../../packages/gateway-client/src/request-error.js";
import type { SessionsPatchResult } from "../../packages/gateway-protocol/src/index.js";
import { modelKey } from "../agents/model-ref-shared.js";
import { shouldForwardModelCommandToServer } from "../auto-reply/commands-registry.shared.js";
import { normalizeGroupActivation } from "../auto-reply/group-activation.js";
import { isAbortRequestText } from "../auto-reply/reply/abort-primitives.js";
import { parseSoftResetCommand } from "../auto-reply/reply/commands-reset-mode.js";
import {
  isSessionDefaultDirectiveValue,
  normalizeUsageDisplay,
  resolveResponseUsageMode,
} from "../auto-reply/thinking.shared.js";
import { isAbortError } from "../infra/abort-signal.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { normalizeTerminalChatSendAckStatus } from "../shared/chat-send-ack-status.js";
import { formatFastModeValue } from "../shared/fast-mode.js";
import { FilterableSelectList } from "./components/filterable-select-list.js";
import {
  createSearchableSelectList,
  createTuiSettingsList,
  modelSelectItems,
} from "./components/selectors.js";
import { filterableSelectListTheme } from "./theme/theme.js";
import type { TuiBackend } from "./tui-backend.js";
import type { CommandHandlerContext } from "./tui-command-context.js";
import {
  formatTuiLevelCommandUsage,
  isTuiBtwCommand,
  parseTuiCommandFast,
  resolveTuiCommandDescriptor,
  type TuiCommandHandlerName,
} from "./tui-command-rows.js";
import type { TuiEditorSubmit } from "./tui-editor-submit.js";
import { formatTuiErrorMessage } from "./tui-formatters.js";
import {
  toTuiChatAttachment,
  toTuiImageSource,
  type TuiPendingImageAttachment,
} from "./tui-image-attachments.js";
import { isSameTuiQueueScope, queueScopeKey } from "./tui-message-queue.js";
import {
  captureTuiSessionIncarnation,
  captureTuiSessionSelection,
  matchesTuiSessionSelection,
} from "./tui-session-events.js";
import {
  readTuiSessionProjectionScope,
  reduceTuiSessionProjection,
} from "./tui-session-projection.js";
import { formatStatusSummary } from "./tui-status-summary.js";
import {
  acceptPendingSubmit,
  beginPendingSubmit,
  clearPendingSubmit,
  hasPendingSubmit,
  resolveTuiChatSubmitAdmission,
  resolveTuiSessionActionAdmission,
  tuiSessionActionBlockedMessage,
  type TuiChatSubmitBlock,
  type TuiChatSubmitSnapshot,
} from "./tui-submit-state.js";
import type { GatewayStatusSummary, TuiHistoryLoadResult } from "./tui-types.js";

const TERMINAL_CHAT_SEND_FAILURE_MESSAGE = "Chat failed before the run started; try again.";

type TuiCommandsModule = typeof import("./commands.js");
let cachedCommandsModule: TuiCommandsModule | undefined;
let loadingCommandsModule: Promise<TuiCommandsModule> | undefined;

export function loadTuiCommandsModule(): Promise<TuiCommandsModule> {
  if (cachedCommandsModule) {
    return Promise.resolve(cachedCommandsModule);
  }
  loadingCommandsModule ??= import("./commands.js")
    .then((mod) => {
      cachedCommandsModule = mod;
      return mod;
    })
    .catch((error: unknown) => {
      loadingCommandsModule = undefined;
      throw error;
    });
  return loadingCommandsModule;
}

export function createCommandHandlers(context: CommandHandlerContext) {
  const {
    client,
    chatLog,
    tui,
    opts,
    state,
    deliverDefault,
    openOverlay,
    closeOverlay,
    refreshSessionInfo,
    loadHistory,
    setSession,
    refreshAgents,
    abortActive,
    setActivityStatus,
    onEmojiShortcodesChanged,
    applySessionInfoFromPatch,
    applySessionMutationResult,
    noteLocalRunId,
    noteLocalBtwRunId,
    forgetLocalRunId,
    forgetLocalBtwRunId,
    consumeCompletedRunForPendingSend,
    isRunObserved,
    flushPendingHistoryRefreshIfIdle,
    runAuthFlow,
    requestExit,
  } = context;
  type SessionTransition = Parameters<typeof resolveTuiChatSubmitAdmission>[0]["transition"];
  let activeTransition: SessionTransition["active"] = null;
  const boundaries = new Map<string, Omit<SessionTransition, "active">>();
  const currentBoundary = () =>
    boundaries.get(queueScopeKey(captureTuiSessionSelection(state))) ?? {
      epoch: 0,
      boundary: null,
    };
  type PickerRequest = { overlay?: OverlayHandle; refreshModels?: TuiBackend["onModelsChanged"] };
  let pickerRequest: PickerRequest | null = null;
  client.onModelsChanged = (scope) => pickerRequest?.refreshModels?.(scope);

  const captureMessageAdmission = (): TuiChatSubmitSnapshot => ({
    historyLoaded: state.historyLoaded,
    sessionTransition: activeTransition,
    sessionTransitionEpoch: currentBoundary().epoch,
    sessionGenerationSignal: state.sessionGenerationSignal,
  });

  const resolveMessageAdmission = (message: string, snapshot?: TuiChatSubmitSnapshot) =>
    resolveTuiChatSubmitAdmission({
      isConnected: state.isConnected,
      historyLoaded: state.historyLoaded,
      activeChatRunId: state.activeChatRunId,
      pendingSubmit: state.pendingSubmit,
      message,
      transition: { active: activeTransition, ...currentBoundary() },
      snapshot,
      allowDuringPending: isTuiBtwCommand(message),
    });

  const reportBlockedMessageSubmit = (admission: TuiChatSubmitBlock) => {
    switch (admission.reason) {
      case "pending":
        chatLog.addSystem("agent is busy — press Esc to abort before sending a new message", {
          coalesceConsecutive: true,
        });
        break;
      case "session-transition":
        chatLog.addSystem(`session change in progress; wait for /${admission.command} to finish`);
        break;
      default:
        chatLog.addSystem(
          tuiSessionActionBlockedMessage(admission, opts.local === true, state.currentSessionKey),
        );
        if (admission.reason === "disconnected") {
          setActivityStatus("disconnected");
        }
    }
    tui.requestRender();
  };

  const admitSessionAction = () => {
    const admission = resolveTuiSessionActionAdmission(state);
    if (admission.status === "blocked") {
      reportBlockedMessageSubmit(admission);
      return false;
    }
    return true;
  };

  const addUnsupportedLocalCommand = (name: string) => {
    chatLog.addSystem(`/${name} is not available in local embedded mode; message not sent`);
  };

  const resetNoticeId = randomUUID();
  const showSessionReset = () =>
    chatLog.addPendingSystem(resetNoticeId, `session ${state.currentSessionKey} reset`);

  const autoMessage = opts.message?.trim();
  const launchStop = isAbortRequestText(autoMessage);
  const stopNotice = "initial /stop not issued — type /stop in the intended chat to stop it";
  type SessionSelection = ReturnType<typeof captureTuiSessionIncarnation>["selection"];
  type PendingLaunch = { target: SessionSelection; noticeId?: string; lifetime?: AbortSignal };
  let pendingLaunch: PendingLaunch | undefined;

  const syncLaunchRetryNotice = (alias?: SessionSelection) => {
    if (!pendingLaunch) {
      return;
    }
    if (alias && isSameTuiQueueScope(alias, pendingLaunch.target)) {
      pendingLaunch.target = captureTuiSessionSelection(state);
      pendingLaunch.lifetime = state.sessionGenerationSignal;
    }
    const { target } = pendingLaunch;
    const current = matchesTuiSessionSelection(state, target);
    if (current) {
      pendingLaunch.lifetime ??= state.sessionGenerationSignal;
    }
    if (!current || (state.sessionGeneration ?? 0) > 0) {
      state.autoMessageSent = true;
      pendingLaunch.noticeId ??= randomUUID();
    }
    const { noticeId } = pendingLaunch;
    if (!noticeId) {
      return;
    }
    if (!current) {
      chatLog.dismissPendingSystem(noticeId);
      return;
    }
    if (pendingLaunch.lifetime && pendingLaunch.lifetime !== state.sessionGenerationSignal) {
      chatLog.dismissPendingSystem(noticeId);
      pendingLaunch = undefined;
      if (!state.historyLoaded) {
        chatLog.addSystem(launchStop ? stopNotice : "initial message not sent — session changed");
      }
      return;
    }
    if (state.historyLoaded && launchStop) {
      chatLog.dismissPendingSystem(noticeId);
      chatLog.addSystem(stopNotice);
      pendingLaunch = undefined;
      return;
    }
    chatLog.addPendingSystem(
      noticeId,
      launchStop
        ? stopNotice
        : "initial message not sent — retry it after the session is ready (↑ to recall)",
    );
  };

  const prepareInitialMessage = (options?: {
    target?: SessionSelection;
    withheldReason?: string;
  }) => {
    if (!autoMessage || state.autoMessageSent || pendingLaunch) {
      return;
    }
    if (options?.withheldReason) {
      state.autoMessageSent = true;
      if (launchStop) {
        pendingLaunch = { target: captureTuiSessionSelection(state), noticeId: randomUUID() };
        syncLaunchRetryNotice();
        return;
      }
      context.returnTextToEditor(
        autoMessage,
        `message not sent — ${options.withheldReason}; it's in this chat's input box`,
      );
      return;
    }
    pendingLaunch = { target: options?.target ?? captureTuiSessionSelection(state) };
    syncLaunchRetryNotice();
  };

  let launchAfterTransition: (() => Promise<void>) | undefined;
  const sendInitialMessage = async (options?: { history?: Promise<TuiHistoryLoadResult> }) => {
    if (!autoMessage || state.autoMessageSent || !state.isConnected) {
      return;
    }
    state.autoMessageSent = true;
    pendingLaunch ??= { target: captureTuiSessionSelection(state) };
    const attempt = pendingLaunch;
    const send = async () => {
      const unavailable = options?.history && !(await options.history).loaded;
      if (attempt.noticeId) {
        return;
      }
      if (
        unavailable ||
        !matchesTuiSessionSelection(state, attempt.target) ||
        resolveMessageAdmission(autoMessage).status === "blocked"
      ) {
        attempt.noticeId = randomUUID();
        syncLaunchRetryNotice();
      } else {
        pendingLaunch = undefined;
        await sendMessage(autoMessage, opts.initialMessageTimeoutMs, undefined, []);
      }
      tui.requestRender();
    };
    if (activeTransition) {
      launchAfterTransition = send;
    } else {
      await send();
    }
  };

  const setAgent = async (id: string) => {
    const agentId = normalizeAgentId(id);
    const isListed = () => state.agents.some((agent) => agent.id === agentId);
    // The list may predate an agent that was just added, so reload it before refusing.
    if (!isListed()) {
      if (!(await refreshAgents())) {
        return;
      }
      if (!isListed()) {
        chatLog.addSystem(`unknown agent "${id}"; use /agents to choose one`);
        return;
      }
    }
    await setSession("", agentId);
    chatLog.addSystem(`agent set to ${state.currentAgentId}; use /openclaw to return`);
  };

  const beginPickerRequest = (): PickerRequest => {
    if (pickerRequest?.overlay) {
      closeOverlayAndRender(pickerRequest.overlay);
    }
    return (pickerRequest = {});
  };

  const closeOverlayAndRender = (handle: OverlayHandle) => {
    if (pickerRequest?.overlay !== handle) {
      return;
    }
    pickerRequest = null;
    closeOverlay(handle);
    tui.requestRender();
  };

  const hasTrackedAbortTarget = () => Boolean(state.activeChatRunId || hasPendingSubmit(state));

  const reportCurrentSessionError = (isCurrent: () => boolean, action: string, error: unknown) => {
    if (isCurrent()) {
      if (
        error instanceof GatewayClientRequestTimeoutError &&
        error.method === "sessions.patch" &&
        error.requestSent
      ) {
        chatLog.addSystem(
          `${action}: Timed out waiting for the Gateway. The change may still be saved.`,
        );
        return;
      }
      chatLog.addSystem(`${action} failed: ${formatTuiErrorMessage(error)}`);
    }
  };

  const sessionAgent = ({ sessionKey, agentId }: SessionSelection) =>
    parseAgentSessionKey(sessionKey) ? undefined : { agentId };

  const runSessionAction = async <T>(
    action: string,
    request: (selection: SessionSelection) => Promise<T>,
    apply: (result: T, isCurrent: () => boolean) => void | Promise<void>,
  ) => {
    if (!admitSessionAction()) {
      return;
    }
    const { selection, isCurrent } = captureTuiSessionIncarnation(state);
    try {
      const result = await request(selection);
      if (isCurrent()) {
        await apply(result, isCurrent);
      }
    } catch (err) {
      reportCurrentSessionError(isCurrent, action, err);
    }
  };

  const applySessionSetting = (
    patch: Omit<Parameters<TuiBackend["patchSession"]>[0], "key" | "agentId">,
    success: string | ((result: SessionsPatchResult) => string),
    action: string,
    after: () => void | Promise<void> = refreshSessionInfo,
  ) =>
    runSessionAction(
      action,
      (selection) =>
        client.patchSession({ key: selection.sessionKey, ...sessionAgent(selection), ...patch }),
      (result) => {
        chatLog.addSystem(typeof success === "function" ? success(result) : success);
        applySessionInfoFromPatch(result);
        return after();
      },
    );

  const beginSelector = (awaitingStartup = false) => {
    const request = beginPickerRequest();
    const { selection, isCurrent } = captureTuiSessionIncarnation(
      state,
      awaitingStartup ? (current, opened) => current.currentAgentId === opened.agentId : undefined,
    );
    return {
      request,
      selection,
      isCurrent,
      ownsPicker: () => request === pickerRequest && isCurrent(),
    };
  };

  const openSelector = (
    selector: { onSelect?: (item: SelectItem) => void; onCancel?: () => void },
    onSelect: (value: string) => Promise<void>,
    { request, isCurrent }: ReturnType<typeof beginSelector>,
  ) => {
    selector.onSelect = (item) => {
      if (pickerRequest !== request) {
        return;
      }
      closeOverlayAndRender(overlayHandle);
      void (async () => {
        try {
          if (isCurrent()) {
            await onSelect(item.value);
          }
        } catch (err) {
          reportCurrentSessionError(isCurrent, "selection", err);
        }
        tui.requestRender();
      })();
    };
    selector.onCancel = () => closeOverlayAndRender(overlayHandle);
    const overlayHandle = (request.overlay = openOverlay(selector as Component));
    tui.requestRender();
  };

  const openModelSelector = () => {
    const picker = beginSelector();
    const { selection, ownsPicker } = picker;
    let models = client.getKnownModels?.(selection) ?? [];
    const selector = createSearchableSelectList([], 9);
    const update = (next: typeof models, emptyMessage = "No models available") => {
      if (!ownsPicker()) {
        return;
      }
      models = next;
      const { modelProvider, model } = state.sessionInfo;
      const currentRef = modelProvider && model ? modelKey(modelProvider, model) : undefined;
      selector.setItems(modelSelectItems(models, currentRef), emptyMessage, currentRef);
      tui.requestRender();
    };
    picker.request.refreshModels = (scope) => {
      if (
        scope.agentId === selection.agentId &&
        (!scope.sessionKey || scope.sessionKey === selection.sessionKey)
      ) {
        const known = client.getKnownModels?.(selection);
        update(known ?? [], known ? "No models available" : "Checking models...");
      }
    };
    update(models, "Checking models...");
    openSelector(
      selector,
      async (value) => {
        const model = models.find((entry) => modelKey(entry.provider, entry.id) === value);
        if (!model) {
          return;
        }
        if (model.available === false) {
          const guidance =
            model.unavailableReason === "cooldown"
              ? "Wait and retry, or choose another model."
              : "Run openclaw models auth login or choose another model.";
          chatLog.addSystem(
            `model unavailable: ${model.unavailableReason ?? "unavailable"}. ${guidance}`,
          );
          return;
        }
        await applySessionSetting({ model: value }, `model set to ${value}`, "model set");
      },
      picker,
    );
    void client
      .listModels(selection)
      .then(client.getKnownModels ? undefined : update, (err: unknown) => {
        if (ownsPicker()) {
          const message = `model list failed: ${formatTuiErrorMessage(err)}`;
          chatLog.addSystem(message);
          update(models, message);
        }
      });
  };

  const openAgentSelector = async () => {
    const picker = beginSelector();
    const selector = createSearchableSelectList([], 9);
    selector.setItems([], "Loading agents...");
    openSelector(selector, setAgent, picker);
    if ((await refreshAgents(picker.ownsPicker)) && picker.ownsPicker()) {
      const selectableAgents = state.agents.filter((agent) => agent.kind !== "system");
      if (selectableAgents.length > 0) {
        const items = selectableAgents.map((agent) => ({
          value: agent.id,
          label: agent.name ? `${agent.id} (${agent.name})` : agent.id,
          description: agent.id === state.agentDefaultId ? "default" : "",
        }));
        selector.setItems(items);
        tui.requestRender();
        return;
      }
      chatLog.addSystem("no agents found");
    }
    selector.onCancel?.();
  };

  const openSessionSelector = async () => {
    const awaitingStartup =
      state.currentSessionId === null && !state.isConnected && !state.historyLoaded;
    const picker = beginSelector(awaitingStartup);
    const selector = new FilterableSelectList(9, filterableSelectListTheme);
    openSelector(selector, setSession, picker);
    try {
      const { buildSessionChoices, loadRecentSessions } = await import("./tui-session-picker.js");
      const sessions = await loadRecentSessions(client, { agentId: picker.selection.agentId });
      if (picker.ownsPicker()) {
        selector.setItems(buildSessionChoices(sessions));
        tui.requestRender();
        return;
      }
    } catch (err) {
      reportCurrentSessionError(picker.ownsPicker, "sessions list", err);
    }
    selector.onCancel?.();
  };

  const openSettings = () => {
    const request = beginPickerRequest();
    const settings = createTuiSettingsList(
      state,
      (id, value) => {
        if (id === "tools") {
          state.toolsExpanded = value === "expanded";
          chatLog.setToolsExpanded(state.toolsExpanded);
        }
        if (id === "thinking") {
          state.showThinking = value === "on";
          void loadHistory("toggle-thinking");
        }
        if (id === "emoji") {
          state.emojiShortcodesEnabled = value === "on";
          onEmojiShortcodesChanged?.();
        }
        if (id === "busyEnter" && (value === "auto" || value === "steer" || value === "queue")) {
          state.busyEnterMode = value;
        }
        tui.requestRender();
      },
      () => closeOverlayAndRender(overlayHandle),
    );
    const overlayHandle = (request.overlay = openOverlay(settings));
    tui.requestRender();
  };

  const settingCommand =
    (
      command: string,
      field: "verboseLevel" | "traceLevel" | "reasoningLevel" | "elevatedLevel" | "groupActivation",
      usage: string,
      normalize: (args: string) => string | null | undefined = (args) => args,
      after?: (value: string) => void | Promise<void>,
    ) =>
    async (args: string) => {
      const value = normalize(args);
      if (!value) {
        chatLog.addSystem(`usage: ${usage}`);
        return;
      }
      await applySessionSetting(
        { [field]: value },
        `${command} set to ${value}`,
        command,
        after ? () => after(value) : undefined,
      );
    };

  const changeSession = async (command: "new" | "reset") => {
    if (!admitSessionAction()) {
      return;
    }
    if (hasTrackedAbortTarget() || state.activityStatus === "finishing context") {
      chatLog.addSystem(`abort the current run before /${command}`);
      tui.requestRender();
      return;
    }
    let incarnation = captureTuiSessionIncarnation(state);
    const { selection, sessionId } = incarnation;
    activeTransition = command;
    const boundary = { boundary: command, epoch: currentBoundary().epoch + 1 };
    boundaries.set(queueScopeKey(selection), boundary);
    let settleDraft: ((createdKey?: string) => void) | undefined;
    try {
      if (command === "new") {
        settleDraft = context.beginNewSessionDraft?.();
        const result = await client.createSession(
          {
            key: `tui-${randomUUID()}`,
            agentId: selection.agentId,
            ...(sessionId ? { parentSessionKey: selection.sessionKey, succeedsParent: true } : {}),
          },
          selection,
        );
        if (!incarnation.isCurrent()) {
          return;
        }
        if (!result.key) {
          throw new Error("sessions.create returned no session key");
        }
        settleDraft?.(result.key);
        settleDraft = undefined;
        const adoption = setSession(result.key);
        incarnation = captureTuiSessionIncarnation(state);
        await adoption;
        if (incarnation.isCurrent()) {
          chatLog.addSystem(`new session: ${result.key}`);
        }
      } else {
        const result = await client.resetSession(
          selection.sessionKey,
          "reset",
          sessionAgent(selection),
        );
        if (!incarnation.isCurrent()) {
          return;
        }
        state.sessionInfo.inputTokens = null;
        state.sessionInfo.outputTokens = null;
        state.sessionInfo.totalTokens = null;
        context.pauseMessageQueue?.();
        tui.requestRender();
        if (applySessionMutationResult(result, selection)) {
          incarnation = captureTuiSessionIncarnation(state);
          await refreshSessionInfo();
        } else {
          await loadHistory("reset");
        }
        if (incarnation.isCurrent()) {
          showSessionReset();
        }
      }
    } catch (err) {
      if (incarnation.isCurrent()) {
        const failure = command === "new" ? "new session failed" : "reset failed";
        chatLog.addSystem(
          isAbortError(err) ? "new session canceled" : `${failure}: ${formatTuiErrorMessage(err)}`,
        );
      }
    } finally {
      settleDraft?.();
      activeTransition = null;
      boundary.epoch += 1;
      const launch = launchAfterTransition;
      launchAfterTransition = undefined;
      await launch?.();
    }
  };

  const selectionCommand =
    (open: () => Promise<void>, set: (value: string) => Promise<void>) => async (args: string) => {
      await (args ? set(args) : open());
    };

  type ForwardCommand = () => Promise<void>;
  type CommandHandler = (args: string, send: ForwardCommand, raw: string) => void | Promise<void>;
  const commandHandlers = {
    help: async () => {
      const { helpText } = cachedCommandsModule ?? (await loadTuiCommandsModule());
      chatLog.addSystem(
        helpText({
          local: opts.local,
          provider: state.sessionInfo.modelProvider,
          model: state.sessionInfo.model,
          agentRuntime: state.sessionInfo.agentRuntime?.id,
          thinkingLevels: state.sessionInfo.thinkingLevels,
        }),
      );
    },
    attach: async (args) => {
      const rawPath = args.trim();
      if (!rawPath) {
        chatLog.addSystem("usage: /attach <image-path>");
        return;
      }
      if (!context.attachImageFromPath) {
        chatLog.addSystem("image attachments are not available in this session");
        return;
      }
      await context.attachImageFromPath(rawPath);
    },
    "browser-setup": async (args) => {
      if (!context.localCli) {
        chatLog.addSystem("browser setup: local CLI runner unavailable; message not sent");
        return;
      }
      const { runTuiBrowserSetup } = await import("./tui-browser-setup.js");
      await runTuiBrowserSetup({
        args,
        localCli: context.localCli,
        report: (line) => {
          chatLog.addSystem(line);
          tui.requestRender();
        },
      });
    },
    auth: async (args) => {
      if (!runAuthFlow) {
        chatLog.addSystem("auth login is only available in local embedded mode");
        return;
      }
      if (hasTrackedAbortTarget()) {
        chatLog.addSystem("abort the current run before /auth");
        return;
      }
      const provider = args.trim() || state.sessionInfo.modelProvider || undefined;
      const suffix = provider ? ` for ${provider}` : "";
      chatLog.addSystem(`opening auth flow${suffix}; TUI will resume when it exits`);
      tui.requestRender();
      setActivityStatus("auth");
      try {
        const result = await runAuthFlow({ provider });
        await refreshSessionInfo();
        if (result === undefined || (result.exitCode === 0 && !result.signal)) {
          chatLog.addSystem(`auth flow finished${suffix}`);
          setActivityStatus("idle");
        } else {
          const failureSuffix = result.signal
            ? ` (signal ${result.signal})`
            : typeof result.exitCode === "number"
              ? ` (exit ${String(result.exitCode)})`
              : "";
          chatLog.addSystem(
            `auth flow failed${failureSuffix} — command argv: ${result.commandArgv}; retry provider login in a regular terminal to see its output`,
          );
          setActivityStatus("error");
        }
      } catch (err) {
        chatLog.addSystem(`auth flow failed: ${formatTuiErrorMessage(err)}`);
        setActivityStatus("error");
      }
    },
    "gateway-status": async () => {
      try {
        const status = await client.getGatewayStatus();
        if (typeof status === "string") {
          chatLog.addSystem(status);
          return;
        }
        if (status && typeof status === "object") {
          const lines = formatStatusSummary(status as GatewayStatusSummary);
          for (const line of lines) {
            chatLog.addSystem(line);
          }
          return;
        }
        chatLog.addSystem("status: unknown response");
      } catch (err) {
        chatLog.addSystem(`status failed: ${formatTuiErrorMessage(err)}`);
      }
    },
    agent: selectionCommand(openAgentSelector, setAgent),
    agents: openAgentSelector,
    context: async (args, sendCommand) => {
      if (opts.local) {
        addUnsupportedLocalCommand("context");
      } else if (!args) {
        const picker = beginSelector();
        const items = [
          ["list", "Short context breakdown"] as const,
          ["detail", "Per-file, per-tool, per-skill, and system prompt size"] as const,
          ["json", "Machine-readable context report"] as const,
        ].map(([value, description]) => ({ value, label: value, description }));
        const selector = createSearchableSelectList(items, 9);
        openSelector(
          selector,
          (value) => sendMessage(`/context ${value}`, opts.timeoutMs, undefined, []),
          picker,
        );
      } else {
        await sendCommand();
      }
    },
    goal: (_args, sendCommand, raw) => {
      const runGoal = opts.local && client.runGoalCommand?.bind(client);
      if (!runGoal) {
        return sendCommand();
      }
      return runSessionAction(
        "goal",
        (selection) => runGoal({ ...selection, command: raw }),
        async (result, isCurrent) => {
          chatLog.addSystem(result.text);
          await refreshSessionInfo();
          if (result.continuationPrompt && isCurrent()) {
            await sendMessage(result.continuationPrompt, opts.timeoutMs, undefined, []);
          }
        },
      );
    },
    btw: (args, sendCommand) =>
      args ? sendCommand() : chatLog.addSystem("Usage: /btw <side question>"),
    queue: (_args, sendCommand) => sendCommand(),
    followup: (_args, sendCommand) => sendCommand(),
    openclaw: (args) => {
      chatLog.addSystem(
        args ? `returning to OpenClaw with request: ${args}` : "returning to OpenClaw",
      );
      requestExit({
        exitReason: "return-to-system-agent",
        ...(args ? { systemAgentMessage: args } : {}),
      });
    },
    session: selectionCommand(openSessionSelector, setSession),
    sessions: openSessionSelector,
    model: async (args, sendCommand) => {
      if (shouldForwardModelCommandToServer(args)) {
        await sendCommand();
      } else if (!args) {
        openModelSelector();
      } else {
        await applySessionSetting(
          { model: args },
          (result) => {
            const resolvedModel = result.resolved?.model;
            const resolvedProvider = result.resolved?.modelProvider;
            const resolvedModelRef = resolvedModel
              ? resolvedProvider
                ? modelKey(resolvedProvider, resolvedModel)
                : resolvedModel
              : args;
            return `model set to ${resolvedModelRef}`;
          },
          "model set",
        );
      }
    },
    models: openModelSelector,
    think: async (args) => {
      const { thinkingLevels, modelProvider, model, agentRuntime } = state.sessionInfo;
      const levels = thinkingLevels?.length
        ? thinkingLevels
        : (await import("../auto-reply/thinking.js")).listThinkingLevelOptions(
            modelProvider,
            model,
            undefined,
            agentRuntime?.id,
          );
      if (!args) {
        chatLog.addSystem(`usage: /think <${levels.map(({ label }) => label).join("|")}|default>`);
        return;
      }
      const normalized = args.toLowerCase();
      const thinkingLevel = isSessionDefaultDirectiveValue(args)
        ? null
        : (levels.find(({ id }) => id.toLowerCase() === normalized)?.id ??
          levels.find(({ label }) => label.toLowerCase() === normalized)?.id ??
          args);
      await applySessionSetting({ thinkingLevel }, `thinking set to ${args}`, "think");
    },
    verbose: settingCommand(
      "verbose",
      "verboseLevel",
      formatTuiLevelCommandUsage("verbose"),
      undefined,
      async (value) => {
        if (value === "off") {
          chatLog.clearTools();
          await refreshSessionInfo();
        } else {
          await loadHistory();
        }
      },
    ),
    trace: settingCommand("trace", "traceLevel", "/trace <on|off>"),
    fast: async (args) => {
      if (!args || args === "status") {
        chatLog.addSystem(`fast mode: ${formatFastModeValue(state.sessionInfo.fastMode)}`);
        return;
      }
      const reset = isSessionDefaultDirectiveValue(args);
      if (!reset && !["auto", "on", "off"].includes(args)) {
        chatLog.addSystem("usage: /fast <status|auto|on|off|default>");
        return;
      }
      const fastMode = reset ? null : args === "auto" ? args : args === "on";
      await applySessionSetting({ fastMode }, `fast mode set to ${args}`, "fast");
    },
    reasoning: settingCommand(
      "reasoning",
      "reasoningLevel",
      formatTuiLevelCommandUsage("reasoning"),
    ),
    usage: async (args, sendCommand) => {
      if (args.toLowerCase() === "cost") {
        if (!opts.local) {
          return sendCommand();
        }
        const runUsageCost = client.runUsageCostCommand?.bind(client);
        if (!runUsageCost) {
          addUnsupportedLocalCommand("usage cost");
          return;
        }
        return runSessionAction("usage cost", runUsageCost, (result) => {
          chatLog.addSystem(result.text);
        });
      }
      if (isSessionDefaultDirectiveValue(args)) {
        await applySessionSetting(
          { responseUsage: null },
          "usage footer: reset to default",
          "usage",
          async () => {
            delete state.sessionInfo.responseUsage;
            delete state.sessionInfo.effectiveResponseUsage;
            await refreshSessionInfo();
          },
        );
        return;
      }
      const normalized = normalizeUsageDisplay(args);
      if (args && !normalized) {
        chatLog.addSystem("usage: /usage <off|tokens|full|cost|reset>");
        return;
      }
      const current =
        state.sessionInfo.effectiveResponseUsage ??
        resolveResponseUsageMode(state.sessionInfo.responseUsage);
      const next =
        normalized ?? (current === "off" ? "tokens" : current === "tokens" ? "full" : "off");
      await applySessionSetting({ responseUsage: next }, `usage footer: ${next}`, "usage");
    },
    elevated: settingCommand("elevated", "elevatedLevel", "/elevated <on|off|ask|full>", (args) =>
      ["on", "off", "ask", "full"].includes(args) ? args : undefined,
    ),
    activation: settingCommand(
      "activation",
      "groupActivation",
      "/activation <mention|always>",
      normalizeGroupActivation,
    ),
    new: () => changeSession("new"),
    reset: async (args, sendCommand) => {
      if (!parseSoftResetCommand(`/reset ${args}`).matched) {
        await changeSession("reset");
      } else if (opts.local) {
        addUnsupportedLocalCommand("reset soft");
      } else {
        await sendCommand();
      }
    },
    abort: async () => {
      context.localCli?.cancel();
      await abortActive();
    },
    stop: async () => {
      context.localCli?.cancel();
      clearQueue();
      await abortActive({ wholeSession: true });
    },
    settings: openSettings,
    question: async () => {
      if (context.reopenQuestion) {
        await context.reopenQuestion();
      } else {
        chatLog.addSystem("no pending question");
      }
    },
    exit: () => requestExit(),
  } satisfies Record<TuiCommandHandlerName, CommandHandler>;

  const handleCommand = async (raw: string, input?: TuiEditorSubmit) => {
    let parsed: { name: string; args: string };
    if (cachedCommandsModule) {
      parsed = cachedCommandsModule.parseCommand(raw);
    } else {
      const fast = parseTuiCommandFast(raw);
      parsed = fast.definite ? fast : (await loadTuiCommandsModule()).parseCommand(raw);
    }
    const { name, args } = parsed;
    if (!name) {
      return;
    }
    const descriptor = resolveTuiCommandDescriptor(name);
    const command = activeTransition;
    const commandName = descriptor?.name ?? "";
    const chatDraft =
      !descriptor || (args && (commandName === "btw" || commandName === "followup"));
    if (command && !chatDraft && !["exit", "stop", "abort"].includes(commandName)) {
      reportBlockedMessageSubmit({ status: "blocked", reason: "session-transition", command });
      return;
    }
    const sendCommand = () =>
      sendMessage(
        raw,
        opts.timeoutMs,
        input,
        descriptor && commandName !== "followup" ? [] : input?.attachments,
      );
    if (descriptor?.handler) {
      await commandHandlers[descriptor.name as TuiCommandHandlerName](args, sendCommand, raw);
    } else if (
      opts.local &&
      (await import("../auto-reply/commands-registry.js")).resolveTextCommand(raw) !== null
    ) {
      addUnsupportedLocalCommand(name);
    } else {
      await sendCommand();
    }
    tui.requestRender();
  };

  const unconfirmedSends = new Set<SessionSelection>();
  const clearQueue = () => {
    const selection = captureTuiSessionSelection(state);
    for (const send of unconfirmedSends) {
      if (isSameTuiQueueScope(send, selection)) {
        unconfirmedSends.delete(send);
      }
    }
    context.clearMessageQueue?.();
  };

  const sendMessage = async (
    text: string,
    timeoutMs = opts.timeoutMs,
    input?: TuiEditorSubmit,
    explicitAttachments?: readonly TuiPendingImageAttachment[],
  ) => {
    if (isAbortRequestText(text) && context.cancelQueuedStartupSubmit?.()) {
      tui.requestRender();
      return;
    }
    const admission = resolveMessageAdmission(text, input?.snapshot);
    if (admission.status === "blocked") {
      input?.restoreDraft?.();
      reportBlockedMessageSubmit(admission);
      return;
    }
    const isBtw = isTuiBtwCommand(text);
    const forgetRunId = isBtw ? forgetLocalBtwRunId : forgetLocalRunId;
    if (isAbortRequestText(text)) {
      clearQueue();
      await abortActive({ wholeSession: true });
      return;
    }
    const chosenAttachments = explicitAttachments ?? input?.attachments;
    const pendingAttachments =
      chosenAttachments !== undefined
        ? [...chosenAttachments]
        : isBtw
          ? []
          : (context.takePendingAttachments?.() ?? []);
    const chatAttachments = pendingAttachments.map(toTuiChatAttachment);
    const pendingImageSources = pendingAttachments.map(toTuiImageSource);
    const runId = randomUUID();
    const {
      selection: sendSelection,
      sessionId: sendSessionId,
      isCurrent: isCurrentSendViewport,
    } = captureTuiSessionIncarnation(state);
    const sendScope = readTuiSessionProjectionScope(state);
    if (!isBtw) {
      unconfirmedSends.add(sendSelection);
    }
    const generation = state.sessionGenerationSignal;
    let returnedToQueue = false;
    const holdQueueAfterFailedSend = () => {
      if (unconfirmedSends.delete(sendSelection)) {
        returnedToQueue = input?.restoreFailedSend !== undefined;
        input?.restoreFailedSend?.();
        context.pauseMessageQueue?.(sendSelection);
      }
    };
    const dropFailedSend = (failedRunId: string) => {
      reduceTuiSessionProjection(state, {
        type: "sendFailed",
        runId: failedRunId,
        scope: sendScope,
      });
      chatLog.dropPendingUser(failedRunId);
    };
    let sendFailed = true;
    try {
      if (!isBtw) {
        if (opts.local === true && state.activeChatRunId) {
          chatLog.reserveAssistantSlot(state.activeChatRunId);
        }
        if (pendingImageSources.length > 0) {
          chatLog.addPendingUser(runId, text, { images: pendingImageSources });
        } else {
          chatLog.addPendingUser(runId, text);
        }
        const pendingContent: Array<Record<string, unknown>> = [];
        if (text) {
          pendingContent.push({ type: "text", text });
        }
        for (const image of pendingAttachments) {
          pendingContent.push({
            type: "image",
            data: image.content,
            mimeType: image.mimeType,
          });
        }
        reduceTuiSessionProjection(state, {
          type: "sendPending",
          message: {
            role: "user",
            content: pendingContent.length > 0 ? pendingContent : [{ type: "text", text }],
            __openclaw: { idempotencyKey: `${runId}:user` },
          },
          runId,
          scope: sendScope,
        });
        beginPendingSubmit(state, runId, text);
        noteLocalRunId?.(runId);
        setActivityStatus("sending");
      } else {
        noteLocalBtwRunId?.(runId);
      }
      tui.requestRender();
      const sendResult = await client.sendChat({
        signal: generation,
        sessionKey: sendSelection.sessionKey,
        ...sessionAgent(sendSelection),
        sessionId: sendSessionId,
        message: text,
        ...(chatAttachments.length > 0 ? { attachments: chatAttachments } : {}),
        thinking: opts.thinking,
        deliver: deliverDefault,
        ...(input?.queueMode ? { queueMode: input.queueMode } : {}),
        timeoutMs,
        runId,
      });
      const acceptedRunId = sendResult.runId || runId;
      const rekeyed = acceptedRunId !== runId;
      const terminalAckStatus = normalizeTerminalChatSendAckStatus(sendResult.status);
      const terminalAck = terminalAckStatus !== undefined;
      sendFailed = terminalAck && terminalAckStatus !== "ok";
      if (
        pendingLaunch?.noticeId &&
        !sendFailed &&
        text.trim() === autoMessage &&
        isSameTuiQueueScope(pendingLaunch.target, sendSelection)
      ) {
        chatLog.dismissPendingSystem(pendingLaunch.noticeId);
        pendingLaunch = undefined;
        tui.requestRender();
      }
      const current = isCurrentSendViewport();
      if (sendFailed) {
        holdQueueAfterFailedSend();
      }
      unconfirmedSends.delete(sendSelection);
      if (!current || (isBtw && terminalAck)) {
        forgetRunId?.(runId);
        if (rekeyed) {
          forgetRunId?.(acceptedRunId);
        }
        if (!isBtw) {
          clearPendingSubmit(state, runId);
          clearPendingSubmit(state, acceptedRunId);
          consumeCompletedRunForPendingSend?.(acceptedRunId);
        } else if (current) {
          if (sendFailed) {
            chatLog.addSystem(`btw failed: ${TERMINAL_CHAT_SEND_FAILURE_MESSAGE}`);
          }
          tui.requestRender();
        }
        return;
      }
      if (isBtw) {
        if (rekeyed) {
          noteLocalBtwRunId?.(acceptedRunId, runId);
        }
        return;
      }
      if (
        opts.local &&
        sendResult.status === "queued" &&
        (await import("../auto-reply/commands-registry.js")).resolveTextCommand(text)?.command
          .key === "followup"
      ) {
        chatLog.addSystem(
          "Your message is queued for a new turn after the current turn finishes. It hasn’t changed the work already in progress.",
        );
      }
      const acknowledgedProjection = reduceTuiSessionProjection(state, {
        type: "sendAcknowledged",
        runId: acceptedRunId,
        previousRunId: runId,
        scope: sendScope,
      });
      const acceptedRunAlreadyCompleted =
        rekeyed && !terminalAck && (consumeCompletedRunForPendingSend?.(acceptedRunId) ?? false);
      acceptPendingSubmit({
        state,
        provisionalRunId: runId,
        acceptedRunId,
        preserveDraft: !(isRunObserved?.(acceptedRunId) || terminalAck),
      });
      if (rekeyed) {
        forgetLocalRunId?.(runId);
        if (!acceptedRunAlreadyCompleted && !terminalAck) {
          noteLocalRunId?.(acceptedRunId);
        }
        if (
          acknowledgedProjection.entries.some(
            (entry) => entry.pending && entry.pendingRunId === acceptedRunId,
          )
        ) {
          chatLog.rekeyPendingUser(runId, acceptedRunId);
        } else {
          chatLog.dropPendingUser(runId);
        }
      }
      if (terminalAck) {
        clearPendingSubmit(state, acceptedRunId);
        forgetLocalRunId?.(acceptedRunId);
        if (sendFailed) {
          dropFailedSend(acceptedRunId);
        }
        if (state.activeChatRunId === acceptedRunId) {
          state.activeChatRunId = null;
        }
        await loadHistory();
        if (!isCurrentSendViewport()) {
          return;
        }
        if (sendFailed) {
          chatLog.addSystem(`send failed: ${TERMINAL_CHAT_SEND_FAILURE_MESSAGE}`);
          setActivityStatus("error");
        } else if (!state.activeChatRunId && !hasPendingSubmit(state)) {
          setActivityStatus("idle", "completed");
        }
        tui.requestRender();
        return;
      }
      if (hasPendingSubmit(state)) {
        if (acceptedRunAlreadyCompleted) {
          clearPendingSubmit(state, acceptedRunId);
          if (!state.activeChatRunId && !hasPendingSubmit(state)) {
            const outcome = state.sessionProjection?.runs[acceptedRunId]?.status;
            if (outcome === "error" || outcome === "timeout") {
              setActivityStatus("error");
            } else if (outcome === "completed" || outcome === "yielded") {
              setActivityStatus("idle", "completed");
            } else if (outcome === "aborted") {
              setActivityStatus("idle", "aborted");
            } else {
              setActivityStatus("idle");
            }
          }
          flushPendingHistoryRefreshIfIdle?.();
        } else {
          setActivityStatus("waiting");
        }
        tui.requestRender();
      }
    } catch (err) {
      const canceled = isAbortError(err);
      forgetRunId?.(runId);
      holdQueueAfterFailedSend();
      if (!isCurrentSendViewport()) {
        clearPendingSubmit(state, runId);
        if (generation?.aborted && !isBtw) {
          chatLog.dropPendingUser(runId);
          tui.requestRender();
        }
        return;
      }
      if (!isBtw) {
        if (state.activeChatRunId === runId) {
          state.activeChatRunId = null;
        }
        clearPendingSubmit(state, runId);
        dropFailedSend(runId);
      }
      chatLog.addSystem(
        canceled
          ? "send canceled"
          : `${isBtw ? "btw failed" : "send failed"}: ${formatTuiErrorMessage(err)}`,
      );
      if (!isBtw) {
        setActivityStatus(canceled ? "aborted" : "error");
      }
      tui.requestRender();
    } finally {
      const keepImages =
        pendingAttachments.length > 0 &&
        (isCurrentSendViewport() || !matchesTuiSessionSelection(state, sendSelection));
      if (sendFailed && !returnedToQueue && (generation?.aborted || keepImages)) {
        context.rememberFailedDraft?.(pendingAttachments, text, sendSelection);
      }
    }
  };

  return {
    handleCommand,
    sendMessage,
    prepareInitialMessage,
    sendInitialMessage,
    showSessionReset,
    syncLaunchRetryNotice,
    retireParkedLaunch: (scope: SessionSelection) => {
      if (pendingLaunch?.noticeId && isSameTuiQueueScope(scope, pendingLaunch.target)) {
        chatLog.dismissPendingSystem(pendingLaunch.noticeId);
        pendingLaunch = undefined;
      }
    },
    recallInitialMessage: () =>
      pendingLaunch?.noticeId &&
      autoMessage &&
      !launchStop &&
      matchesTuiSessionSelection(state, pendingLaunch.target) &&
      resolveMessageAdmission(autoMessage).status === "allowed"
        ? { action: "message" as const, raw: autoMessage, attachments: [] }
        : undefined,
    captureMessageAdmission,
    resolveMessageAdmission,
    reportBlockedMessageSubmit,
    openModelSelector,
    openAgentSelector,
    openSessionSelector,
  };
}
