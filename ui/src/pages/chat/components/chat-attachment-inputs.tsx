import { createMemo, createSignal, For, lazy, onSettled, Show } from "solid-js";
import { uploadsEnabled } from "../../../lib/uploads.ts";
import type { ChatAttachmentControlsProps } from "./chat-attachment-controls.types.ts";
import {
  createAudioRecordingEnabled,
  type AttachmentInputKind,
  type ChatAttachmentInputHandle,
} from "./chat-attachment-inputs.ts";
import { appendChatAttachmentFiles } from "./chat-attachments.ts";
import type { OpenClawChatCameraCapture } from "./chat-camera-capture.tsx";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

const AudioRecorder = lazy(() => import("./chat-audio-recorder.tsx"), { export: "AudioRecorder" });

export function ChatAttachmentInputs(
  props: ChatAttachmentControlsProps & { inputHandle: ChatAttachmentInputHandle },
) {
  const audioEnabled = createAudioRecordingEnabled(() => props);
  const openInput = (kind: "camera" | "photo") => () => {
    if (!props.disabled) {
      props.inputHandle.openNative(kind);
    }
  };
  return (
    <Show when={uploadsEnabled(props.uploadConfig)}>
      {(_enabled) => {
        const inputs: Partial<Record<AttachmentInputKind, HTMLInputElement>> = {};
        let camera: OpenClawChatCameraCapture | undefined;
        const scope = () => props.readSignal ?? props.attachmentReads?.readSignal;
        const audioScope = createMemo(() =>
          props.disabled ||
          !audioEnabled() ||
          props.inputHandle.audioDisabled() ||
          props.cameraActive === false
            ? false
            : (scope() ?? true),
        );
        const [recording, setRecording] = createSignal(() => {
          audioScope();
          return false;
        });
        const close = () => setRecording(false);
        const audio = { show: () => setRecording(Boolean(audioScope()) && !scope()?.aborted) };
        onSettled(() => props.inputHandle.bindInputs({ inputs, camera, audio }));
        return (
          <>
            <Show when={recording()}>
              <ChatLazyBoundary onClose={close}>
                <AudioRecorder controls={props} onClose={close} />
              </ChatLazyBoundary>
            </Show>
            <openclaw-chat-camera-capture
              ref={(element) => {
                camera = element;
              }}
              style={{ display: "contents" }}
              prop:disabled={Boolean(props.disabled) || props.cameraActive === false}
              prop:readSignal={scope()}
              prop:onCapture={(file: File) => {
                if (!props.disabled) {
                  appendChatAttachmentFiles([file], props);
                }
              }}
              prop:onNativeCapture={openInput("camera")}
              prop:onUpload={openInput("photo")}
            />
            <For each={["file", "photo", "camera", "media"] as const}>
              {(kind) => {
                let pickScope: { signal: AbortSignal | undefined } | undefined;
                let cancelled = false;
                return (
                  <input
                    ref={(element) => {
                      inputs[kind] = element;
                    }}
                    type="file"
                    tabindex="-1"
                    aria-hidden="true"
                    accept={
                      props.imagesOnly || kind === "photo" || kind === "camera"
                        ? "image/*"
                        : kind === "media"
                          ? "image/*,video/*"
                          : undefined
                    }
                    multiple={kind !== "camera"}
                    capture={kind === "camera" ? "environment" : undefined}
                    class={[`agent-chat__${kind}-input`]}
                    disabled={props.disabled}
                    onClick={(event) => {
                      if (
                        props.disabled ||
                        !uploadsEnabled(props.uploadConfig) ||
                        scope()?.aborted
                      ) {
                        pickScope = undefined;
                        cancelled = true;
                        event.preventDefault();
                        return;
                      }
                      pickScope = { signal: scope() };
                      cancelled = false;
                    }}
                    onCancel={() => {
                      pickScope = undefined;
                      cancelled = true;
                    }}
                    onChange={(event) => {
                      const admitted =
                        !cancelled &&
                        !scope()?.aborted &&
                        (!pickScope ||
                          (pickScope.signal === scope() && !pickScope.signal?.aborted));
                      if (!admitted) {
                        cancelled = true;
                      }
                      pickScope = undefined;
                      const input = event.target;
                      if (!(input instanceof HTMLInputElement)) {
                        return;
                      }
                      const files = [...(input.files ?? [])];
                      input.value = "";
                      if (!props.disabled && admitted) {
                        appendChatAttachmentFiles(files, props);
                      }
                    }}
                  />
                );
              }}
            </For>
          </>
        );
      }}
    </Show>
  );
}
