import {
  createEffect,
  createMemo,
  createProjection,
  createSignal,
  merge,
  onSettled,
  Show,
  untrack,
} from "solid-js";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { projectOwner } from "../../../lib/reactive/projection.ts";
import { navigateToModelProvider } from "../../model-providers/navigation.ts";
import { readComposerRunProgress } from "../chat-run-working.ts";
import { ComposerDictationOwner } from "../composer-dictation.ts";
import { ComposerMicrophoneOwner } from "../composer-microphone-picker.ts";
import { navigateToSpeechSettings } from "../voice-api-key-navigation.ts";
import { createComposerDictationOptions } from "./chat-composer-dictation-options.ts";
import { createChatComposerContext } from "./chat-composer-frame.ts";
import { createGoalComposer } from "./chat-composer-goal-mode.tsx";
import { createComposerPrediction } from "./chat-composer-prediction.ts";
import { createComposerQuestionPanel } from "./chat-composer-question.tsx";
import type { ComposerQuestions } from "./chat-composer-questions.ts";
import { composerDraftKey, getChatComposerState } from "./chat-composer-state.ts";
import type { ChatComposerProps } from "./chat-composer-types.ts";
import { renderChatComposerView } from "./chat-composer-view.tsx";

export { resetChatComposerState } from "./chat-composer-state.ts";

export function ChatComposer(props: ChatComposerProps & { questions: ComposerQuestions }) {
  return (
    <Show when={props.paneId} keyed>
      {(paneId) => <PaneComposer {...props} paneId={paneId} />}
    </Show>
  );
}

function PaneComposer(props: ChatComposerProps & { questions: ComposerQuestions }) {
  const initialPaneId = untrack(() => props.paneId);
  const state = getChatComposerState(initialPaneId);
  const compositionDraftKey = createMemo(() => composerDraftKey(props));
  const [composition, setComposition] = createSignal<{ key: string; value: string } | null>(() => {
    compositionDraftKey();
    return null;
  });
  const interaction = {
    composition,
    setComposition,
    error: () => state.presentation.dictationError,
    setError: (error: string | null) => {
      state.updatePresentation((draft) => {
        draft.dictationError = error;
      });
    },
  };
  const draft = createMemo(() => {
    const source = props.draftSource;
    return source ? projectOwner(source, (owner) => owner.read()) : undefined;
  });
  const draftState = createMemo(() => draft()?.read());
  const currentProps = merge(
    props,
    createProjection(() => draftState() ?? {}, {}, { shallow: true }),
  );
  const goalComposer = createGoalComposer(() => currentProps, state);
  const microphonePicker = (state.microphonePicker ??= new ComposerMicrophoneOwner());
  if (!state.dictation) {
    const initialDictationOptions = untrack(() =>
      createComposerDictationOptions(currentProps, state, microphonePicker, interaction.setError),
    );
    state.dictation = new ComposerDictationOwner(initialDictationOptions);
  }
  const application = useOptionalApplication();
  const voice = {
    dictation: state.dictation,
    picker: microphonePicker,
    configureApiKey: application
      ? (modelProvider: string | undefined) => {
          if (modelProvider) {
            navigateToModelProvider(
              application,
              currentProps.currentAgentId || null,
              modelProvider,
            );
          } else {
            navigateToSpeechSettings(application);
          }
        }
      : undefined,
  };
  let dictationLocked = voice.dictation.locksComposer;
  onSettled(() =>
    voice.dictation.subscribe(() => {
      if (dictationLocked !== voice.dictation.locksComposer) {
        dictationLocked = voice.dictation.locksComposer;
        currentProps.onDictationLockChange?.();
      }
      if (voice.dictation.locksComposer) {
        state.editRevision += 1;
        currentProps.onDismissRealtimeTalkError?.();
      }
    }),
  );
  const dictation = projectOwner(voice.dictation, (owner) => owner);
  const microphone = projectOwner(voice.picker, (owner) => owner);
  const progress = createMemo(() => readComposerRunProgress(props));
  const readPredictionSource = () => {
    const options = currentProps.composerPredictions;
    const client = currentProps.gatewayClient;
    if (!options || !client) {
      return null;
    }
    return {
      gateway: options.gateway,
      client,
      sessionKey: currentProps.sessionKey,
      sessionId: currentProps.currentSessionId ?? null,
      enabled: options.enabled,
      eligible:
        options.active &&
        currentProps.connected &&
        currentProps.canSend &&
        !currentProps.submitDisabledReason &&
        !currentProps.suggestionComposer &&
        !currentProps.realtimeTalkActive &&
        !state.composerComposing &&
        !state.dictation?.active &&
        !currentProps.goalDraftMode &&
        !currentProps.replyTarget &&
        !(currentProps.getDraft?.() ?? currentProps.draft) &&
        !state.composerTextarea?.value &&
        !(currentProps.getAttachments?.() ?? currentProps.attachments)?.length &&
        !(currentProps.getPendingAttachmentReads?.() ?? currentProps.pendingAttachmentReads) &&
        document.visibilityState !== "hidden",
      idle: !progress().runWorking && !currentProps.sending && !currentProps.queue.length,
    };
  };
  const prediction = createComposerPrediction(readPredictionSource);
  const questionPanel = createComposerQuestionPanel(() => props.questions);
  const streaming = createMemo(() => currentProps.stream !== null);
  const context = createMemo(() => {
    draftState();
    dictation.read();
    microphone.read();
    return createChatComposerContext(
      currentProps,
      interaction,
      goalComposer,
      voice,
      prediction,
      questionPanel(),
      streaming(),
      progress(),
    );
  });
  createEffect(
    () => ({
      context: context(),
      gateway: currentProps.contextGateway,
      auth: currentProps.gatewayClient?.auth,
      scope: currentProps.gatewayScope,
      userId: currentProps.userId,
      presented:
        currentProps.composerPresented !== false &&
        currentProps.canSend &&
        !(context().visibleDraft || currentProps.runActive || currentProps.startupStatus) &&
        !currentProps.queuedEdit?.editingId &&
        !currentProps.outboxAdvancing,
      predictions: readPredictionSource(),
      commands: currentProps.getSkillCommands?.(),
    }),
    (next, previous) => {
      const { context: current, predictions, commands } = next;
      state.mentionMenu.syncDirectory(current.mentionDirectory);
      const before = previous?.commands;
      if (
        previous &&
        (commands?.length !== before?.length ||
          commands?.some((command, index) => command !== before?.[index]))
      ) {
        const textarea = state.composerTextarea;
        if (textarea && state.slashMenu.state.slashMenuOpen) {
          state.slashMenu.update(textarea.value, current.slashMenuHost);
        }
        if (textarea && state.skillMenu.state.skillMenuTarget) {
          state.skillMenu.update(textarea.value, textarea.selectionStart, current.skillMenuHost);
        }
      }
      if (current.clearSlashMenu) {
        state.slashMenu.reset();
      }
      if (current.clearSkillMenu) {
        state.skillMenu.reset();
      }
      if (!current.emojiEnabled || current.draftKey !== previous?.context.draftKey) {
        state.emojiMenu.close();
      }
      if (previous && current.draftKey !== previous.context.draftKey) {
        state.tasks()?.dismiss();
      }
      state.tasks()?.syncDraft(current.visibleDraft);
      const options = current.dictationOptions;
      const { client, connected, sessionKey } = options;
      const { runControlsProps: run, submitQueued, canCompose } = current;
      const idle =
        Boolean(next.presented && sessionKey && canCompose && run.onToggleVoice && !submitQueued) &&
        !(run.voiceActive || run.isBusy || run.canStop || voice.dictation.locksComposer) &&
        !(run.hasAttachments || run.preparingAttachments || run.submissionLabel) &&
        (run.submitPending
          ? application?.placementStartup?.hasPendingTurn(sessionKey) === false
          : !run.submitDisabledReason);
      if (
        previous &&
        (previous.gateway !== next.gateway ||
          previous.auth !== next.auth ||
          previous.scope !== next.scope ||
          (previous.userId != null && previous.userId !== next.userId))
      ) {
        voice.picker.syncCatalog(null, false, sessionKey);
      }
      voice.picker.syncCatalog(client, connected, sessionKey, next.gateway && idle, next.gateway);
      voice.dictation.update(options);
      prediction.sync(predictions);
      if (current.queuedSubmitDue) {
        queueMicrotask(current.flushQueuedSubmit);
      }
    },
  );
  onSettled(() => {
    const register = currentProps.registerHumanMentionAccess;
    if (!register) {
      return undefined;
    }
    let active = true;
    const access = state.mentionMenu.externalAccess(() => {
      if (!active) {
        return undefined;
      }
      const current = context();
      return {
        directory: current.mentionDirectory,
        host:
          current.mentionDirectory &&
          !state.composerComposing &&
          !state.dictation?.locksComposer &&
          state.composerTextarea?.isConnected
            ? current.mentionMenuHost
            : undefined,
      };
    });
    const release = register(access);
    return () => {
      active = false;
      release();
    };
  });
  onSettled(() =>
    listen(document, "visibilitychange", () => prediction.sync(readPredictionSource())),
  );
  onSettled(() => {
    const stop = () => context().stopRunFromEscape();
    const send = () => context().runControlsProps.onSend();
    state.stopRunFromEscape = stop;
    state.sendDraft = send;
    return () => {
      if (state.stopRunFromEscape === stop) {
        state.stopRunFromEscape = null;
      }
      if (state.sendDraft === send) {
        voice.picker.syncCatalog(null, false);
        state.sendDraft = null;
      }
    };
  });

  const scalarContext = createProjection(() => {
    const current = context();
    return {
      attachmentReadRevision: current.attachmentReadRevision,
      canCompose: current.canCompose,
      showAbortableUi: current.showAbortableUi,
      visibleDraft: current.visibleDraft,
      submitQueued: current.submitQueued,
      predictionText: current.predictionText,
      runStatusAnnouncement: current.runStatusAnnouncement,
      cancellationCaveat: current.cancellationCaveat,
      sendShortcut: current.sendShortcut,
      showComposerProgress: current.showComposerProgress,
      draftKey: current.draftKey,
      mentionError: current.mentionError,
    };
  });
  const viewContext = merge(context, scalarContext);
  return renderChatComposerView(() => viewContext, currentProps, state);
}
