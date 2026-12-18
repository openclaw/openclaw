import { createMemo } from "solid-js";
import { bindOverlayAnchor } from "../../../components/overlay-anchor.ts";
import { projectApplicationConfig } from "../../../lib/reactive/application.ts";
import type { ChatAttachmentControlsProps } from "./chat-attachment-controls.types.ts";

export function createAudioRecordingEnabled(read: () => ChatAttachmentControlsProps) {
  const config = createMemo(() => {
    const source = read().uploadConfig;
    return source && projectApplicationConfig(source);
  });
  return createMemo(() => !read().imagesOnly && config()?.read().audioRecordingsEnabled === true);
}

export type AttachmentInputKind = "file" | "photo" | "camera" | "media";
type AttachmentInputBindings = {
  inputs: Partial<Record<AttachmentInputKind, HTMLInputElement>>;
  camera?: { show(): void };
  audio?: { show(): void };
};

export function createChatAttachmentInputHandle(audioDisabled = () => false) {
  let bindings: AttachmentInputBindings | undefined;
  let anchor: HTMLElement | undefined;
  let releaseInputAnchor = () => {};
  const openNative = (kind: AttachmentInputKind) => {
    const input = bindings?.inputs[kind];
    if (input) {
      if (anchor) {
        releaseInputAnchor();
        releaseInputAnchor = bindOverlayAnchor(input, anchor);
        input.style.display = "block";
      }
      input.click();
    }
  };
  return {
    audioDisabled,
    bindInputs(next: AttachmentInputBindings) {
      bindings = next;
      return () => {
        if (bindings === next) {
          releaseInputAnchor();
          bindings = undefined;
        }
      };
    },
    bindAnchor(next: HTMLElement | undefined) {
      anchor = next;
      return () => {
        if (anchor === next) {
          releaseInputAnchor();
          anchor = undefined;
        }
      };
    },
    open(kind: AttachmentInputKind | "audio", dismiss?: () => boolean) {
      if (kind === "audio" && audioDisabled()) {
        return false;
      }
      if (kind !== "camera" && kind !== "audio") {
        const input = bindings?.inputs[kind];
        if (!input || !input.isConnected || input.disabled) {
          return false;
        }
      } else if (!bindings?.[kind]) {
        return false;
      }
      if (dismiss && !dismiss()) {
        return false;
      }
      if (kind === "audio") {
        anchor?.focus({ preventScroll: true });
      }
      if (kind === "camera" || kind === "audio") {
        bindings?.[kind]?.show();
      } else {
        openNative(kind);
      }
      return true;
    },
    openNative,
  };
}

export type ChatAttachmentInputHandle = ReturnType<typeof createChatAttachmentInputHandle>;
