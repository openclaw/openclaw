import type { createReviewClient } from "../../browser/client.js";
import type { LiveSpeech, LiveSpeechCallbacks } from "../../browser/live-speech.js";

export function mountReviewEditor(
  root: ShadowRoot | HTMLElement,
  options: {
    client: ReturnType<typeof createReviewClient>;
    signal: AbortSignal;
    href: (documentId: string) => string;
    navigate: (documentId: string) => void;
    canWrite: boolean;
    /** Live speech recorder; absent where the transport has no transcription (standalone page). */
    speech?: (callbacks: LiveSpeechCallbacks<object>) => LiveSpeech<object>;
  },
): {
  select: (documentId?: string) => void;
  setWritable: (value: boolean) => void;
  dispose: () => void;
};
