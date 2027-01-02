import type { TranslationMap } from "../lib/types.ts";
import { registerChatQuestionsEnglish } from "./en-chat-questions.ts";
import { en } from "./en.ts";

const enChatQuestionPanel = {
  chat: {
    questions: {
      showSecret: en.chat.questions.showSecret,
      hideSecret: en.chat.questions.hideSecret,
      resourcePreview: "Preview resource",
      resourceUploadTooLarge: "Selected resources exceed the upload limits.",
      other: "Type your own answer here",
      multilineHint: "Enter adds a line · {shortcut} to continue",
      answer: en.chat.questions.answer,
      answerPlaceholder: "{label}",
      openLink: "Open link",
      openDesktop: "Open desktop",
      desktopStepHint:
        "Take control to complete the step, then choose Ready to recheck. Opening or reconnecting is not completion.",
      externalStepHint: "Complete the step in the new tab, then return here to submit your answer.",
      submit: "Submit",
      next: "Next",
      back: "Back",
      skip: "Skip",
      skipping: "Skipping…",
      skipped: "Skipped",
      collapse: "Collapse question",
      expand: "Expand question",
      eyebrow: registerChatQuestionsEnglish.catalog.chat.questions.eyebrow,
      summaryLabel: "Question outcome",
      ownAnswerFor: "Your own answer for {header}",
      storeRequestedBy: "Requested by {agent} · {session}",
      requestedBySession: "Asked by",
      storeEntry: "Stores {name} as {kind}",
      storeReplacement: "Replaces {name} — last updated {updated}",
      storeReplacementBy: "Replaces {name} — last updated {updated} by {updatedBy}",
      storeReplacementHosts: "Currently allowed hosts: {hosts}",
      submitting: "Submitting…",
      submitFailed: "Couldn’t submit your answer. Try again. {error}",
      answered: "Answered",
      leftBlank: "Left blank",
      answeredElsewhere: "Answered elsewhere",
      unavailable: "Unavailable",
      expired: "Expired",
      disconnected: en.chat.questions.disconnected,
      loadFailed: "Couldn’t load this question. Try again.",
    },
  },
} satisfies TranslationMap;

export const registerChatQuestionPanelEnglish = Object.assign(
  () => {
    Object.assign(en.chat.questions, enChatQuestionPanel.chat.questions);
  },
  { catalog: enChatQuestionPanel },
);
