import { retryControlUiImport } from "../../../app/stale-chunk-reload.ts";
let context: AudioContext | undefined;

export function prepareTalkChimes(): void {
  try {
    const audio = (context ??= new AudioContext());
    void audio.resume().catch(() => undefined);
    void loadChimes(audio);
  } catch {}
}

async function loadChimes(audio: AudioContext): Promise<void> {
  try {
    const { loadTalkChimes } = await retryControlUiImport(() => import("./chimes.ts"));
    loadTalkChimes(audio);
  } catch {}
}
