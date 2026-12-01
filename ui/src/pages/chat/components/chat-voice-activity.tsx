import { lazy, Show } from "solid-js";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import type { ComposerDictationOwner } from "../composer-dictation.ts";
import type { RealtimeTalkStatus } from "../talk/session.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

registerEnglishCatalog(registerChatComposerEnglish);

export function voiceStatusLabel(
  status: RealtimeTalkStatus | undefined,
  detail: string | null | undefined,
) {
  return (
    detail?.trim() ||
    t(
      status === "thinking"
        ? "chat.voice.asking"
        : status === "connecting"
          ? "chat.voice.connecting"
          : "chat.voice.listening",
    )
  );
}

const ActiveMicrophoneActivity = lazy(() => import("./chat-microphone-activity.tsx"), {
  export: "MicrophoneActivity",
});

export function MicrophoneActivity(props: Parameters<typeof ActiveMicrophoneActivity>[0]) {
  return (
    <ChatLazyBoundary>
      <ActiveMicrophoneActivity {...props} />
    </ChatLazyBoundary>
  );
}

// The dictation phase view loads with the first dictation, outside the boot bundle.
const ActiveDictationStatus = lazy(() => import("./composer-dictation-status.tsx"), {
  export: "ActiveDictationStatus",
});

export function ComposerDictationStatus(props: {
  readDictation: () => ComposerDictationOwner | undefined;
}) {
  return (
    <Show when={props.readDictation()?.active || props.readDictation()?.transcribing}>
      <ChatLazyBoundary>
        <ActiveDictationStatus readDictation={props.readDictation} />
      </ChatLazyBoundary>
    </Show>
  );
}
