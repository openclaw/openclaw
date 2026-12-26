import { createMemo } from "solid-js";
import { IconButton } from "../../../components/solid/icon-button.tsx";
import { t } from "../../../lib/reactive/i18n.ts";
import type { ChatComposerProps } from "./chat-composer-types.ts";

export function ChatCameraPreview(props: { composer: ChatComposerProps }) {
  const mirrorCameraPreview = createMemo(
    () =>
      props.composer.realtimeTalkVideoStream?.getVideoTracks?.()[0]?.getSettings?.().facingMode !==
      "environment",
  );
  const canSwitchCamera = createMemo(
    () =>
      ((props.composer.realtimeTalkCameraDevices?.length ?? 0) >= 2 ||
        props.composer.realtimeTalkCameraError === "discovery") &&
      Boolean(props.composer.onSwitchRealtimeCamera),
  );
  return (
    <div class="agent-chat__video-preview">
      <video
        class={{ "agent-chat__video-preview-mirrored": mirrorCameraPreview() }}
        autoplay
        muted
        ref={(video) => (video.muted = true)}
        playsinline
        aria-label={t("chat.composer.cameraPreview")}
        prop:srcObject={props.composer.realtimeTalkVideoStream}
      />
      {canSwitchCamera() ? (
        <IconButton
          size={36}
          icon="switchCamera"
          label={t("chat.composer.switchCamera")}
          disabled={props.composer.realtimeTalkVideoPending}
          onClick={() => props.composer.onSwitchRealtimeCamera?.()}
        />
      ) : undefined}
    </div>
  );
}
