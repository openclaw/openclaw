import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

// Relay errors are needed only after the on-demand Talk transport loads.
const catalog = {
  chat: {
    composer: {
      realtimeTalkCancellationRejected: "Realtime output cancellation was not accepted.",
      realtimeTalkMissingTurnIdentity: "Realtime output is missing its turn identity.",
      realtimeTalkRelayUnresponsive:
        "Talk ended because the Gateway has not acknowledged microphone audio for 30 seconds. Check the connection and start Talk again.",
    },
  },
} satisfies TranslationMap;

export const registerChatTalkRelayEnglish = Object.assign(
  () => Object.assign(en.chat.composer, catalog.chat.composer),
  { catalog },
);
