import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { isCommandOnlyInput } from "../../../../../src/auto-reply/reply/bash-command-input.js";
import { isSendOnlyParticipant } from "../../../app/operator-access.ts";
import {
  normalizeChatSendShortcut,
  patchSettings,
  type ChatFollowUpMode,
} from "../../../app/settings.ts";
import { t } from "../../../i18n/index.ts";
import { registerChatGoalsEnglish } from "../../../i18n/locales/en-chat-goals.ts";
import "../../../components/tooltip.ts";
import type { HumanMention } from "../../../lib/chat/chat-types.ts";
import {
  canSubmitBeforeChatHistory,
  isChatControlCommand,
  isModelIndependentChatCommand,
  parseSlashCommand,
} from "../../../lib/chat/commands.ts";
import { updateHumanMentions } from "../../../lib/chat/human-mentions.ts";
import { resolveChatThinkingSelectState } from "../../../lib/chat/thinking.ts";
import * as composerInput from "../../../lib/composer-input.ts";
import { clearCompositionEnd, recordCompositionEnd } from "../../../lib/ime.ts";
import { resolveSessionModelRuntimeEntry } from "../../../lib/model-runtime-choice.ts";
import { isSessionRunVisuallyActive } from "../../../lib/session-run-state.ts";
import { detectTextDirection } from "../../../lib/text-direction.ts";
import { uploadsEnabled } from "../../../lib/uploads.ts";
import { chatGoalCreationObjective } from "../chat-goals.ts";
import { hasTerminalRunStatus, type readComposerRunProgress } from "../chat-run-working.ts";
import type { ComposerDictationOwner } from "../composer-dictation.ts";
import { normalizeChatComposerDraft } from "../composer-draft.ts";
import type {
  ComposerMicrophoneOwner,
  MicrophonePickerProps,
} from "../composer-microphone-picker.ts";
import { createComposerDictationOptions } from "./chat-composer-dictation-options.ts";
import {
  adjustTextareaHeight,
  disconnectTextareaOverflowObserver,
  observeTextareaOverflow,
  replaceComposerPopoverAnchor,
  scheduleTextareaHeightAdjustment,
} from "./chat-composer-dom.ts";
import type { GoalComposer } from "./chat-composer-goal-mode.tsx";
import { createComposerKeyDownHandler, stopRunFromEscape } from "./chat-composer-keydown.ts";
import type { HumanMentionMenuHost } from "./chat-composer-mention-menu-state.ts";
import { resolveChatSlashCommandArgOptions, resolveComposerMenus } from "./chat-composer-menus.ts";
import type { ComposerPrediction } from "./chat-composer-prediction.ts";
import { createQueuedSubmit } from "./chat-composer-queued-submit.ts";
import { isSkillMenuVisible, type SkillMenuHost } from "./chat-composer-skill-menu-state.ts";
import type { SlashMenuHost } from "./chat-composer-slash-menu-state.ts";
import {
  clearPendingClearedSubmittedDraft,
  commitComposerDraft,
  composerDraftKey,
  consumeComposerInputIntent,
  getChatComposerState,
  markComposerInputIntent,
  suppressStaleSubmittedDraftReplay,
} from "./chat-composer-state.ts";
import type { ChatComposerProps } from "./chat-composer-types.ts";
import type { QuestionPanelProps } from "./chat-question-card.ts";

registerChatGoalsEnglish();

type ComposerInteraction = {
  composition: () => { key: string; value: string } | null;
  setComposition: (draft: { key: string; value: string } | null) => void;
  error: () => string | null;
  setError: (error: string | null) => void;
};

const NO_SCROLL = { preventScroll: true };

export function createChatComposerContext(
  props: ChatComposerProps,
  interaction: ComposerInteraction,
  goalComposer: GoalComposer,
  voice: {
    dictation: ComposerDictationOwner;
    picker: ComposerMicrophoneOwner;
    configureApiKey?: (modelProvider: string | undefined) => void;
  },
  prediction: ComposerPrediction | undefined,
  questionPanelProps: QuestionPanelProps | null,
  streaming: boolean,
  progress: ReturnType<typeof readComposerRunProgress>,
) {
  const state = getChatComposerState(props.paneId);
  state.slashCommandDispatchConnected = props.connected;
  const canCompose = props.canCompose ?? props.canSend;
  const isBusy = props.sending || streaming;
  const canAbort = Boolean(props.canAbort);
  const showAbortableUi = canAbort && !hasTerminalRunStatus(props.runStatus);
  const onStop = props.onCancelScheduledRetry ?? (showAbortableUi ? props.onAbort : undefined);
  const { submittedProgress, sendingForCurrentSession, runWorking } = progress;
  const composerRunStatus = isSessionRunVisuallyActive(
    sendingForCurrentSession || runWorking,
    props.startupStatus?.phase,
  )
    ? { phase: "in-progress" as const }
    : props.runStatus;
  const draftKey = composerDraftKey(props);
  if (state.composerDraftScope !== null && state.composerDraftScope.key !== draftKey) {
    state.restoreComposerFocus ||= composerInput.composerInputHasFocus(state.composerTextarea);
    state.textareaRef?.();
    state.composerComposing = false;
    state.dictationSelection = null;
  }
  if (state.composerDraftScope?.key !== draftKey) {
    state.composerDraftScope = { key: draftKey };
  }
  const draftScope = state.composerDraftScope;
  const composition = interaction.composition();
  const visibleDraft =
    state.composerComposing && composition?.key === draftKey
      ? composition.value
      : (props.getDraft?.() ?? props.draft);
  const recording = state.presentation.recording;
  const currentRecording =
    props.dictationIncludeAudio &&
    recording?.draftKey === draftKey &&
    recording.transcript === visibleDraft
      ? recording
      : undefined;
  const session = props.selectedSession;
  const liveAudio = props.dictationIncludeAudio ? voice.dictation.liveAudio : undefined;
  const hasAudio = liveAudio ?? currentRecording?.audio;
  const recordingRoute =
    hasAudio && session?.sessionId
      ? resolveSessionModelRuntimeEntry(props.modelCatalog, session)
      : undefined;
  const includesAudio = Boolean(
    hasAudio &&
    uploadsEnabled(props.uploadConfig) &&
    !isBusy &&
    !props.queue.length &&
    !props.replyTarget &&
    !runWorking &&
    !props.attachments?.length &&
    props.connected &&
    (liveAudio === undefined
      ? currentRecording?.ownerIsCurrent
      : props.recordingOwnerIsCurrent)?.() !== false &&
    !props.modelSwitching &&
    !props.goalDraftMode &&
    !props.suggestionComposer &&
    !isCommandOnlyInput(liveAudio === undefined ? visibleDraft : voice.dictation.transcript) &&
    (session?.placement?.state ?? "local") === "local" &&
    !isSendOnlyParticipant(session) &&
    recordingRoute?.available === true &&
    recordingRoute.dictationAudio === true &&
    resolveChatThinkingSelectState({
      session: props.composerControls?.model.thinkingSession ?? session,
      defaults: props.composerControls?.model.thinkingDefaults,
      catalog: props.modelCatalog,
      sessionKey: props.sessionKey,
      sessionsResult: props.sessions,
    }).selection.value !== "persistent",
  );
  const supportsRecording = liveAudio === undefined && includesAudio;
  state.composerInputRef ??= (element?: Element) => {
    state.composerInput = replaceComposerPopoverAnchor(state.composerInput, element);
  };
  state.textareaRef ??= (element?: Element) => {
    const nextTextarea = element instanceof HTMLTextAreaElement ? element : null;
    const prevTextarea = state.composerTextarea;
    if (prevTextarea && prevTextarea !== nextTextarea) {
      disconnectTextareaOverflowObserver(prevTextarea);
    }
    state.composerTextarea = nextTextarea;
    if (nextTextarea) {
      observeTextareaOverflow(
        nextTextarea,
        () => props.getTranscriptElement?.() ?? null,
        () => state.composerContext,
      );
      scheduleTextareaHeightAdjustment(nextTextarea);
      if (state.restoreComposerFocus) {
        state.restoreComposerFocus = false;
        queueMicrotask(() => composerInput.focusComposerInput(state.composerTextarea, NO_SCROLL));
      }
    }
  };
  if (state.composerTextarea?.isConnected && state.composerTextarea.value !== visibleDraft) {
    scheduleTextareaHeightAdjustment(state.composerTextarea);
  }
  const assistantName = props.assistantName || "OpenClaw";
  const inProgressLabel = props.waitingApproval
    ? t("chat.waitingForApproval")
    : submittedProgress?.sendState === "waiting-model"
      ? t("chat.composer.preparingModel")
      : streaming
        ? t("chat.composer.responding", { name: assistantName })
        : sendingForCurrentSession || submittedProgress
          ? t("chat.composer.sendingMessage")
          : t("chat.composer.working", { name: assistantName });
  const cancellationCaveat =
    composerRunStatus?.phase === "interrupted" && composerRunStatus.localModelMayStillBeFinishing
      ? t("chat.composer.localCancellationCaveat")
      : null;
  const runStatusAnnouncement =
    composerRunStatus == null || cancellationCaveat
      ? ""
      : composerRunStatus.phase === "in-progress"
        ? inProgressLabel
        : composerRunStatus.phase === "done"
          ? t("chat.composer.runDone")
          : t("chat.composer.runInterrupted");
  const mentionsUnsupported = props.mentionsUnsupported || goalComposer.active;
  const mentionDirectory =
    props.connected && canCompose && !mentionsUnsupported ? props.mentionDirectory : undefined;
  const getMentions = () => props.getMentions?.() ?? props.mentions ?? [];
  const mentionError =
    getMentions().length > 0 && (mentionsUnsupported || visibleDraft.trimStart().startsWith("/"))
      ? t("chat.mentions.unsupported")
      : null;
  const shareTypingSelection = (target: HTMLTextAreaElement) => {
    props.onTypingChange?.(
      Boolean(target.value.trim()),
      target.value,
      target.selectionDirection === "backward" ? target.selectionStart : target.selectionEnd,
    );
  };
  const commitMenuDraft = (next: string, mentions?: readonly HumanMention[]) => {
    commitComposerDraft(props, next, mentions);
    props.onTypingChange?.(Boolean(next.trim()), next);
  };
  const skillMenuHost: SkillMenuHost = {
    paneId: props.paneId,
    getDraft: () => state.composerTextarea?.value ?? props.getDraft?.() ?? props.draft,
    commitDraft: commitMenuDraft,
    getTextarea: () => state.composerTextarea,
    refreshCommands: props.onSlashIntent,
    getSkillCommands: props.getSkillCommands,
  };
  const slashMenuHost: SlashMenuHost = {
    ...skillMenuHost,
    resolveArgOptions: (command) => resolveChatSlashCommandArgOptions(command, props),
    runCommand: () => submitDraft(props.getDraft?.() ?? props.draft),
    canRun: (inline, command, args = "") =>
      props.canSend &&
      state.slashCommandDispatchConnected &&
      !(inline && !props.onSlashCommand) &&
      (!props.modelRequiredReason ||
        isModelIndependentChatCommand(
          command ? `/${command.name} ${args}` : skillMenuHost.getDraft(),
        )) &&
      (!props.submitDisabledReason ||
        isChatControlCommand(command ? `/${command.name} ${args}` : skillMenuHost.getDraft())),
    runInlineCommand: props.connected ? props.onSlashCommand : undefined,
    activateComposerMode: goalComposer.activateCommand,
  };
  const slashCommand = parseSlashCommand(visibleDraft)?.command;
  const slashArgsHint =
    !goalComposer.active &&
    slashCommand?.args &&
    !slashCommand.argOptions?.length &&
    slashMenuHost.resolveArgOptions(slashCommand).length === 0 &&
    visibleDraft === `/${slashCommand.name} `
      ? slashCommand.args
      : undefined;
  const mentionMenuHost: HumanMentionMenuHost = {
    paneId: props.paneId,
    getDraft: skillMenuHost.getDraft,
    getMentions,
    getTextarea: skillMenuHost.getTextarea,
    commitDraft: commitMenuDraft,
  };
  const sendShortcut = normalizeChatSendShortcut(props.sendShortcut);
  const alternateFollowUpMode: ChatFollowUpMode | undefined =
    props.connected &&
    sendShortcut === "enter" &&
    showAbortableUi &&
    !props.suggestionComposer &&
    props.followUpMode !== undefined &&
    props.followUpMode !== "interrupt"
      ? props.followUpMode === "steer"
        ? "queue"
        : "steer"
      : undefined;
  const showComposerProgress =
    !questionPanelProps ||
    questionPanelProps.model.nonBlocking === true ||
    questionPanelProps.model.requestedBySession !== undefined ||
    questionPanelProps.model.collapsed;

  const recalling = () => state.pendingRecallRevision === state.editRevision;
  const canSubmitDraft = (draft: string) =>
    props.canSend &&
    (!props.modelRequiredReason ||
      (!goalComposer.active &&
        (props.getAttachments?.() ?? props.attachments ?? []).length === 0 &&
        isModelIndependentChatCommand(draft))) &&
    (!props.submitDisabledReason || (!goalComposer.active && canSubmitBeforeChatHistory(draft))) &&
    !(getMentions().length > 0 && (mentionsUnsupported || draft.trimStart().startsWith("/"))) &&
    !goalComposer.pending &&
    state.dictation?.locksComposer !== true &&
    !(state.skillMenu.state.skillMenuOpen && state.skillMenu.state.skillCommandRefreshPending) &&
    (props.getPendingAttachmentReads?.() ?? props.pendingAttachmentReads ?? 0) === 0 &&
    (props.connected ||
      !draft.trimStart().startsWith("/") ||
      normalizeLowercaseStringOrEmpty(draft) === "/stop");

  const syncComposerDraftAfterSend = (target: HTMLTextAreaElement | null) => {
    state.emojiMenu.close();
    state.mentionMenu.close();
    const submittedDraft = target?.value ?? props.getDraft?.() ?? props.draft;
    const hostDraft = props.getDraft?.() ?? props.draft;
    const clearedSubmittedDraft =
      hostDraft === "" && submittedDraft !== "" && target?.value === submittedDraft;
    if (clearedSubmittedDraft) {
      consumeComposerInputIntent(state, draftKey);
      state.pendingClearedSubmittedDraft = {
        key: draftKey,
        value: submittedDraft,
      };
    } else {
      clearPendingClearedSubmittedDraft(state, draftKey);
    }
    if (target && target.value !== hostDraft) {
      target.value = hostDraft;
      adjustTextareaHeight(target);
    }
  };

  const settleSubmittedCommandMenus = () => {
    if (state.composerDraftScope !== draftScope || (props.getDraft?.() ?? props.draft) !== "") {
      return;
    }
    state.slashMenu.reset();
    state.skillMenu.reset();
  };

  // The recording keeps its draft until acknowledgment. A second Enter must not
  // submit or queue that same draft as a text follow-up.
  const pendingRecording = props.sending && currentRecording?.audio ? currentRecording : undefined;
  const submitDraft = (
    draft: string,
    submissionAction?: Event,
    followUpModeOverride?: ChatFollowUpMode,
  ): boolean => {
    if (
      state.composerDraftScope !== draftScope ||
      recalling() ||
      draft === pendingRecording?.transcript ||
      !canSubmitDraft(draft)
    ) {
      return false;
    }
    state.composerComposing = false;
    state.tasks()?.clearAccepted();
    interaction.setComposition(null);
    commitComposerDraft(props, draft);
    props.onTypingChange?.(false);
    if (goalComposer.activateDraft(draft, true)) {
      return true;
    }
    if (goalComposer.active) {
      void goalComposer.submit(submissionAction);
      return true;
    }
    const audio =
      supportsRecording &&
      currentRecording &&
      currentRecording.ownerIsCurrent?.() !== false &&
      draft === currentRecording.transcript &&
      state.presentation.recording === currentRecording
        ? currentRecording.audio
        : undefined;
    if (recording && !audio) {
      state.updatePresentation((current) => {
        current.recording = undefined;
      });
    }
    const completion = audio
      ? props.onSend(followUpModeOverride, submissionAction, audio)
      : props.onSend(followUpModeOverride, submissionAction);
    syncComposerDraftAfterSend(state.composerTextarea);
    if (completion) {
      void completion.then(settleSubmittedCommandMenus, () => undefined);
    } else {
      settleSubmittedCommandMenus();
    }
    return true;
  };

  const queuedSubmit = createQueuedSubmit(
    props,
    state,
    visibleDraft,
    canSubmitDraft,
    submitDraft,
    supportsRecording || Boolean(pendingRecording),
  );

  const acceptPrediction = () => {
    if (state.composerComposing || !canCompose) {
      return;
    }
    prediction?.acceptInto(state.composerTextarea);
  };
  const acceptProposal = () => {
    if (state.composerComposing || !canCompose) {
      return false;
    }
    return state.tasks()?.accept(state.composerTextarea) ?? false;
  };
  const handleKeyDown = createComposerKeyDownHandler({
    prediction,
    acceptPrediction,
    acceptProposal,
    state,
    props,
    skillMenuHost,
    slashMenuHost,
    mentionMenuHost,
    sendShortcut,
    canSubmitDraft,
    submitDraft,
    queueSubmit: queuedSubmit.queueSubmit,
    showAbortableUi,
    onStop,
    alternateFollowUpMode,
    goalComposer,
  });

  const updateEmojiMenu = (
    target: HTMLTextAreaElement,
    commandsOpen = state.skillMenu.state.skillMenuOpen || state.slashMenu.state.slashMenuOpen,
  ) =>
    state.emojiMenu.update(
      target,
      !state.composerComposing && !commandsOpen && !state.mentionMenu.open,
    );
  const syncComposerValue = (target: HTMLTextAreaElement, typedAtSign = false) => {
    prediction?.dismiss();
    state.tasks()?.clearAccepted();
    adjustTextareaHeight(target, { nativeInput: true });
    target.dir = detectTextDirection(target.value);
    const mentions = getMentions();
    const nextMentions = updateHumanMentions(
      props.getDraft?.() ?? props.draft,
      target.value,
      mentions,
      state.mentionInput,
    );
    commitComposerDraft(
      props,
      target.value,
      mentions.length || nextMentions.length ? nextMentions : undefined,
    );
    state.mentionInput = undefined;
    const activatedGoal = goalComposer.activateDraft(target.value);
    if (!activatedGoal && !goalComposer.active) {
      const slashOpen = state.slashMenu.update(target.value, slashMenuHost);
      const skillOpen = state.skillMenu.update(target.value, target.selectionStart, skillMenuHost);
      const mentionIntent = typedAtSign ? "trigger" : "input";
      state.mentionMenu.update(target, mentionIntent);
      updateEmojiMenu(target, slashOpen || skillOpen);
    } else {
      updateEmojiMenu(target);
    }
    shareTypingSelection(target);
  };
  const handleBeforeInput = (event: InputEvent) => {
    prediction?.dismiss();
    const target = event.target;
    if (!(target instanceof HTMLTextAreaElement) || target !== state.composerTextarea) {
      return;
    }
    state.mentionInput = {
      value: target.value,
      start: target.selectionStart,
      end: target.selectionEnd,
      inputType: event.inputType,
    };
    if (!state.composerComposing && !event.isComposing) {
      markComposerInputIntent(state, composerDraftKey(props));
      state.emojiMenu.complete(event, canCompose);
    }
  };
  const handleInput = (event: InputEvent) => {
    // SAFETY: This handler is bound only to the native composer textarea.
    const target = event.target as HTMLTextAreaElement;
    if (target !== state.composerTextarea) {
      return;
    }
    const hasInputIntent = consumeComposerInputIntent(state, draftKey);
    if (state.composerComposing || event.isComposing) {
      interaction.setComposition({ key: draftKey, value: target.value });
      return;
    }
    interaction.setComposition(null);
    if (
      suppressStaleSubmittedDraftReplay(
        target,
        event,
        props.getDraft?.() ?? props.draft,
        hasInputIntent,
        state,
      )
    ) {
      return;
    }
    const typedAtSign = event.inputType === "insertText" && event.data?.includes("@") === true;
    if (event.inputType === "insertFromPaste" || event.inputType === "insertFromDrop") {
      state.mentionMenu.close();
    }
    syncComposerValue(target, typedAtSign);
  };
  const handleSelect = (event: Event) => {
    // SAFETY: Selection and keyup listeners are attached only to the composer textarea.
    const target = event.target as HTMLTextAreaElement;
    if (
      composerInput.composerInputHasFocus(target) &&
      target.value.trim() &&
      !state.composerComposing &&
      !target.readOnly
    ) {
      shareTypingSelection(target);
    }
    if (goalComposer.active) {
      updateEmojiMenu(target);
      return;
    }
    state.mentionMenu.update(target);
    if (event.type === "keyup") {
      updateEmojiMenu(target);
      return;
    }
    const slashOpen = state.slashMenu.update(target.value, slashMenuHost);
    const skillOpen = state.skillMenu.update(target.value, target.selectionStart, skillMenuHost);
    updateEmojiMenu(target, slashOpen || skillOpen);
  };
  const handleCompositionEnd = (event: CompositionEvent) => {
    if (event.target !== state.composerTextarea) {
      return;
    }
    recordCompositionEnd(event);
    state.composerComposing = false;
    interaction.setComposition(null);
    // SAFETY: The identity check above requires the current composer textarea.
    syncComposerValue(event.target as HTMLTextAreaElement);
  };
  const handleBlur = (event: FocusEvent) => {
    if (event.target !== state.composerTextarea) {
      return;
    }
    clearCompositionEnd(event);
    state.emojiMenu.close();
    // SAFETY: The identity check above requires the current composer textarea.
    const target = event.target as HTMLTextAreaElement;
    state.composerComposing = false;
    interaction.setComposition(null);
    if (!state.dictation?.locksComposer) {
      const normalizedDraft = normalizeChatComposerDraft(target.value);
      if (target.value !== normalizedDraft) {
        target.value = normalizedDraft;
        adjustTextareaHeight(target);
      }
      commitComposerDraft(props, normalizedDraft);
    }
    props.onTypingChange?.(false);
  };
  const devicePicker = voice.picker;
  const toggleRealtimeTalk = () => {
    if (props.realtimeTalkActive) {
      props.onToggleRealtimeTalk?.();
    } else if (
      devicePicker.realtimeStatus === "ready" &&
      !props.submitDisabledReason &&
      !voice.dictation.locksComposer
    ) {
      props.onToggleRealtimeTalk?.();
    }
  };
  const selectedMicrophoneId = props.realtimeTalkInputDeviceId?.trim() ?? "";
  const microphonePicker: MicrophonePickerProps | undefined = props.onToggleRealtimeTalk
    ? {
        devices: devicePicker.devices,
        loading: devicePicker.loading,
        open: devicePicker.open,
        selectedDeviceId: selectedMicrophoneId,
        voiceActive: Boolean(props.realtimeTalkActive),
        issue: devicePicker.issue,
        realtimeStatus: devicePicker.realtimeStatus,
        splitTalkMissing: devicePicker.splitTalkMissing,
        dictationStatus: devicePicker.dictationStatus,
        onOpen: devicePicker.handleOpen,
        onClose: devicePicker.handleClose,
        onSelect: (deviceId: string) => {
          patchSettings({ realtimeTalkInputDeviceId: deviceId.trim() || undefined });
          devicePicker.handleClose();
        },
        onOpenTalkSettings: devicePicker.canConfigure ? props.onOpenTalkSettings : undefined,
        onOpenDictationSettings: devicePicker.canConfigure
          ? props.onOpenDictationSettings
          : undefined,
        apiKeyProviders: devicePicker.apiKeyProviders,
        onConfigureApiKey: devicePicker.canConfigure ? voice.configureApiKey : undefined,
      }
    : undefined;
  const dictationOptions = createComposerDictationOptions(
    props,
    state,
    devicePicker,
    interaction.setError,
  );
  const dictation = props.gatewayClient || props.onToggleRealtimeTalk ? voice.dictation : undefined;
  const handleDictationStart = () => {
    state.updatePresentation((current) => {
      current.recording = undefined;
    });
    interaction.setError(null);
    const target = state.composerTextarea;
    state.dictationSelection = {
      start: target?.selectionStart ?? visibleDraft.length,
      end: target?.selectionEnd ?? visibleDraft.length,
      value: target?.value ?? visibleDraft,
    };
  };
  const replacingRunningGoal =
    isBusy &&
    props.selectedSession?.goal?.status === "active" &&
    (goalComposer.mode?.action === "start" ||
      chatGoalCreationObjective(visibleDraft) !== undefined);
  const runControlsProps = {
    mobileComposer: props.mobileComposer,
    canAbort: showAbortableUi,
    canStop: showAbortableUi || Boolean(onStop),
    canSend: canSubmitDraft(visibleDraft),
    recalling: recalling(),
    submitDisabledReason: props.submitDisabledReason,
    submitPending: props.submitPending,
    connected: props.connected,
    draft: visibleDraft,
    hasAttachments:
      !props.suggestionComposer &&
      Boolean(props.attachments?.some((attachment) => !attachment.workContext)),
    videoPreparationStatus: props.attachmentReads?.videoPreparationStatus,
    preparingAttachments:
      (props.getPendingAttachmentReads?.() ?? props.pendingAttachmentReads ?? 0) > 0,
    isBusy,
    followUpMode: props.followUpMode,
    alternateFollowUpMode,
    sendShortcut,
    suggestionComposer: props.suggestionComposer,
    submissionLabel: replacingRunningGoal ? t("chat.goals.replace") : goalComposer.submissionLabel,
    sending: props.sending && !replacingRunningGoal,
    voiceActive: props.realtimeTalkActive,
    voiceStatus: props.realtimeTalkStatus,
    voiceDetail: props.realtimeTalkDetail,
    voiceInputLevel: props.realtimeTalkInputLevel,
    voiceVideoCapable: props.realtimeTalkVideoCapable,
    voiceVideoEnabled: Boolean(props.realtimeTalkVideoStream),
    voiceVideoPending: props.realtimeTalkVideoPending,
    onAbort: onStop,
    onSend: (event?: Event) => submitDraft(state.composerTextarea?.value ?? props.draft, event),
    onToggleVoice: props.onToggleRealtimeTalk ? toggleRealtimeTalk : undefined,
    onToggleCamera: props.onToggleRealtimeCamera,
    microphonePicker,
    readDictation: dictation ? () => dictation : undefined,
    talkReady: devicePicker.realtimeStatus === "ready",
    onDirectDictationStart: handleDictationStart,
    includeDictationAudio: !props.sending && includesAudio,
  };
  const clearSlashMenu =
    props.modelSwitching && state.slashMenu.state.slashMenuCommand?.key === "think";
  const emojiEnabled =
    canCompose &&
    !state.composerComposing &&
    !state.dictation?.locksComposer &&
    !goalComposer.pending;
  const commandsVisible = props.connected && canCompose;
  const clearSkillMenu =
    !(commandsVisible && isSkillMenuVisible(state.skillMenu.state)) &&
    state.skillMenu.state.skillMenuOpen &&
    !state.skillMenu.state.skillCommandRefreshPending;
  const menus = resolveComposerMenus(
    props.paneId,
    commandsVisible,
    state.skillMenu.state,
    state.slashMenu.state,
    state.mentionMenu,
    state.emojiMenu,
  );

  return {
    interaction,
    clearSlashMenu,
    clearSkillMenu,
    props,
    state,
    attachmentReadRevision: props.attachmentReadRevision ?? props.attachmentReads?.revision,
    canCompose,
    showAbortableUi,
    currentRecording,
    visibleDraft,
    slashArgsHint,
    submitQueued: queuedSubmit.submitQueued,
    queuedSubmitDue: queuedSubmit.queuedSubmitDue,
    flushQueuedSubmit: queuedSubmit.flushQueuedSubmit,
    predictionText: prediction?.text ?? null,
    dismissPrediction: () => prediction?.dismiss(),
    runStatusAnnouncement,
    cancellationCaveat,
    sendShortcut,
    questionPanelProps,
    showComposerProgress,
    handleKeyDown,
    stopRunFromEscape: () => stopRunFromEscape({ state, props, onStop }),
    handleBeforeInput,
    handleInput,
    handleSelect,
    draftKey,
    handleCompositionEnd,
    handleBlur,
    dictation,
    dictationOptions,
    runControlsProps,
    menus,
    mentionMenuHost,
    mentionDirectory,
    emojiEnabled,
    mentionError,
    skillMenuHost,
    slashMenuHost,
    goalComposer,
  };
}
