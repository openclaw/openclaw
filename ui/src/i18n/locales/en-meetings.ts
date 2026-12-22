import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enMeetings = {
  meetings: {
    emptyTitle: "No meetings yet.",
    docs: "Set up meeting transcripts",
    inProgress: "In progress",
    liveCapture: "Live capture",
    liveSummaryHint: "Summary so far",
    liveRetrying: "Updates are delayed. Retrying automatically.",
    waitingForSpeech: "Waiting for speech…",
    noSpeech: "No speech captured",
    listLabel: "Meetings by day",
    moreActions: "More actions",
    loadingMeetings: "Loading meetings…",
    loadingSummary: "Loading summary…",
    loadingTranscript: "Loading transcript…",
    summaryPending: "Summary updates about every 5 minutes as new speech is captured.",
    summaryUnavailable: "No saved summary preview yet.",
    noResults: "No meetings match your search.",
  },
} satisfies TranslationMap;

export const registerMeetingsEnglish = Object.assign(
  () => {
    Object.assign(en, enMeetings);
  },
  { catalog: enMeetings },
);
