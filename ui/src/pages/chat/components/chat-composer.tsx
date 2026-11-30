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
import { requiresDeveloperDictationReview } from "../../../app/settings-developer-dictation.ts";
import { loadSettings } from "../../../app/settings.ts";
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
  // Native pane inputs can acquire their final presentation identity after mount.
  // A new identity needs its own retained state and native textarea binding.
  return (
    <Show when={props.paneId} keyed>
      {(paneId) => <PaneComposer {...props} paneId={paneId} />}
    </Show>
  );
}

function PaneComposer(props: ChatComposerProps & { questions: ComposerQuestions }) {
  // A pane owns this component's lifetime; a different pane mounts a different composer.
  const initialPaneId = untrack(() => props.paneId);
  const state = getChatComposerState(initialPaneId);
  // Unrelated prop updates must preserve the native input's uncommitted IME preview.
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
  // Draft edits must not recreate unrelated footer and notice content.
  const currentProps = merge(
    props,
    createProjection(() => draftState() ?? {}, {}, { shallow: true }),
  );
  const goalComposer = createGoalComposer(() => currentProps, state);
  const [developerRequested, setDeveloperRequested] = createSignal(
    requiresDeveloperDictationReview(loadSettings().developerDictation),
  );
  const developerHost = {
    readProps: () => currentProps,
    request: () => setDeveloperRequested(true),
  };
  state.developerSyntaxHost = developerHost;
  const microphonePicker = (state.microphonePicker ??= new ComposerMicrophoneOwner());
  if (!state.dictation) {
    // Seed this retained owner once; later configuration is admitted by update(), not recreation.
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
  // Dictation admission invalidates edits and dismisses errors before the next input event.
  onSettled(() => {
    let locked = false;
    const release = voice.dictation.subscribe(() => {
      const nextLocked = voice.dictation.locksComposer;
      if (nextLocked && (!locked || !state.developerSyntax?.blocksSend)) {
        state.editRevision += 1;
        currentProps.onDismissRealtimeTalkError?.();
      }
      locked = nextLocked;
    });
    return () => {
      release();
      state.developerSyntax?.cancel();
      if (state.developerSyntaxHost === developerHost) {
        state.developerSyntaxHost = null;
      }
    };
  });
  const dictation = projectOwner(voice.dictation, (owner) => owner);
  const developer = createMemo(() => {
    const owner = state.developerSyntaxReady();
    return owner ? projectOwner(owner, (value) => value) : undefined;
  });
  const microphone = projectOwner(voice.picker, (owner) => owner);
  // Draft edits do not change queue membership or the run it describes.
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
        !state.developerSyntax?.blocksSend &&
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
  const questionPanel = createComposerQuestionPanel(
    () => props.questions,
    () => props.getTranscriptElement,
  );
  const streaming = createMemo(() => currentProps.stream !== null);
  const context = createMemo(() => {
    draftState();
    dictation.read();
    developer()?.read();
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
      predictions: readPredictionSource(),
      developerCurrent: state.developerSyntax?.targetCurrent,
    }),
    ({ context: current, predictions, developerCurrent }, previous) => {
      state.mentionMenu.syncDirectory(current.mentionDirectory);
      if (current.clearSlashMenu) {
        state.slashMenu.reset();
      }
      if (current.clearSkillMenu) {
        state.skillMenu.reset();
      }
      if (!current.emojiEnabled || current.draftKey !== previous?.context.draftKey) {
        state.emojiMenu.close();
      }
      // A proposal belongs to the draft it was offered for; another chat never shows it.
      if (previous && current.draftKey !== previous.context.draftKey) {
        state.tasks()?.dismiss();
      }
      state.tasks()?.syncDraft(current.visibleDraft);
      const options = current.dictationOptions;
      voice.picker.syncCatalog(options.client, options.connected, options.sessionKey);
      voice.dictation.update(options);
      state.developerSyntax?.sync(developerCurrent);
      prediction.sync(predictions);
      if (current.queuedSubmitDue) {
        // Submission reads live composer state; run it after this commit.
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
        state.sendDraft = null;
      }
    };
  });

  // Owners and handlers retain live reads; only scalar presentation values filter updates.
  const scalarContext = createProjection(() => {
    const current = context();
    return {
      attachmentReadRevision: current.attachmentReadRevision,
      canCompose: current.canCompose,
      developerSyntaxRequested: developerRequested(),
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
