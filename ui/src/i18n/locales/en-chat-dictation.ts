import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enChatDictation = {
  chat: {
    composer: {
      dictationAudioUnsupported: "Dictation can’t use the Gateway’s audio format.",
      dictationBrowserAudioUnsupported: "This browser can’t record the needed audio format.",
      dictationFailed: "Couldn’t transcribe your voice.",
    },
    dictation: {
      busy: "Dictation is busy finishing earlier recordings. Try again in a moment.",
      notSetUp: "Dictation isn’t set up yet.",
      setUp: "Set up dictation",
      onDeviceFailed:
        "On-device dictation couldn’t start. Press the microphone again to dictate through the Gateway.",
      offerTitle: "Dictate on this device?",
      offerBody:
        "Download the {language} voice pack ({size} MB). Once it is ready, your audio stays on this device. Until then, dictation uses the Gateway.",
      offerDecline: "Not now",
      packDownload: "Download",
      packRemove: "Remove",
      packMissing: "Not downloaded · {size} MB",
      packDownloading: "Downloading… {percent}%",
      packDownloaded: "Downloaded · {size} MB",
      packUnavailable: "Not available in {language}",
      packFailure: {
        stopped: "Download stopped. Try again to continue.",
        storage: "Not enough storage for this voice pack.",
      },
    },
  },
} satisfies TranslationMap;

export const registerChatDictationEnglish = Object.assign(() => mergeCatalog(en, enChatDictation), {
  catalog: enChatDictation,
});
