import { t } from "../../../i18n/index.ts";
import { focusComposerInput, selectComposerInput } from "../../../lib/composer-input.ts";
import type { ComposerMicrophoneOwner } from "../composer-microphone-picker.ts";
import { adjustTextareaHeight } from "./chat-composer-dom.ts";
import { commitComposerDraft, composerDraftKey } from "./chat-composer-state.ts";
import type { ChatComposerProps, ChatComposerState } from "./chat-composer-types.ts";

export function createComposerDictationOptions(
  props: ChatComposerProps,
  state: ChatComposerState,
  devicePicker: ComposerMicrophoneOwner,
  setError: (error: string | null) => void,
) {
  return {
    client: props.gatewayClient ?? null,
    sessionKey: props.sessionKey,
    draftKey: composerDraftKey(props),
    connected: props.connected,
    enabled: true,
    readDictationReady: devicePicker.readDictationReady,
    realtimeTalkActive: props.realtimeTalkActive === true,
    recovery: props.dictationRecovery,
    canRestore: () => !state.composerComposing,
    onRecovered: () => {
      const interrupted = t("chat.composer.dictationDisconnected");
      state.updatePresentation((current) => {
        if (current.dictationError === interrupted) {
          current.dictationError = null;
        }
      });
    },
    onCommit: (transcript: string, late?: true, preservePreview?: true, recordingId?: string) => {
      const target = state.composerTextarea;
      const captured = state.dictationSelection;
      // A newer recording may be painting a partial over its captured draft.
      const liveValue = preservePreview
        ? (captured?.value ?? props.getDraft?.() ?? props.draft)
        : (target?.value ?? props.getDraft?.() ?? props.draft);
      const insertion = state.dictation?.placeTranscript(
        transcript,
        captured,
        {
          start: target?.selectionStart ?? liveValue.length,
          end: target?.selectionEnd ?? liveValue.length,
          value: liveValue,
        },
        late,
        preservePreview,
      );
      if (!insertion) {
        return;
      }
      if (target) {
        target.value = insertion.value;
        adjustTextareaHeight(target);
      }
      const update = () => commitComposerDraft(props, insertion.value);
      if (recordingId && props.dictationRecovery) {
        void props.dictationRecovery.save([recordingId], update);
      } else {
        update();
      }
      state.dictationSelection = insertion.captured;
      queueMicrotask(() => {
        const textarea = state.composerTextarea;
        if (!textarea) {
          return;
        }
        focusComposerInput(textarea, { preventScroll: true });
        selectComposerInput(textarea, insertion.caret, insertion.caret);
      });
    },
    onError: (
      message: string,
      failure: { kind: "interrupted" | "recovering" | "start" | "busy"; preservesText: boolean },
    ) => {
      if (failure.kind === "busy" || failure.kind === "recovering") {
        setError(message);
        return;
      }
      const recovery =
        failure.kind === "interrupted" && failure.preservesText
          ? t("chat.composer.dictationInterruptedRecovery")
          : t("chat.composer.dictationStartRecovery");
      setError(`${message} ${recovery}`);
    },
    onOpenDictationSettings: devicePicker.canConfigure ? props.onOpenDictationSettings : undefined,
  };
}
