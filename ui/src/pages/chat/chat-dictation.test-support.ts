import { expectDefined } from "@openclaw/normalization-core/expect";
import { vi, onTestFinished } from "vitest";
import { dictationAudioConsent, setDictationAudioEnabled } from "../../app/settings.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import type { DictationAudio } from "./chat-dictation.ts";

export function createDictationAudio(): DictationAudio {
  vi.stubGlobal("location", new URL("https://example.test/chat"));
  vi.stubGlobal("localStorage", createStorageMock());
  setDictationAudioEnabled(true);
  onTestFinished(() => {
    setDictationAudioEnabled(false);
  });
  let clip: { wavBase64: string } | undefined = { wavBase64: "clip" };
  return {
    consent: expectDefined(dictationAudioConsent(), "consent"),
    get wavBase64Length() {
      return clip?.wavBase64.length ?? 0;
    },
    get available() {
      return clip !== undefined;
    },
    discard() {
      clip = undefined;
    },
    take() {
      const payload = clip;
      clip = undefined;
      return payload;
    },
  };
}
