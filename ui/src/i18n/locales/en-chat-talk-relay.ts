import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const catalog = {
  chat: {
    composer: {
      realtimeTalkCancellationRejected:
        "Talk ended because OpenClaw couldn’t confirm that the voice reply had stopped.",
      realtimeTalkMissingTurnIdentity:
        "Talk ended because OpenClaw couldn’t tell which reply the audio belonged to.",
      realtimeTalkUpdateForCaptions:
        "Update the Gateway for live captions. Speech will appear in saved history.",
      realtimeTalkRelayUnresponsive:
        "Talk ended because the Gateway has not acknowledged microphone audio for 30 seconds. Check the connection and start Talk again.",
    },
  },
} satisfies TranslationMap;

export const registerChatTalkRelayEnglish = Object.assign(
  () => Object.assign(en.chat.composer, catalog.chat.composer),
  { catalog },
);
