import { randomUUID } from "node:crypto";
import type { Component, OverlayHandle, SelectItem } from "@earendil-works/pi-tui";
import type { SessionsPatchResult } from "../../packages/gateway-protocol/src/index.js";
import { modelKey } from "../agents/model-ref-shared.js";
import { resolveTextCommand } from "../auto-reply/commands-registry.js";
import { shouldForwardModelCommandToServer } from "../auto-reply/commands-registry.shared.js";
import { normalizeGroupActivation } from "../auto-reply/group-activation.js";
import { isAbortRequestText } from "../auto-reply/reply/abort-primitives.js";
import { parseSoftResetCommand } from "../auto-reply/reply/commands-reset-mode.js";
import {
  isSessionDefaultDirectiveValue,
  listThinkingLevelOptions,
  normalizeUsageDisplay,
  resolveResponseUsageMode,
} from "../auto-reply/thinking.js";
import { isAbortError } from "../infra/abort-signal.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { normalizeTerminalChatSendAckStatus } from "../shared/chat-send-ack-status.js";
import { formatFastModeValue } from "../shared/fast-mode.js";
import {
  formatTuiLevelCommandUsage,
  helpText,
  isTuiBtwCommand,
  isTuiSlashStopCommand,
  parseCommand,
  resolveTuiCommandDescriptor,
  type TuiCommandHandlerName,
} from "./commands.js";
import { TuiChoicePrompt, createTuiChoiceSelector } from "./components/choice-prompt.js";
import { FilterableSelectList } from "./components/filterable-select-list.js";
import {
  createSearchableSelectList,
  createTuiSettingsList,
  modelSelectItems,
} from "./components/selectors.js";
import { filterableSelectListTheme, tuiTheme } from "./theme/theme.js";
import type { TuiBackend } from "./tui-backend.js";
import { runTuiBrowserSetup } from "./tui-browser-setup.js";
import type { CommandHandlerContext } from "./tui-command-context.js";
import { formatTuiErrorMessage } from "./tui-formatters.js";
import { clearTuiLastSessionPointers } from "./tui-last-session.js";
import { captureTuiSessionIncarnation } from "./tui-session-events.js";
import { buildSessionChoices, loadRecentSessions } from "./tui-session-picker.js";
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
import type { GatewayStatusSummary } from "./tui-types.js";

const TERMINAL_CHAT_SEND_FAILURE_MESSAGE = "Chat failed before the run started; try again.";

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
    resolveSessionSelection,
  } = context;
  let sessionTransition = {
    active: null as "new" | "reset" | "delete" | null,
    boundary: null as "new" | "reset" | "delete" | null,
    epoch: 0,
  };
  type PickerRequest = { overlay?: OverlayHandle; refreshModels?: TuiBackend["onModelsChanged"] };
  let pickerRequest: PickerRequest | null = null;
  client.onModelsChanged = (scope) => pickerRequest?.refreshModels?.(scope);

  // Hold one owner through the full identity transition so later input cannot
  // target the session being retired while create/reset awaits the backend.
  const beginSessionTransition = (command: "new" | "reset" | "delete") => {
    const epoch = sessionTransition.epoch + 1;
    sessionTransition = { active: command, boundary: command, epoch };
    return () => {
      if (sessionTransition.active === command && sessionTransition.epoch === epoch) {
        sessionTransition = { active: null, boundary: command, epoch: epoch + 1 };
      }
    };
  };

  const captureMessageAdmission = (): TuiChatSubmitSnapshot => ({
    historyLoaded: state.historyLoaded,
    sessionTransition: sessionTransition.active,
    sessionTransitionEpoch: sessionTransition.epoch,
  });

  const resolveMessageAdmission = (message: string, snapshot?: TuiChatSubmitSnapshot) =>
    resolveTuiChatSubmitAdmission({
      isConnected: state.isConnected,
      historyLoaded: state.historyLoaded,
      activeChatRunId: state.activeChatRunId,
      pendingSubmit: state.pendingSubmit,
      message,
      transition: sessionTransition,
      snapshot,
      allowDuringPending: isTuiBtwCommand(message),
    });

  const reportBlockedMessageSubmit = (admission: TuiChatSubmitBlock) => {
    if (admission.reason === "pending") {
      chatLog.addSystem("agent is busy — press Esc to abort before sending a new message", {
        coalesceConsecutive: true,
      });
    } else if (admission.reason === "disconnected" || admission.reason === "session-loading") {
      chatLog.addSystem(tuiSessionActionBlockedMessage(admission, opts.local === true));
      if (admission.reason === "disconnected") {
        setActivityStatus("disconnected");
      }
    } else {
      chatLog.addSystem(`session change in progress; wait for /${admission.command} to finish`);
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

  const setAgent = async (id: string) => {
    await setSession("", normalizeAgentId(id));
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

  const rejectUnsafeSessionRollover = (command: "new" | "reset" | "delete") => {
    if (!hasTrackedAbortTarget() && state.activityStatus !== "finishing context") {
      return false;
    }
    // Reset interrupts admitted Gateway work, so both rollover commands must
    // reject active, queued, and finishing runs before mutating the session.
    chatLog.addSystem(`abort the current run before /${command}`);
    tui.requestRender();
    return true;
  };

  const reportCurrentSessionError = (isCurrent: () => boolean, failure: string, error: unknown) => {
    if (isCurrent()) {
      chatLog.addSystem(`${failure}: ${formatTuiErrorMessage(error)}`);
    }
  };

  const applySessionSetting = async (
    patch: Omit<Parameters<TuiBackend["patchSession"]>[0], "key" | "agentId">,
    success: string | ((result: SessionsPatchResult) => string),
    failure: string,
    after: () => void | Promise<void> = refreshSessionInfo,
  ) => {
    if (!admitSessionAction()) {
      return;
    }
    const { selection, isCurrent } = captureTuiSessionIncarnation(state);
    try {
      const result = await client.patchSession({
        key: selection.sessionKey,
        ...(!parseAgentSessionKey(selection.sessionKey) ? { agentId: selection.agentId } : {}),
        ...patch,
      });
      if (!isCurrent()) {
        return;
      }
      chatLog.addSystem(typeof success === "function" ? success(result) : success);
      applySessionInfoFromPatch(result);
      await after();
    } catch (err) {
      reportCurrentSessionError(isCurrent, failure, err);
    }
  };

  const openSelector = (
    selector: { onSelect?: (item: SelectItem) => void; onCancel?: () => void },
    onSelect: (value: string) => Promise<void>,
    request: { overlay?: OverlayHandle },
  ) => {
    const { isCurrent } = captureTuiSessionIncarnation(state);
    selector.onSelect = (item) => {
      if (pickerRequest !== request) {
        return;
      }
      // Close on first selection so a slow backend cannot leave the picker consuming draft input.
      closeOverlayAndRender(overlayHandle);
      void (async () => {
        try {
          if (isCurrent()) {
            await onSelect(item.value);
          }
        } catch (err) {
          reportCurrentSessionError(isCurrent, "selection failed", err);
        }
        tui.requestRender();
      })();
    };
    selector.onCancel = () => closeOverlayAndRender(overlayHandle);
    const overlayHandle = (request.overlay = openOverlay(selector as Component));
    tui.requestRender();
  };

  const openModelSelector = () => {
    const request = beginPickerRequest();
    const { selection, isCurrent } = captureTuiSessionIncarnation(state);
    let models = client.getKnownModels?.(selection) ?? [];
    const selector = createSearchableSelectList([], 9);
    const update = (next: typeof models, emptyMessage = "No models available") => {
      if (request !== pickerRequest || !isCurrent()) {
        return;
      }
      models = next;
      const { modelProvider, model } = state.sessionInfo;
      const currentRef = modelProvider && model ? modelKey(modelProvider, model) : undefined;
      selector.setItems(modelSelectItems(models, currentRef), emptyMessage, currentRef);
      tui.requestRender();
    };
    request.refreshModels = (scope) => {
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
        await applySessionSetting({ model: value }, `model set to ${value}`, "model set failed");
      },
      request,
    );
    void client
      .listModels(selection)
      .then(client.getKnownModels ? undefined : update, (err: unknown) => {
        if (request === pickerRequest && isCurrent()) {
          const message = `model list failed: ${formatTuiErrorMessage(err)}`;
          chatLog.addSystem(message);
          update(models, message);
        }
      });
  };

  const openAgentSelector = async () => {
    const request = beginPickerRequest();
    const { isCurrent } = captureTuiSessionIncarnation(state);
    const ownsPicker = () => request === pickerRequest && isCurrent();
    const selector = createSearchableSelectList([], 9);
    selector.setItems([], "Loading agents...");
    openSelector(selector, setAgent, request);
    if ((await refreshAgents(ownsPicker)) && ownsPicker()) {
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
    const request = beginPickerRequest();
    const { selection, isCurrent } = captureTuiSessionIncarnation(state);
    const selector = new FilterableSelectList(9, filterableSelectListTheme);
    const isCurrentPicker = () => request === pickerRequest && isCurrent();
    openSelector(selector, setSession, request);
    try {
      const sessions = await loadRecentSessions(client, { agentId: selection.agentId });
      if (isCurrentPicker()) {
        selector.setItems(buildSessionChoices(sessions));
        tui.requestRender();
        return;
      }
    } catch (err) {
      reportCurrentSessionError(isCurrentPicker, "sessions list failed", err);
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
          void loadHistory();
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
        `${command} failed`,
        after ? () => after(value) : undefined,
      );
    };

  const changeSession = async (command: "new" | "reset" | "delete") => {
    if (!admitSessionAction() || rejectUnsafeSessionRollover(command)) {
      return;
    }
    let incarnation = captureTuiSessionIncarnation(state);
    const { selection, sessionId } = incarnation;
    const finishSessionTransition = beginSessionTransition(command);
    try {
      if (command === "new") {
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
          !parseAgentSessionKey(selection.sessionKey) ? { agentId: selection.agentId } : undefined,
        );
        if (!incarnation.isCurrent()) {
          return;
        }
        state.sessionInfo.inputTokens = null;
        state.sessionInfo.outputTokens = null;
        state.sessionInfo.totalTokens = null;
        tui.requestRender();
        if (applySessionMutationResult(result, selection)) {
          incarnation = captureTuiSessionIncarnation(state);
          await refreshSessionInfo();
        } else {
          await loadHistory();
        }
        if (incarnation.isCurrent()) {
          chatLog.addSystem(`session ${state.currentSessionKey} reset`);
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
      finishSessionTransition();
    }
  };

  /** Deletes the current session and its transcript, then falls back to a fresh session. */
  const deleteCurrentSession = async () => {
    if (!admitSessionAction() || rejectUnsafeSessionRollover("delete")) {
      return;
    }
    const incarnation = captureTuiSessionIncarnation(state);
    const { selection, sessionId } = incarnation;
    if (typeof client.deleteSession !== "function") {
      chatLog.addSystem("session delete is unavailable in this mode");
      tui.requestRender();
      return;
    }
    const finishSessionTransition = beginSessionTransition("delete");
    try {
      const result = await client.deleteSession(selection.sessionKey, {
        ...(!parseAgentSessionKey(selection.sessionKey) ? { agentId: selection.agentId } : {}),
        ...(sessionId ? { expectedSessionId: sessionId } : {}),
      });
      if (!incarnation.isCurrent()) {
        return;
      }
      const deletedKey = selection.sessionKey;
      const wasGone = !result.deleted;
      await clearRememberedSessionPointer(deletedKey);
      await createFallbackSession(selection);
      const after = captureTuiSessionIncarnation(state);
      if (!after.isCurrent()) {
        return;
      }
      chatLog.addSystem(
        wasGone ? `session ${deletedKey} was already gone` : `session ${deletedKey} deleted`,
      );
      chatLog.addSystem(`now in session ${state.currentSessionKey}`);
      tui.requestRender();
    } catch (err) {
      if (incarnation.isCurrent()) {
        chatLog.addSystem(`delete failed: ${formatTuiErrorMessage(err)}`);
      }
    } finally {
      finishSessionTransition();
      tui.requestRender();
    }
  };

  /** Creates a replacement session after the previous one was deleted. */
  const createFallbackSession = async (selection: { sessionKey: string; agentId: string }) => {
    const homeKey = resolveSessionSelection?.(void 0, selection.agentId).key;
    if (homeKey && homeKey !== selection.sessionKey) {
      await setSession(homeKey);
      return;
    }
    const result = await client.createSession({
      key: `tui-${randomUUID()}`,
      agentId: selection.agentId,
    });
    if (!result?.key) {
      throw new Error("sessions.create returned no session key");
    }
    await setSession(result.key);
  };

  /** Removes a deleted session from the remembered restore pointer. */
  const clearRememberedSessionPointer = async (sessionKey: string) => {
    try {
      await clearTuiLastSessionPointers({ sessionKeys: new Set([sessionKey]) });
    } catch (err) {
      chatLog.addSystem(`session memory cleanup failed: ${formatTuiErrorMessage(err)}`);
    }
  };

  /** Asks for confirmation before running a destructive session delete. */
  const confirmDeleteSession = () => {
    const { selection } = captureTuiSessionIncarnation(state);
    const items = [
      {
        value: "cancel",
        label: "Cancel",
        description: "Keep the current session",
      },
      {
        value: "delete",
        label: "Delete session",
        description: `Delete ${selection.sessionKey} and its transcript`,
      },
    ];
    const selector = createTuiChoiceSelector(items);
    const prompt = new TuiChoicePrompt(
      tuiTheme.header("Delete the current session?"),
      [
        tuiTheme.dim(`Session: ${selection.sessionKey}`),
        {
          text: tuiTheme.system("This permanently removes the session and its transcript."),
          optional: true,
        },
      ],
      selector,
    );
    const overlayHandle = openOverlay(prompt);
    const closePrompt = () => {
      closeOverlay(overlayHandle);
      tui.requestRender();
    };
    selector.onSelect = (item) => {
      closePrompt();
      if (item.value === "delete") {
        void deleteCurrentSession();
      }
    };
    selector.onCancel = () => closePrompt();
    tui.requestRender();
  };

  const selectionCommand =
    (open: () => Promise<void>, set: (value: string) => Promise<void>) => async (args: string) => {
      await (args ? set(args) : open());
    };

  type CommandHandler = (args: string, raw: string) => void | Promise<void>;
  const commandHandlers = {
    help: () => {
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
    "browser-setup": async (args) => {
      if (!context.localCli) {
        chatLog.addSystem("browser setup: local CLI runner unavailable; message not sent");
        return;
      }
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
      if (state.activeChatRunId || hasPendingSubmit(state)) {
        chatLog.addSystem("abort the current run before /auth");
        return;
      }
      const provider = args.trim() || state.sessionInfo.modelProvider || undefined;
      chatLog.addSystem(
        provider
          ? `opening auth flow for ${provider}; TUI will resume when it exits`
          : "opening auth flow; TUI will resume when it exits",
      );
      tui.requestRender();
      setActivityStatus("auth");
      try {
        const result = await runAuthFlow({ provider });
        await refreshSessionInfo();
        if (result === undefined || (result.exitCode === 0 && !result.signal)) {
          chatLog.addSystem(provider ? `auth flow finished for ${provider}` : "auth flow finished");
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
    context: async (args, raw) => {
      if (opts.local) {
        addUnsupportedLocalCommand("context");
      } else if (!args) {
        const request = beginPickerRequest();
        const items = [
          ["list", "Short context breakdown"] as const,
          ["detail", "Per-file, per-tool, per-skill, and system prompt size"] as const,
          ["json", "Machine-readable context report"] as const,
        ].map(([value, description]) => ({ value, label: value, description }));
        const selector = createSearchableSelectList(items, 9);
        openSelector(selector, (value) => sendMessage(`/context ${value}`), request);
      } else {
        await sendMessage(raw);
      }
    },
    goal: async (_args, raw) => {
      if (opts.local === true && client.runGoalCommand) {
        if (!admitSessionAction()) {
          return;
        }
        const { selection, isCurrent } = captureTuiSessionIncarnation(state);
        try {
          const result = await client.runGoalCommand({
            ...selection,
            command: raw,
          });
          if (!isCurrent()) {
            return;
          }
          chatLog.addSystem(result.text);
          await refreshSessionInfo();
          if (result.continuationPrompt && isCurrent()) {
            await sendMessage(result.continuationPrompt);
          }
        } catch (err) {
          reportCurrentSessionError(isCurrent, "goal failed", err);
        }
      } else {
        await sendMessage(raw);
      }
    },
    btw: async (args, raw) => {
      if (args) {
        await sendMessage(raw);
      } else {
        chatLog.addSystem("Usage: /btw <side question>");
      }
    },
    queue: async (_args, raw) => await sendMessage(raw),
    followup: async (_args, raw) => await sendMessage(raw),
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
    model: async (args, raw) => {
      if (shouldForwardModelCommandToServer(args)) {
        await sendMessage(raw);
      } else if (!args) {
        openModelSelector();
      } else {
        await applySessionSetting(
          { model: /^default$/i.test(args) ? null : args },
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
          "model set failed",
        );
      }
    },
    models: openModelSelector,
    think: async (args) => {
      const { thinkingLevels, modelProvider, model, agentRuntime } = state.sessionInfo;
      const levels = thinkingLevels?.length
        ? thinkingLevels
        : listThinkingLevelOptions(modelProvider, model, undefined, agentRuntime?.id);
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
      await applySessionSetting({ thinkingLevel }, `thinking set to ${args}`, "think failed");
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
      await applySessionSetting({ fastMode }, `fast mode set to ${args}`, "fast failed");
    },
    reasoning: settingCommand(
      "reasoning",
      "reasoningLevel",
      formatTuiLevelCommandUsage("reasoning"),
    ),
    usage: async (args, raw) => {
      if (args.toLowerCase() === "cost") {
        if (!opts.local) {
          await sendMessage(raw);
          return;
        }
        if (!client.runUsageCostCommand) {
          addUnsupportedLocalCommand("usage cost");
          return;
        }
        if (!admitSessionAction()) {
          return;
        }
        const { selection, isCurrent } = captureTuiSessionIncarnation(state);
        try {
          const result = await client.runUsageCostCommand(selection);
          if (isCurrent()) {
            chatLog.addSystem(result.text);
          }
        } catch (err) {
          reportCurrentSessionError(isCurrent, "usage cost failed", err);
        }
        return;
      }
      const isReset = args ? isSessionDefaultDirectiveValue(args) : false;
      const normalized = args && !isReset ? normalizeUsageDisplay(args) : undefined;
      if (args && !normalized && !isReset) {
        chatLog.addSystem("usage: /usage <off|tokens|full|cost|reset>");
        return;
      }
      if (isReset) {
        await applySessionSetting(
          { responseUsage: null },
          "usage footer: reset to default",
          "usage failed",
          async () => {
            delete state.sessionInfo.responseUsage;
            delete state.sessionInfo.effectiveResponseUsage;
            await refreshSessionInfo();
          },
        );
        return;
      }
      const current =
        state.sessionInfo.effectiveResponseUsage ??
        resolveResponseUsageMode(state.sessionInfo.responseUsage);
      const next =
        normalized ?? (current === "off" ? "tokens" : current === "tokens" ? "full" : "off");
      await applySessionSetting({ responseUsage: next }, `usage footer: ${next}`, "usage failed");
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
    reset: async (args, raw) => {
      if (!parseSoftResetCommand(`/reset ${args}`).matched) {
        await changeSession("reset");
      } else if (opts.local) {
        addUnsupportedLocalCommand("reset soft");
      } else {
        await sendMessage(raw);
      }
    },
    delete: () => confirmDeleteSession(),
    abort: async () => {
      context.localCli?.cancel();
      await abortActive();
    },
    stop: async () => {
      context.localCli?.cancel();
      // /stop is the whole-session Stop, as in channels and the Control UI; Esc and
      // /abort stop only the current turn.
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

  const handleCommand = async (raw: string, onBlockedChat?: () => void) => {
    const { name, args } = parseCommand(raw);
    if (!name) {
      return;
    }
    const descriptor = resolveTuiCommandDescriptor(name);
    if (
      sessionTransition.active &&
      !["exit", "stop", "abort", "delete"].includes(descriptor?.name ?? "")
    ) {
      chatLog.addSystem(
        `session change in progress; wait for /${sessionTransition.active} to finish`,
      );
      tui.requestRender();
      return;
    }
    if (descriptor?.handler) {
      await commandHandlers[descriptor.name as TuiCommandHandlerName](args, raw);
    } else if (opts.local && resolveTextCommand(raw) !== null) {
      addUnsupportedLocalCommand(name);
    } else {
      const admission = resolveMessageAdmission(raw);
      if (admission.status === "blocked") {
        onBlockedChat?.();
        reportBlockedMessageSubmit(admission);
        return;
      }
      await sendMessage(raw);
    }
    tui.requestRender();
  };

  const sendMessage = async (text: string, timeoutMs = opts.timeoutMs) => {
    const admission = resolveMessageAdmission(text);
    if (admission.status === "blocked") {
      reportBlockedMessageSubmit(admission);
      return;
    }
    const isBtw = isTuiBtwCommand(text);
    const forgetRunId = isBtw ? forgetLocalBtwRunId : forgetLocalRunId;
    if (isTuiSlashStopCommand(text) || (hasTrackedAbortTarget() && isAbortRequestText(text))) {
      await abortActive({ wholeSession: true });
      return;
    }
    // The Gateway owns queue policy. TUI only serializes pending RPC admission;
    // an already-active run must not suppress steer/followup/collect/interrupt.
    const runId = randomUUID();
    const {
      selection: sendSelection,
      sessionId: sendSessionId,
      isCurrent: isCurrentSendViewport,
    } = captureTuiSessionIncarnation(state);
    const sendScope = readTuiSessionProjectionScope(state);
    try {
      if (!isBtw) {
        if (opts.local === true && state.activeChatRunId && !hasPendingSubmit(state)) {
          chatLog.reserveAssistantSlot(state.activeChatRunId);
        }
        chatLog.addPendingUser(runId, text);
        reduceTuiSessionProjection(state, {
          type: "sendPending",
          message: {
            role: "user",
            content: [{ type: "text", text }],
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
        sessionKey: sendSelection.sessionKey,
        ...(!parseAgentSessionKey(sendSelection.sessionKey)
          ? { agentId: sendSelection.agentId }
          : {}),
        sessionId: sendSessionId,
        message: text,
        thinking: opts.thinking,
        deliver: deliverDefault,
        timeoutMs,
        runId,
      });
      const acceptedRunId = sendResult.runId || runId;
      const terminalAckStatus = normalizeTerminalChatSendAckStatus(sendResult.status);
      const terminalAckFailure = terminalAckStatus === "timeout" || terminalAckStatus === "error";
      const terminalAck = terminalAckStatus !== undefined;
      if (!isCurrentSendViewport()) {
        forgetRunId?.(runId);
        if (acceptedRunId !== runId) {
          forgetRunId?.(acceptedRunId);
        }
        if (!isBtw) {
          clearPendingSubmit(state, runId);
          clearPendingSubmit(state, acceptedRunId);
          consumeCompletedRunForPendingSend?.(acceptedRunId);
        }
        return;
      }
      if (
        opts.local &&
        sendResult.status === "queued" &&
        resolveTextCommand(text)?.command.key === "followup"
      ) {
        chatLog.addSystem(
          "Your message is queued for a new turn after the current turn finishes. It hasn’t changed the work already in progress.",
        );
      }
      if (isBtw && terminalAck) {
        forgetLocalBtwRunId?.(runId);
        if (acceptedRunId !== runId) {
          forgetLocalBtwRunId?.(acceptedRunId);
        }
        if (terminalAckFailure) {
          chatLog.addSystem(`btw failed: ${TERMINAL_CHAT_SEND_FAILURE_MESSAGE}`);
        }
        tui.requestRender();
        return;
      }
      if (isBtw) {
        if (acceptedRunId !== runId) {
          forgetLocalBtwRunId?.(runId);
          noteLocalBtwRunId?.(acceptedRunId);
        }
        return;
      }
      // Adopt a durable turn that beat its ACK; otherwise preserve and re-key
      // the optimistic viewport until the authoritative message arrives.
      const acknowledgedProjection = reduceTuiSessionProjection(state, {
        type: "sendAcknowledged",
        runId: acceptedRunId,
        previousRunId: runId,
        scope: sendScope,
      });
      const acceptedRunAlreadyCompleted =
        acceptedRunId !== runId &&
        !terminalAck &&
        (consumeCompletedRunForPendingSend?.(acceptedRunId) ?? false);
      acceptPendingSubmit({
        state,
        provisionalRunId: runId,
        acceptedRunId,
        // A run observed before its ACK owns its rendered row already.
        preserveDraft: !(isRunObserved?.(acceptedRunId) || terminalAck),
      });
      if (acceptedRunId !== runId) {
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
        if (terminalAckFailure) {
          reduceTuiSessionProjection(state, {
            type: "sendFailed",
            runId: acceptedRunId,
            scope: sendScope,
          });
          chatLog.dropPendingUser(acceptedRunId);
        }
        if (state.activeChatRunId === acceptedRunId) {
          state.activeChatRunId = null;
        }
        await loadHistory();
        if (!isCurrentSendViewport()) {
          return;
        }
        if (terminalAckFailure) {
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
      forgetRunId?.(runId);
      if (!isCurrentSendViewport()) {
        clearPendingSubmit(state, runId);
        return;
      }
      if (!isBtw) {
        // Only clear the failed send's ownership. A queued run may have
        // terminalized or handed ownership off while the RPC was pending.
        if (state.activeChatRunId === runId) {
          state.activeChatRunId = null;
        }
        clearPendingSubmit(state, runId);
        reduceTuiSessionProjection(state, {
          type: "sendFailed",
          runId,
          scope: sendScope,
        });
        chatLog.dropPendingUser(runId);
      }
      chatLog.addSystem(
        isAbortError(err)
          ? "send canceled"
          : `${isBtw ? "btw failed" : "send failed"}: ${formatTuiErrorMessage(err)}`,
      );
      if (!isBtw) {
        setActivityStatus(isAbortError(err) ? "aborted" : "error");
      }
      tui.requestRender();
    }
  };

  return {
    handleCommand,
    sendMessage,
    captureMessageAdmission,
    resolveMessageAdmission,
    reportBlockedMessageSubmit,
    openModelSelector,
    openAgentSelector,
    openSessionSelector,
  };
}
/* oxlint-disable max-lines -- TODO: split this grandfathered oversized file. */
