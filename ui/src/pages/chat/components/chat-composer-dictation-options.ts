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
  const ownerIsCurrent = props.recordingOwnerIsCurrent;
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
    canCaptureAudio: () => state.dictationSelection?.value === "",
    onRecording: props.dictationIncludeAudio
      ? (transcript: string, audio?: string) => {
          if (!props.dictationIncludeAudio || state.composerTextarea?.value !== transcript) {
            return;
          }
          state.updatePresentation((current) => {
            current.recording = {
              ownerIsCurrent,
              draftKey: composerDraftKey(props),
              transcript,
              audio,
            };
          });
        }
      : undefined,
    onCommit: async (
      transcript: string,
      late?: true,
      preservePreview?: true,
      recording?: { id: string; canSave: () => boolean },
    ) => {
      const prepare = () => {
        const target = state.composerTextarea;
        const captured = state.dictationSelection;
        const liveValue = preservePreview
          ? (captured?.value ?? props.getDraft?.() ?? props.draft)
          : (target?.value ?? props.getDraft?.() ?? props.draft);
        return state.dictation?.placeTranscript(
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
      };
      let insertion: ReturnType<typeof prepare> = undefined;
      if (recording) {
        const result = await props.dictationRecovery?.commit(
          recording.id,
          () => (insertion = prepare())?.value,
          recording.canSave,
        );
        if (result !== "saved") {
          return false;
        }
      } else {
        insertion = prepare();
      }
      if (!insertion) {
        return false;
      }
      const { value, captured, caret } = insertion;
      const target = state.composerTextarea;
      if (target) {
        target.value = value;
        adjustTextareaHeight(target);
      }
      if (recording) {
        state.editRevision += 1;
      } else {
        commitComposerDraft(props, value);
      }
      state.dictationSelection = captured;
      queueMicrotask(() => {
        const textarea = state.composerTextarea;
        if (!textarea) {
          return;
        }
        focusComposerInput(textarea, { preventScroll: true });
        selectComposerInput(textarea, caret, caret);
      });
      return true;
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
